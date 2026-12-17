import assert from 'node:assert/strict';
import { createHash, createHmac, generateKeyPairSync } from 'node:crypto';
import { describe, it } from 'node:test';
import {
	CHECK_NAME,
	COMMENT_MARKER,
	acceptancePhrase,
	authorshipPhrase,
	repoScope,
} from './cla.ts';
import { type WorkerEnv, handleQueue, handleWebhook } from './index.ts';
import type { JobEncoded } from './model.ts';
import { createMemoryD1, insertEvent } from './test-helpers.ts';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const TEST_PEM = privateKey.export({ type: 'pkcs1', format: 'pem' });
const WEBHOOK_SECRET = 'whsec_test_123';
const WEBHOOK_URL = 'https://quick-cla.example.com/webhook';
const PRIVACY_URL = 'https://example.com/privacy';
const PRIVACY_LINK = `[privacy notice](${PRIVACY_URL})`;
const CLA_TEXT = '# Contributor License Agreement\n\nTest CLA.\n';
const sha256Hex = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
const CLA_SHA = sha256Hex(CLA_TEXT);
const CLA_ACCEPTANCE = acceptancePhrase(CLA_SHA);
const CLA_COMMIT = 'c1a000000000';
const HEAD_SHA = '1'.repeat(40);
const HEAD_CONFIRMATION = authorshipPhrase(HEAD_SHA);
const REPO = { id: 1001, full_name: 'example/repo', name: 'repo' };
const ENVELOPE = { installation: { id: 10 }, repository: REPO };
const REPO_PATH = `/repos/${REPO.full_name}`;

// Queue and batch fakes

const createMemoryQueue = () => {
	const sent: Array<JobEncoded> = [];
	const batchSizes: Array<number> = [];
	const queue = {
		async sendBatch(messages: ReadonlyArray<{ body: JobEncoded }>) {
			// Cloudflare Queues reject a batch of more than 100 messages.
			if (messages.length > 100) throw new Error(`sendBatch got ${messages.length} messages`);
			batchSizes.push(messages.length);
			sent.push(...messages.map((m) => m.body));
		},
	} as unknown as Queue<JobEncoded>;
	return { queue, sent, batchSizes };
};

const makeBatch = (bodies: ReadonlyArray<unknown>, attempts = 1) => {
	const acked: Array<string> = [];
	const retried: Array<string> = [];
	const retryDelays: Array<number | undefined> = [];
	const messages = bodies.map<Message<unknown>>((body, idx) => {
		const id = `msg-${idx + 1}`;
		return {
			id,
			timestamp: new Date(),
			body,
			attempts,
			ack: () => acked.push(id),
			retry: (options?: { delaySeconds?: number }) => {
				retried.push(id);
				retryDelays.push(options?.delaySeconds);
			},
		};
	});
	const batch = { queue: 'quick-cla', messages } as unknown as MessageBatch<unknown>;
	return { batch, acked, retried, retryDelays };
};

const baseEnv = (
	db: D1Database,
	queue: Queue<JobEncoded> = createMemoryQueue().queue,
	overrides: Partial<WorkerEnv> = {},
): WorkerEnv => ({
	DB: db,
	QUEUE: queue,
	GITHUB_APP_CLIENT_ID: 'Iv23liTestApp',
	GITHUB_APP_PRIVATE_KEY: TEST_PEM,
	GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
	PRIVACY_NOTICE_URL: PRIVACY_URL,
	LOG_LEVEL: 'None',
	...overrides,
});

// Sends a webhook, then runs every job it queued through the consumer once.
const dispatchWebhook = async (
	request: Request,
	db: D1Database,
	fetchFn: typeof globalThis.fetch,
	overrides: Partial<WorkerEnv> = {},
) => {
	const mem = createMemoryQueue();
	const env = baseEnv(db, mem.queue, overrides);
	const res = await handleWebhook(request, env);
	const { batch, acked, retried } = makeBatch(mem.sent);
	if (mem.sent.length > 0) await handleQueue(batch, env, fetchFn);
	return { res, sent: mem.sent, batchSizes: mem.batchSizes, acked, retried };
};

const checkPullRequestJob = (
	prNumber: number,
	comment: { readonly id: number; readonly body: string } | null = null,
): JobEncoded => ({
	_tag: 'CheckPullRequest',
	repo: REPO.full_name,
	repoId: REPO.id,
	installationId: 10,
	prNumber,
	comment,
	deliveryId: `del-${prNumber}`,
});

// Webhook requests

const signedRequest = (eventName: string, payload: unknown, { secret = WEBHOOK_SECRET } = {}) => {
	const body =
		payload instanceof Uint8Array ? payload : new TextEncoder().encode(JSON.stringify(payload));
	return new Request(WEBHOOK_URL, {
		method: 'POST',
		headers: {
			'content-type': 'application/json',
			'x-github-event': eventName,
			'x-github-delivery': 'del-1',
			'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
		},
		body,
	});
};

const pullRequestEvent = ({ number = 7, action = 'opened', state = 'open' } = {}) =>
	signedRequest('pull_request', { ...ENVELOPE, action, pull_request: { number, state } });

const issueCommentEvent = (
	comment: RestComment,
	{ action = 'created', state = 'open', onPullRequest = true } = {},
) =>
	signedRequest('issue_comment', {
		...ENVELOPE,
		action,
		issue: { number: 7, state, ...(onPullRequest ? { pull_request: {} } : {}) },
		comment,
	});

const checkRunEvent = ({ name = CHECK_NAME, externalId = '7', action = 'rerequested' } = {}) =>
	signedRequest('check_run', {
		...ENVELOPE,
		action,
		check_run: { name, external_id: externalId },
	});

const checkSuiteEvent = ({ pullRequests = [{ number: 7 }], action = 'rerequested' } = {}) =>
	signedRequest('check_suite', {
		...ENVELOPE,
		action,
		check_suite: { pull_requests: pullRequests },
	});

const pushEvent = ({ ref = 'refs/heads/main', modified = ['CLA.md'] } = {}) =>
	signedRequest('push', {
		...ENVELOPE,
		ref,
		repository: { ...REPO, default_branch: 'main' },
		commits: [{ added: [], modified }],
	});

// GitHub wire fixtures

interface RestComment {
	readonly id: number;
	readonly body: string;
	readonly html_url: string;
	readonly created_at: string;
	readonly updated_at: string;
	readonly user: { readonly id: number; readonly login: string; readonly type: string };
	readonly performed_via_github_app: { readonly slug: string } | null;
}

const restComment = (
	id: number,
	{
		body = CLA_ACCEPTANCE,
		uid = 42,
		login = 'alice',
		type = 'User',
		at = '2026-12-07T14:32:10Z',
		edited = false,
		viaApp = false,
	} = {},
): RestComment => ({
	id,
	body,
	html_url: `https://github.com/${REPO.full_name}/pull/7#issuecomment-${id}`,
	created_at: at,
	updated_at: edited ? '2026-12-07T14:35:00Z' : at,
	user: { id: uid, login, type },
	performed_via_github_app: viaApp ? { slug: 'some-app' } : null,
});

const restPullRequest = ({
	number = 7,
	sha = HEAD_SHA,
	uid = 42,
	login = 'alice',
	commits = 1,
	state = 'open',
	defaultBranch = 'main',
} = {}) => ({
	number,
	state,
	commits,
	user: { id: uid, login },
	head: { sha },
	base: { repo: { default_branch: defaultBranch } },
	html_url: `https://github.com/${REPO.full_name}/pull/${number}`,
});

interface Signature {
	readonly isValid: boolean;
	readonly wasSignedByGitHub: boolean;
	readonly signerId: number | null;
}
const signedBy = (signerId: number): Signature => ({
	isValid: true,
	wasSignedByGitHub: false,
	signerId,
});

const graphQLCommit = ({
	sha = HEAD_SHA,
	uid = 42,
	login = 'alice',
	signature = null as Signature | null,
	coAuthors = [] as ReadonlyArray<{ uid: number; login: string }>,
	hiddenAuthors = 0,
} = {}) => {
	const nodes = [
		{ user: { databaseId: uid, login } },
		...coAuthors.map((ca) => ({ user: { databaseId: ca.uid, login: ca.login } })),
	];
	return {
		commit: {
			oid: sha,
			signature: signature && {
				isValid: signature.isValid,
				wasSignedByGitHub: signature.wasSignedByGitHub,
				signer: signature.signerId === null ? null : { databaseId: signature.signerId },
			},
			authors: { totalCount: nodes.length + hiddenAuthors, nodes },
		},
	};
};

const graphQLPage = (
	nodes: ReadonlyArray<unknown>,
	endCursor: string | null = null,
	{
		pageInfo = { hasNextPage: endCursor !== null, endCursor },
		headRefOid = HEAD_SHA,
	}: {
		pageInfo?: { hasNextPage: boolean; endCursor: string | null };
		headRefOid?: string;
	} = {},
) => ({
	data: {
		repository: {
			pullRequest: {
				headRefOid,
				commits: { pageInfo, nodes },
			},
		},
	},
});

interface CheckRun {
	readonly name: string;
	readonly head_sha: string;
	readonly conclusion: string;
	readonly details_url: string;
	readonly external_id: string;
	readonly output: { readonly title: string; readonly summary: string };
}

// A GitHub API fake that serves one repository and checks the installation token.
const createMockGitHub = ({
	claBytes = new TextEncoder().encode(CLA_TEXT) as Uint8Array | null,
	pr = restPullRequest(),
	otherOpenPrs = [] as ReadonlyArray<number>,
	pullsLinkOrigin = 'https://api.github.com',
	commits = [graphQLCommit()] as ReadonlyArray<unknown>,
	graphQLPageSize = 100,
	graphQLHeadRefOids = undefined as ReadonlyArray<string> | undefined,
	graphQLBody = undefined as unknown,
	comments: seedComments = [] as ReadonlyArray<RestComment>,
	unlistedComments = [] as ReadonlyArray<RestComment>,
} = {}) => {
	const comments = [...seedComments];
	const calls: Array<string> = [];
	const graphQLCursors: Array<string | null> = [];
	const checkRuns: Array<CheckRun> = [];
	const postedComments: Array<RestComment> = [];
	const updatedCommentIds: Array<number> = [];
	const reactions: Array<{ id: number; content: string }> = [];

	const jsonRes = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
		new Response(JSON.stringify(data), {
			status,
			headers: { 'content-type': 'application/json', ...headers },
		});
	const botComment = (id: number, body: string) =>
		restComment(id, {
			body,
			uid: 999,
			login: 'quick-cla[bot]',
			type: 'Bot',
			at: '2026-12-07T14:00:00Z',
		});

	const fetchFn: typeof globalThis.fetch = async (input, init = {}) => {
		const u = new URL(String(input));
		const method = init.method ?? 'GET';
		const headers = new Headers(init.headers);
		const rawBody =
			init.body instanceof Uint8Array
				? new TextDecoder().decode(init.body)
				: String(init.body ?? '');
		const body = rawBody ? (JSON.parse(rawBody) as Record<string, any>) : {};
		calls.push(`${method} ${u.host}${u.pathname}${u.search}`);
		const unhandled = () => {
			throw new Error(`Unhandled mock GitHub request: ${method} ${u.href}`);
		};
		if (u.host !== 'api.github.com') return unhandled();

		if (method === 'POST' && /^\/app\/installations\/10\/access_tokens$/.test(u.pathname)) {
			assert.match(headers.get('authorization') ?? '', /^Bearer ey/);
			assert.deepEqual(body.repository_ids, [REPO.id]);
			assert.deepEqual(body.permissions, {
				checks: 'write',
				contents: 'read',
				pull_requests: 'write',
			});
			return jsonRes({ token: 'tok_test' }, 201);
		}
		assert.equal(headers.get('authorization'), 'Bearer tok_test');

		if (method === 'POST' && u.pathname === '/graphql') {
			const { owner, name, pr: prNumber, after } = body.variables;
			assert.deepEqual([owner, name, prNumber], ['example', REPO.name, pr.number]);
			const pageIndex = graphQLCursors.length;
			graphQLCursors.push(after);
			if (graphQLBody !== undefined) return jsonRes(graphQLBody);
			const start = after === null ? 0 : Number(after);
			const end = start + graphQLPageSize;
			const headRefOid = graphQLHeadRefOids?.[pageIndex] ?? pr.head.sha;
			return jsonRes(
				graphQLPage(commits.slice(start, end), end < commits.length ? String(end) : null, {
					headRefOid,
				}),
			);
		}
		if (method === 'GET' && u.pathname === `${REPO_PATH}/pulls/${pr.number}`) {
			return jsonRes(pr);
		}
		if (method === 'GET' && u.pathname === `${REPO_PATH}/pulls`) {
			const perPage = Number(u.searchParams.get('per_page'));
			const page = Number(u.searchParams.get('page') ?? '1');
			const all = [pr.number, ...otherOpenPrs];
			const next = `${pullsLinkOrigin}${REPO_PATH}/pulls?per_page=${perPage}&page=${page + 1}`;
			const linkHeaders: Record<string, string> =
				page * perPage < all.length ? { link: `<${next}>; rel="next"` } : {};
			const numbers = all.slice((page - 1) * perPage, page * perPage);
			return jsonRes(
				numbers.map((number) => ({ number })),
				200,
				linkHeaders,
			);
		}
		if (method === 'GET' && u.pathname === `${REPO_PATH}/commits`) {
			assert.equal(u.searchParams.get('path'), 'CLA.md');
			const onDefaultBranch = u.searchParams.get('sha') === pr.base.repo.default_branch;
			return jsonRes(onDefaultBranch && claBytes !== null ? [{ sha: CLA_COMMIT }] : []);
		}
		if (method === 'GET' && u.pathname === `${REPO_PATH}/contents/CLA.md`) {
			if (u.searchParams.get('ref') !== CLA_COMMIT || claBytes === null) {
				return jsonRes({ message: 'Not Found' }, 404);
			}
			// Like the real Contents API, return raw Markdown only for the raw+json Accept header.
			return headers.get('accept') === 'application/vnd.github.raw+json'
				? new Response(claBytes)
				: jsonRes({
						type: 'file',
						encoding: 'base64',
						content: Buffer.from(claBytes).toString('base64'),
					});
		}
		if (u.pathname === `${REPO_PATH}/issues/${pr.number}/comments`) {
			if (method === 'GET') return jsonRes(comments);
			if (method === 'POST') {
				const created = botComment(9001 + postedComments.length, String(body.body));
				postedComments.push(created);
				comments.push(created);
				return jsonRes(created, 201);
			}
		}
		const commentId = Number(u.pathname.match(/\/issues\/comments\/(\d+)$/)?.[1]);
		if (method === 'GET' && commentId) {
			const found = [...comments, ...unlistedComments].find((c) => c.id === commentId);
			return found ? jsonRes(found) : jsonRes({ message: 'Not Found' }, 404);
		}
		if (method === 'PATCH' && commentId) {
			const updated = botComment(commentId, String(body.body));
			updatedCommentIds.push(commentId);
			comments.splice(
				comments.findIndex((c) => c.id === commentId),
				1,
				updated,
			);
			return jsonRes(updated);
		}
		const reactionId = Number(u.pathname.match(/\/issues\/comments\/(\d+)\/reactions$/)?.[1]);
		if (method === 'POST' && reactionId) {
			reactions.push({ id: reactionId, content: String(body.content) });
			return jsonRes({ id: 1, content: body.content }, 201);
		}
		if (method === 'POST' && u.pathname === `${REPO_PATH}/check-runs`) {
			checkRuns.push(body as unknown as CheckRun);
			return jsonRes({ id: 1, ...body }, 201);
		}
		return unhandled();
	};

	return {
		fetchFn,
		calls,
		graphQLCursors,
		checkRuns,
		postedComments,
		updatedCommentIds,
		reactions,
	};
};

const countEvents = (raw: ReturnType<typeof createMemoryD1>['raw']) =>
	(raw.prepare('SELECT COUNT(*) AS n FROM cla_events').get() as { n: number }).n;

const grantAlice = (raw: ReturnType<typeof createMemoryD1>['raw']) =>
	insertEvent(raw, {
		action: 'granted',
		scope: repoScope(REPO.id),
		claSha256: CLA_SHA,
		userId: 42,
		pullRequest: 1,
		commentId: 100,
		commentBody: CLA_ACCEPTANCE,
		occurredAt: '2026-12-07T12:00:00.000Z',
	});

describe('webhook', () => {
	it('serves only POST /webhook', async () => {
		const env = baseEnv(createMemoryD1().db);
		for (const path of ['/', '/health']) {
			const res = await handleWebhook(
				new Request(`https://quick-cla.example.com${path}`),
				env,
			);
			assert.equal(res.status, 404, path);
		}
		const get = await handleWebhook(new Request(WEBHOOK_URL), env);
		assert.equal(get.status, 405);
		assert.equal(get.headers.get('allow'), 'POST');
	});

	it('rejects a wrong or missing signature', async () => {
		const mem = createMemoryQueue();
		const env = baseEnv(createMemoryD1().db, mem.queue);
		const forged = signedRequest('pull_request', {}, { secret: 'wrong' });
		const unsigned = new Request(WEBHOOK_URL, {
			method: 'POST',
			headers: { 'x-github-event': 'pull_request' },
			body: '{}',
		});
		for (const req of [forged, unsigned]) {
			assert.equal((await handleWebhook(req, env)).status, 401);
		}
		assert.equal(mem.sent.length, 0);
	});

	it('answers ping', async () => {
		const pong = await handleWebhook(
			signedRequest('ping', { zen: 'hi' }),
			baseEnv(createMemoryD1().db),
		);
		assert.equal(pong.status, 200);
		assert.deepEqual(await pong.json(), { ok: true, action: 'pong' });
	});

	it('rejects a body that is valid JSON only after lossy UTF-8 decoding', async () => {
		const mem = createMemoryQueue();
		const json = JSON.stringify({
			...ENVELOPE,
			action: 'opened',
			pull_request: { number: 7, state: 'open' },
			x: '',
		});
		const bytes = Buffer.concat([
			Buffer.from(json.slice(0, -2)),
			Buffer.from([0xff]),
			Buffer.from('"}'),
		]);
		const res = await handleWebhook(
			signedRequest('pull_request', bytes),
			baseEnv(createMemoryD1().db, mem.queue),
		);
		assert.equal(res.status, 400);
		assert.equal(mem.sent.length, 0);
	});

	it('rejects a payload that fails its schema without leaking decoder details', async () => {
		const res = await handleWebhook(
			signedRequest('pull_request', { action: 'opened' }),
			baseEnv(createMemoryD1().db),
		);
		assert.equal(res.status, 400);
		assert.deepEqual(await res.json(), { ok: false, error: 'Invalid webhook payload' });
	});

	it('ignores events that need no check', async (t) => {
		const mem = createMemoryQueue();
		const env = baseEnv(createMemoryD1().db, mem.queue);
		const cases: ReadonlyArray<readonly [string, Request]> = [
			[
				'bot comment',
				issueCommentEvent(restComment(1, { uid: 99, login: 'some-bot', type: 'Bot' })),
			],
			['app-posted comment', issueCommentEvent(restComment(10, { viaApp: true }))],
			['ordinary comment', issueCommentEvent(restComment(2, { body: 'Looks good to me!' }))],
			['edited comment', issueCommentEvent(restComment(3), { action: 'edited' })],
			['comment on an issue', issueCommentEvent(restComment(4), { onPullRequest: false })],
			['comment on a closed PR', issueCommentEvent(restComment(5), { state: 'closed' })],
			['closed PR', pullRequestEvent({ action: 'edited', state: 'closed' })],
			['labeled PR', pullRequestEvent({ action: 'labeled' })],
			['another check run', checkRunEvent({ name: 'Other Check' })],
			['created check run', checkRunEvent({ action: 'created' })],
			['check run without a PR number', checkRunEvent({ externalId: 'abc' })],
			['completed check suite', checkSuiteEvent({ action: 'completed' })],
			['push without a CLA.md change', pushEvent({ modified: ['README.md'] })],
			['push to another branch', pushEvent({ ref: 'refs/heads/feature' })],
			['unhandled event', signedRequest('installation', { action: 'created' })],
		];
		for (const [name, req] of cases) {
			await t.test(name, async () => {
				const res = await handleWebhook(req, env);
				assert.equal(res.status, 200);
				assert.deepEqual(await res.json(), { ok: true, action: 'ignored' });
			});
		}
		assert.equal(mem.sent.length, 0);
	});

	it('queues a check for opened, reopened, synchronized and edited PRs', async () => {
		const mem = createMemoryQueue();
		const env = baseEnv(createMemoryD1().db, mem.queue);
		for (const action of ['opened', 'reopened', 'synchronize', 'edited']) {
			const res = await handleWebhook(pullRequestEvent({ action }), env);
			assert.equal(res.status, 202, action);
			assert.deepEqual(await res.json(), { ok: true, action: 'queued', deliveryId: 'del-1' });
		}
		assert.deepEqual(
			mem.sent,
			Array.from({ length: 4 }, () => ({ ...checkPullRequestJob(7), deliveryId: 'del-1' })),
		);
	});

	it('queues one check per PR of a re-run check suite', async () => {
		const mem = createMemoryQueue();
		const res = await handleWebhook(
			checkSuiteEvent({ pullRequests: [{ number: 7 }, { number: 8 }, { number: 7 }] }),
			baseEnv(createMemoryD1().db, mem.queue),
		);
		assert.equal(res.status, 202);
		assert.deepEqual(
			mem.sent.map((job) => ('prNumber' in job ? job.prNumber : null)),
			[7, 8],
		);
	});
});

describe('pull request check', () => {
	it('runs the acceptance lifecycle', async () => {
		const { db, raw } = createMemoryD1();
		const mock = createMockGitHub();

		const open = await dispatchWebhook(pullRequestEvent(), db, mock.fetchFn);
		assert.equal(open.res.status, 202);
		assert.deepEqual(open.acked, ['msg-1']);
		const statusComment = mock.postedComments[0]!;
		assert.ok(statusComment.body.includes(COMMENT_MARKER));
		assert.ok(statusComment.body.includes(`/blob/${CLA_COMMIT}/CLA.md`));
		assert.match(
			statusComment.body,
			/<details><summary>What we store when you sign<\/summary>[\s\S]*<\/details>\n\nSee the \[privacy notice\]\(https:\/\/example\.com\/privacy\) for data handling and your right to object\./,
		);
		assert.deepEqual(
			mock.checkRuns.map((run) => [
				run.name,
				run.head_sha,
				run.conclusion,
				run.details_url,
				run.external_id,
			]),
			[[CHECK_NAME, HEAD_SHA, 'action_required', statusComment.html_url, '7']],
		);

		// Alice accepts, with whitespace around the phrase.
		const acceptComment = restComment(501, { body: `  ${CLA_ACCEPTANCE}  \r\n` });
		const acceptMock = createMockGitHub({ comments: [statusComment, acceptComment] });
		const accept = await dispatchWebhook(
			issueCommentEvent(acceptComment),
			db,
			acceptMock.fetchFn,
		);
		assert.deepEqual(accept.acked, ['msg-1']);
		assert.deepEqual(
			{ ...raw.prepare('SELECT cla_sha256, content FROM agreements').get() },
			{ cla_sha256: CLA_SHA, content: CLA_TEXT },
		);
		const { recorded_at, ...storedEvent } = raw
			.prepare(
				'SELECT github_user_id, comment_id, comment_body, occurred_at, recorded_at FROM cla_events',
			)
			.get() as {
			github_user_id: number;
			comment_id: number;
			comment_body: string;
			occurred_at: string;
			recorded_at: string;
		};
		assert.deepEqual(storedEvent, {
			github_user_id: 42,
			comment_id: 501,
			comment_body: CLA_ACCEPTANCE,
			occurred_at: '2026-12-07T14:32:10.000Z',
		});
		assert.match(recorded_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
		assert.deepEqual(acceptMock.updatedCommentIds, [statusComment.id]);
		assert.ok(acceptMock.checkRuns[0]!.output.summary.includes(PRIVACY_LINK));
		assert.deepEqual(acceptMock.reactions, [{ id: 501, content: 'hooray' }]);
		assert.equal(acceptMock.checkRuns[0]!.conclusion, 'success');
		// The grant covers Alice's other PRs too.
		assert.deepEqual(accept.sent.slice(1), [
			{
				_tag: 'CheckRepo',
				repo: REPO.full_name,
				repoId: REPO.id,
				installationId: 10,
				deliveryId: 'del-1',
			},
		]);
	});

	it('replies once to a bystander acceptance and ignores human copycat replies', async () => {
		const { db, raw } = createMemoryD1();
		const bystander = restComment(500, { uid: 555, login: 'bystander' });
		const mock = createMockGitHub({ comments: [bystander] });

		const first = await dispatchWebhook(issueCommentEvent(bystander), db, mock.fetchFn);
		assert.deepEqual(first.acked, ['msg-1']);
		assert.equal(mock.checkRuns.length, 0);
		assert.equal(countEvents(raw), 0);
		assert.equal(mock.postedComments.length, 1);

		const reply = mock.postedComments[0]!.body;
		assert.ok(reply.includes('@bystander'));
		assert.ok(reply.includes('GitHub Settings'));
		assert.ok(reply.includes('new comment'));
		assert.ok(reply.includes(PRIVACY_LINK));

		// Own bot reply deduplicates a repeat.
		await dispatchWebhook(issueCommentEvent(bystander), db, mock.fetchFn);
		assert.equal(mock.postedComments.length, 1);

		// A human repeating the bot's reply must not suppress it.
		const copycatMock = createMockGitHub({
			comments: [restComment(499, { uid: 77, login: 'copycat', body: reply }), bystander],
		});
		await dispatchWebhook(issueCommentEvent(bystander), db, copycatMock.fetchFn);
		assert.deepEqual(
			copycatMock.postedComments.map((c) => c.body),
			[reply],
		);
	});

	it('still publishes the check run when syncing the status comment fails', async () => {
		const mock = createMockGitHub();
		const fetchFn: typeof globalThis.fetch = async (input, init) =>
			init?.method === 'POST' && String(input).endsWith('/issues/7/comments')
				? new Response('forbidden', { status: 403 })
				: mock.fetchFn(input, init);
		const { acked, retried } = await dispatchWebhook(
			pullRequestEvent(),
			createMemoryD1().db,
			fetchFn,
		);
		assert.deepEqual([acked, retried], [['msg-1'], []]);
		assert.equal(mock.checkRuns.length, 1);
		assert.equal(mock.checkRuns[0]!.details_url, `https://github.com/${REPO.full_name}/pull/7`);
	});

	it('retries an acceptance whose re-check fails to queue', async () => {
		const { db } = createMemoryD1();
		const mock = createMockGitHub({ comments: [restComment(501)] });
		const mem = createMemoryQueue();
		let failures = 1;
		const flakyQueue = {
			sendBatch: async (messages: ReadonlyArray<{ body: JobEncoded }>) => {
				if (failures-- > 0) throw new Error('Queue unavailable');
				return mem.queue.sendBatch(messages);
			},
		} as unknown as Queue<JobEncoded>;
		const env = baseEnv(db, flakyQueue);

		const job = checkPullRequestJob(7, { id: 501, body: CLA_ACCEPTANCE });
		const first = makeBatch([job]);
		await handleQueue(first.batch, env, mock.fetchFn);
		assert.deepEqual(first.retried, ['msg-1']);

		const second = makeBatch([job], 2);
		await handleQueue(second.batch, env, mock.fetchFn);
		assert.deepEqual(second.acked, ['msg-1']);
		assert.deepEqual(
			mem.sent.map((job) => job._tag),
			['CheckRepo'],
		);
		assert.deepEqual(mock.reactions, [{ id: 501, content: 'hooray' }]);
	});

	it('reads CLA.md from the default branch, whatever its name', async () => {
		const mock = createMockGitHub({ pr: restPullRequest({ defaultBranch: 'trunk' }) });
		await dispatchWebhook(pullRequestEvent(), createMemoryD1().db, mock.fetchFn);
		assert.ok(
			mock.calls.includes(
				`GET api.github.com${REPO_PATH}/commits?path=CLA.md&sha=trunk&per_page=1`,
			),
		);
		assert.ok(
			mock.calls.includes(`GET api.github.com${REPO_PATH}/contents/CLA.md?ref=${CLA_COMMIT}`),
		);
		assert.equal(mock.checkRuns.length, 1);
	});

	it('trusts only valid non-GitHub signatures from the commit author', async (t) => {
		const { db, raw } = createMemoryD1();
		grantAlice(raw);
		const cases: ReadonlyArray<readonly [string, Parameters<typeof graphQLCommit>[0], string]> =
			[
				['signed by Alice', { signature: signedBy(42) }, 'success'],
				['signed by another user', { signature: signedBy(99) }, 'action_required'],
				[
					'invalid signature',
					{ signature: { ...signedBy(42), isValid: false } },
					'action_required',
				],
				[
					'GitHub web-flow signature',
					{ signature: { isValid: true, wasSignedByGitHub: true, signerId: 19864447 } },
					'action_required',
				],
				['unsigned', {}, 'action_required'],
			];
		for (const [name, commit, conclusion] of cases) {
			await t.test(name, async () => {
				const mock = createMockGitHub({
					pr: restPullRequest({ uid: 99, login: 'attacker' }),
					commits: [graphQLCommit(commit)],
				});
				await dispatchWebhook(pullRequestEvent(), db, mock.fetchFn);
				assert.equal(mock.checkRuns[0]!.conclusion, conclusion);
			});
		}
	});

	it('checks co-authors and fails when GitHub hides some authors', async (t) => {
		const { db, raw } = createMemoryD1();
		grantAlice(raw);
		for (const [name, authors, summary] of [
			[
				'co-author needs to accept',
				{ coAuthors: [{ uid: 43, login: 'bob' }] },
				/\*\*Pending signature:\*\* @bob\n/,
			],
			['hidden authors fail closed', { hiddenAuthors: 1 }, /Too many commit authors/],
		] as const) {
			await t.test(name, async () => {
				const mock = createMockGitHub({
					commits: [graphQLCommit({ signature: signedBy(42), ...authors })],
				});
				await dispatchWebhook(pullRequestEvent(), db, mock.fetchFn);
				assert.equal(mock.checkRuns[0]!.conclusion, 'action_required');
				assert.match(mock.checkRuns[0]!.output.summary, summary);
			});
		}
	});

	it('follows GraphQL pagination', async () => {
		const { db, raw } = createMemoryD1();
		grantAlice(raw);
		const mock = createMockGitHub({
			pr: restPullRequest({ commits: 2 }),
			graphQLPageSize: 1,
			commits: [
				graphQLCommit({ sha: '000000000001', signature: signedBy(42) }),
				graphQLCommit({
					uid: 43,
					login: 'bob',
					signature: signedBy(43),
				}),
			],
		});
		await dispatchWebhook(pullRequestEvent(), db, mock.fetchFn);
		assert.deepEqual(mock.graphQLCursors, [null, '1']);
		assert.match(mock.postedComments[0]!.body, /\*\*Pending signature:\*\* @bob\n/);
	});

	it('retries when the PR head moves between GraphQL commit pages', async () => {
		const { db, raw } = createMemoryD1();
		grantAlice(raw);
		const mock = createMockGitHub({
			pr: restPullRequest({ commits: 2 }),
			graphQLPageSize: 1,
			graphQLHeadRefOids: ['other_head_sha', HEAD_SHA],
			commits: [
				graphQLCommit({ sha: '000000000001', signature: signedBy(42) }),
				graphQLCommit({ sha: HEAD_SHA, signature: signedBy(42) }),
			],
		});
		const { acked, retried } = await dispatchWebhook(pullRequestEvent(), db, mock.fetchFn);
		assert.deepEqual([acked, retried], [[], ['msg-1']]);
		assert.equal(mock.checkRuns.length, 0);
	});

	it('retries when GraphQL reports an error, no pull request or no cursor', async (t) => {
		const page = graphQLPage([graphQLCommit()]);
		const cases: ReadonlyArray<readonly [string, unknown]> = [
			['errors alongside data', { ...page, errors: [{ message: 'Something went wrong' }] }],
			['no pull request', { data: { repository: { pullRequest: null } } }],
			[
				'next page without a cursor',
				graphQLPage([graphQLCommit()], null, {
					pageInfo: { hasNextPage: true, endCursor: null },
				}),
			],
		];
		for (const [name, graphQLBody] of cases) {
			await t.test(name, async () => {
				const mock = createMockGitHub({ graphQLBody });
				const { retried } = await dispatchWebhook(
					pullRequestEvent(),
					createMemoryD1().db,
					mock.fetchFn,
				);
				assert.deepEqual(retried, ['msg-1']);
				assert.equal(mock.checkRuns.length, 0);
			});
		}
	});

	it('uses an unlisted authorship comment without recording an individual grant', async () => {
		const { db, raw } = createMemoryD1();
		grantAlice(raw);
		const confirmComment = restComment(601, { body: HEAD_CONFIRMATION });
		// The attacker pushed Alice's unsigned commit, so only her fresh comment confirms authorship.
		const mock = createMockGitHub({
			pr: restPullRequest({ uid: 99, login: 'attacker' }),
			commits: [graphQLCommit()],
			unlistedComments: [confirmComment],
		});
		await dispatchWebhook(issueCommentEvent(confirmComment), db, mock.fetchFn);
		assert.equal(mock.checkRuns[0]!.conclusion, 'success');
		assert.equal(mock.reactions.length, 0);
		assert.equal(countEvents(raw), 1);
	});

	it('replies once and records no grant when a contributor signs an outdated CLA version', async () => {
		const comment = restComment(710, { body: acceptancePhrase('0'.repeat(64)) });
		const pinnedUrl = `https://github.com/${REPO.full_name}/blob/${CLA_COMMIT}/CLA.md`;
		const { db, raw } = createMemoryD1();
		const mock = createMockGitHub({ comments: [comment] });
		const first = await dispatchWebhook(issueCommentEvent(comment), db, mock.fetchFn);
		assert.deepEqual([first.acked, first.retried], [['msg-1'], []]);
		assert.equal(countEvents(raw), 0);
		assert.equal(mock.checkRuns.length, 0);
		assert.equal(mock.postedComments.length, 1);
		const reply = mock.postedComments[0]!.body;
		assert.ok(reply.includes('@alice'));
		assert.ok(reply.includes(pinnedUrl));
		assert.ok(reply.includes(CLA_ACCEPTANCE));
		assert.ok(reply.includes(PRIVACY_LINK));
		await dispatchWebhook(issueCommentEvent(comment), db, mock.fetchFn);
		assert.equal(mock.postedComments.length, 1);
	});

	it('skips jobs that cannot produce a verdict', async (t) => {
		const invalidUtf8 = new Uint8Array([0xff, 0xfe]);
		const bystanderConfirm = restComment(706, {
			uid: 555,
			login: 'bystander',
			body: HEAD_CONFIRMATION,
		});
		const cases: ReadonlyArray<
			readonly [string, Request, Parameters<typeof createMockGitHub>[0]]
		> = [
			['no CLA.md', pullRequestEvent(), { claBytes: null }],
			['CLA.md is not UTF-8', pullRequestEvent(), { claBytes: invalidUtf8 }],
			[
				'PR closed since the event',
				pullRequestEvent(),
				{ pr: restPullRequest({ state: 'closed' }) },
			],
			['comment deleted', issueCommentEvent(restComment(701)), {}],
			[
				'comment edited to another version before fetch',
				issueCommentEvent(restComment(705, { body: acceptancePhrase('0'.repeat(64)) })),
				{ comments: [restComment(705, { body: CLA_ACCEPTANCE })] },
			],
			[
				'comment edited with same text',
				issueCommentEvent(restComment(707)),
				{ comments: [restComment(707, { edited: true })] },
			],
			[
				'authorship confirmation by a bystander',
				issueCommentEvent(bystanderConfirm),
				{ comments: [bystanderConfirm] },
			],
			[
				'comment posted by an app',
				issueCommentEvent(restComment(703)),
				{ comments: [restComment(703, { viaApp: true })] },
			],
		];
		for (const [name, req, options] of cases) {
			await t.test(name, async () => {
				const { db, raw } = createMemoryD1();
				const mock = createMockGitHub(options);
				const { acked, retried } = await dispatchWebhook(req, db, mock.fetchFn);
				assert.deepEqual([acked, retried], [['msg-1'], []]);
				assert.equal(mock.checkRuns.length, 0);
				assert.equal(mock.postedComments.length, 0);
				assert.equal(countEvents(raw), 0);
			});
		}
	});

	it('exempts the numeric user IDs in ALLOWLIST', async () => {
		const mock = createMockGitHub({
			pr: restPullRequest({ uid: 7, login: 'Owner' }),
			commits: [graphQLCommit({ uid: 7, login: 'Owner' })],
		});
		await dispatchWebhook(pullRequestEvent(), createMemoryD1().db, mock.fetchFn, {
			ALLOWLIST: ' 7 , 99 ',
		});
		assert.equal(mock.postedComments.length, 0);
		assert.equal(mock.checkRuns[0]!.conclusion, 'success');
	});

	it('omits the privacy notice link when PRIVACY_NOTICE_URL is unset', async () => {
		const mock = createMockGitHub();
		await dispatchWebhook(pullRequestEvent(), createMemoryD1().db, mock.fetchFn, {
			PRIVACY_NOTICE_URL: undefined,
		});
		assert.equal(mock.checkRuns[0]!.conclusion, 'action_required');
		assert.doesNotMatch(mock.checkRuns[0]!.output.summary, /privacy notice/);
	});

	it('re-evaluates a covered author on check run and check suite re-runs', async (t) => {
		const { db, raw } = createMemoryD1();
		grantAlice(raw);
		// A fork PR's check run lists no pull requests, so its PR number comes from external_id.
		for (const [name, req] of [
			['check run', checkRunEvent()],
			['check suite', checkSuiteEvent()],
		] as const) {
			await t.test(name, async () => {
				const mock = createMockGitHub();
				await dispatchWebhook(req, db, mock.fetchFn);
				assert.equal(mock.checkRuns[0]!.conclusion, 'success');
			});
		}
		assert.equal(countEvents(raw), 1);
	});

	it('stores a CLA with a byte order mark byte for byte', async () => {
		const bomBytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(CLA_TEXT)]);
		const bomAcceptance = restComment(701, { body: acceptancePhrase(sha256Hex(bomBytes)) });
		const { db, raw } = createMemoryD1();
		const mock = createMockGitHub({ claBytes: bomBytes, comments: [bomAcceptance] });
		await dispatchWebhook(issueCommentEvent(bomAcceptance), db, mock.fetchFn);
		const stored = raw.prepare('SELECT cla_sha256, content FROM agreements').get() as {
			cla_sha256: string;
			content: string;
		};
		assert.equal(stored.cla_sha256, sha256Hex(bomBytes));
		assert.equal(sha256Hex(stored.content), sha256Hex(bomBytes));
	});

	it('retries when the head moves between reading the PR and listing its commits', async () => {
		const mock = createMockGitHub({
			pr: restPullRequest({ sha: 'older_head_sha' }),
			graphQLHeadRefOids: ['newer_head_sha'],
			commits: [graphQLCommit({ sha: 'newer_head_sha' })],
			comments: [restComment(701)],
		});
		const { acked, retried } = await dispatchWebhook(
			issueCommentEvent(restComment(701)),
			createMemoryD1().db,
			mock.fetchFn,
		);
		assert.deepEqual([acked, retried], [[], ['msg-1']]);
		assert.equal(mock.checkRuns.length, 0);
	});

	it('retries auth, rate limits and transient errors, and drops permanent failures', async () => {
		const mock = createMockGitHub({ pr: restPullRequest({ number: 8 }) });
		const failing = [401, 403, 408, 429, 503, 404, 422];
		const fetchFn: typeof globalThis.fetch = async (input, init) => {
			const status = Number(String(input).match(/\/pulls\/(\d{3})$/)?.[1]);
			return failing.includes(status)
				? new Response('error', { status })
				: mock.fetchFn(input, init);
		};
		const { batch, acked, retried } = makeBatch(
			[...failing, 8].map((n) => checkPullRequestJob(n)),
		);
		await handleQueue(batch, baseEnv(createMemoryD1().db), fetchFn);
		assert.deepEqual(retried, ['msg-1', 'msg-2', 'msg-3', 'msg-4', 'msg-5']);
		assert.deepEqual(acked, ['msg-6', 'msg-7', 'msg-8']);
		assert.equal(mock.checkRuns.length, 1);
	});

	it('doubles the retry delay per attempt, up to 16 minutes', async () => {
		const fetchFn: typeof globalThis.fetch = async (input, init) =>
			String(input).endsWith('/pulls/7')
				? new Response('error', { status: 503 })
				: createMockGitHub().fetchFn(input, init);
		const delays: Array<number | undefined> = [];
		for (const attempts of [1, 3, 9]) {
			const { batch, retryDelays } = makeBatch([checkPullRequestJob(7)], attempts);
			await handleQueue(batch, baseEnv(createMemoryD1().db), fetchFn);
			delays.push(...retryDelays);
		}
		assert.deepEqual(delays, [30, 120, 960]);
	});

	it('drops a job that fails to decode', async () => {
		const malformed = makeBatch([{ bad: true }]);
		await handleQueue(
			malformed.batch,
			baseEnv(createMemoryD1().db),
			createMockGitHub().fetchFn,
		);
		assert.deepEqual([malformed.acked, malformed.retried], [['msg-1'], []]);
	});
});

describe('repository check', () => {
	const otherOpenPrs = Array.from({ length: 101 }, (_, i) => 8 + i);

	it('queues a check for every open PR when CLA.md changes on the default branch', async () => {
		const mock = createMockGitHub({ otherOpenPrs });
		const push = await dispatchWebhook(pushEvent(), createMemoryD1().db, mock.fetchFn);
		assert.equal(push.res.status, 202);
		assert.deepEqual(push.acked, ['msg-1']);
		assert.deepEqual(push.batchSizes, [1, 100, 2]);
		assert.deepEqual(
			push.sent.map((job) => ('prNumber' in job ? job.prNumber : job._tag)),
			['CheckRepo', 7, ...otherOpenPrs],
		);
	});

	it('stops listing PRs at a page link to another host', async () => {
		const mock = createMockGitHub({ otherOpenPrs, pullsLinkOrigin: 'https://evil.example' });
		const push = await dispatchWebhook(pushEvent(), createMemoryD1().db, mock.fetchFn);
		assert.deepEqual(push.acked, ['msg-1']);
		assert.equal(push.sent.length, 1 + 100);
		assert.ok(mock.calls.every((call) => !call.includes('evil.example')));
	});
});
