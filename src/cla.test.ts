import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DateTime, HashSet, Option } from 'effect';
import {
	ACCEPTANCE_PHRASE,
	COMMENT_MARKER,
	cclaScope,
	collectAuthors,
	coveredByCcla,
	evaluate,
	hasActiveGrant,
	isAcceptanceComment,
	parseAllowlist,
	projectEvents,
	repoScope,
} from './cla.ts';
import type { CclaRecord, ClaEvent, Commit, CommitAuthor, IssueComment } from './model.ts';

const REPO = 'example/repo';
const REPO_ID = 1001;
const CLA_SHA = '1'.repeat(64);
const CLA_REF = 'abc123def456';

const utc = (iso: string) => DateTime.makeUnsafe(iso);

interface AuthorSpec {
	readonly uid?: number;
	readonly login?: string;
	readonly type?: string;
	readonly email?: string;
}

const ALICE: AuthorSpec = { uid: 42, login: 'alice', email: 'alice@example.com' };

const commitAuthor = ({
	uid,
	login = '',
	type = 'User',
	email = '',
}: AuthorSpec): CommitAuthor => ({
	email,
	user: uid === undefined ? Option.none() : Option.some({ id: uid, login, type }),
});

const commit = (
	sha: string,
	{
		author = ALICE,
		coAuthors = [],
		committedAt = '2026-12-07T13:00:00Z',
		verifiedAuthorId,
	}: {
		author?: AuthorSpec;
		coAuthors?: ReadonlyArray<AuthorSpec>;
		committedAt?: string;
		verifiedAuthorId?: number;
	} = {},
): Commit => ({
	sha,
	committedAt: utc(committedAt),
	verifiedAuthorId: Option.fromUndefinedOr(verifiedAuthorId),
	authors: [author, ...coAuthors].map(commitAuthor),
	authorsTruncated: false,
});

const issueComment = (
	id: number,
	body: string,
	{ uid = 42, login = 'alice', type = 'User', at = '2026-12-07T14:00:00Z', viaApp = false } = {},
): IssueComment => ({
	id,
	body,
	html_url: Option.some(`https://github.com/${REPO}/pull/7#issuecomment-${id}`),
	created_at: utc(at),
	user: Option.some({ id: uid, login, type }),
	performed_via_github_app: viaApp ? Option.some({ slug: 'some-app' }) : Option.none(),
});

const ownBotComment = (body: string) =>
	issueComment(9001, body, { uid: 99999, login: 'quick-cla[bot]', type: 'Bot' });

const event = (
	seq: number,
	action: ClaEvent['action'],
	scope: string,
	uid: number,
	claSha256 = CLA_SHA,
): ClaEvent => ({ seq, action, scope, cla_sha256: claSha256, github_user_id: uid });

const aliceGrant = event(1, 'granted', repoScope(REPO_ID), 42);

const runEval = ({
	prAuthorId = 42,
	expectedCommitCount = 1,
	commits,
	comments = [],
	events = [],
	repoId = REPO_ID,
}: {
	prAuthorId?: number;
	expectedCommitCount?: number;
	commits: ReadonlyArray<Commit>;
	comments?: ReadonlyArray<IssueComment>;
	events?: ReadonlyArray<ClaEvent>;
	repoId?: number;
}) =>
	evaluate({
		pr: { commits: expectedCommitCount },
		commitCount: commits.length,
		summary: collectAuthors(commits, Option.some(prAuthorId), parseAllowlist('owner')),
		comments,
		coverage: projectEvents(events),
		cclas: [],
		repo: REPO,
		repoId,
		agreement: { ref: CLA_REF, sha256: CLA_SHA },
		privacyContact: Option.some('privacy@example.com'),
	});

const bodyOf = (result: ReturnType<typeof runEval>) => result.output.summary;

describe('isAcceptanceComment', () => {
	it('matches only the exact phrase', () => {
		assert.equal(isAcceptanceComment(ACCEPTANCE_PHRASE), true);
		for (const body of [
			ACCEPTANCE_PHRASE.toLowerCase(),
			ACCEPTANCE_PHRASE.slice(0, -1),
			'@quick-cla recheck',
			'LGTM',
		]) {
			assert.equal(isAcceptanceComment(body), false, body);
		}
	});
});

describe('parseAllowlist', () => {
	it('trims, lowercases and drops empty entries', () => {
		const allowlist = parseAllowlist(' Owner ,, Bob ');
		assert.deepEqual([...allowlist].sort(), ['bob', 'owner']);
	});
});

describe('projectEvents', () => {
	const scope = repoScope(REPO_ID);

	it('replays events in sequence order', () => {
		const coverage = projectEvents([
			event(3, 'granted', scope, 42),
			event(1, 'granted', scope, 42),
			event(2, 'revoked', scope, 42),
		]);
		assert.equal(hasActiveGrant(coverage, scope, 42, CLA_SHA), true);

		const revoked = projectEvents([
			event(2, 'revoked', scope, 42),
			event(1, 'granted', scope, 42),
		]);
		assert.equal(hasActiveGrant(revoked, scope, 42, CLA_SHA), false);
	});

	it('keeps scopes, users and agreements apart', () => {
		const coverage = projectEvents([
			event(1, 'granted', scope, 42),
			event(2, 'granted', cclaScope('example-corp'), 101),
			event(3, 'revoked', cclaScope('example-corp'), 102),
		]);
		assert.equal(hasActiveGrant(coverage, scope, 42, CLA_SHA), true);
		assert.equal(hasActiveGrant(coverage, scope, 101, CLA_SHA), false);
		assert.equal(hasActiveGrant(coverage, cclaScope('example-corp'), 101, CLA_SHA), true);
		assert.equal(hasActiveGrant(coverage, scope, 42, '2'.repeat(64)), false);
	});
});

describe('coveredByCcla', () => {
	const otherSha = '2'.repeat(64);
	const ccla: CclaRecord = {
		entity_slug: 'example-corp',
		cla_sha256: CLA_SHA,
		repositories: [REPO],
		corporate_domains: ['example.ch', 'sub.example.ch'],
	};
	const coverage = projectEvents([
		event(1, 'granted', cclaScope('example-corp'), 101),
		event(2, 'granted', cclaScope('example-corp'), 101, otherSha),
	]);
	const check = ({
		records = [ccla],
		repo = REPO,
		uid = 101,
		emails = ['a@example.ch'],
		claSha256 = CLA_SHA,
	}: {
		records?: ReadonlyArray<CclaRecord>;
		repo?: string;
		uid?: number;
		emails?: ReadonlyArray<string>;
		claSha256?: string;
	} = {}) =>
		coveredByCcla({ cclas: records, coverage, repo, claSha256 })({
			userId: uid,
			emails: HashSet.fromIterable(emails),
		});

	it('covers an active member whose emails all use corporate domains', () => {
		assert.equal(check(), true);
		assert.equal(check({ emails: ['a@sub.example.ch', 'b@example.ch'] }), true);
	});

	it('covers any repository for a wildcard record', () => {
		assert.equal(check({ repo: 'example/other-repo' }), false);
		assert.equal(
			check({ records: [{ ...ccla, repositories: ['*'] }], repo: 'example/other-repo' }),
			true,
		);
	});

	it('requires the record to name the agreement being checked', () => {
		// Member 101 holds a grant for otherSha too, so only the record's hash can refuse it.
		assert.equal(check({ claSha256: otherSha }), false);
	});

	it('rejects non-members and foreign, empty or missing emails', () => {
		assert.equal(check({ uid: 999 }), false);
		for (const emails of [
			['a@gmail.com'],
			['a@example.ch', 'a@gmail.com'],
			['a@example.ch', ''],
			['@example.ch'],
			[],
		]) {
			assert.equal(check({ emails }), false, JSON.stringify(emails));
		}
	});
});

describe('evaluate', () => {
	it('asks pending authors to accept, then passes once they have', () => {
		const commits = [commit('111111111111')];
		const pending = runEval({ commits });
		assert.equal(pending.conclusion, 'action_required');
		assert.equal(pending.commentAction._tag, 'Create');
		assert.match(bodyOf(pending), /\*\*Pending acceptance:\*\* @alice/);
		assert.ok(bodyOf(pending).includes(ACCEPTANCE_PHRASE));
		assert.ok(bodyOf(pending).includes(`https://github.com/${REPO}/blob/${CLA_REF}/CLA.md`));
		assert.match(
			bodyOf(pending),
			/<details><summary>What we store when you accept<\/summary>[\s\S]*Contact: privacy@example\.com\.\n<\/details>/,
		);

		const statusComment = ownBotComment(bodyOf(pending));
		const accepted = runEval({ commits, comments: [statusComment], events: [aliceGrant] });
		assert.equal(accepted.conclusion, 'success');
		assert.equal(accepted.commentAction._tag, 'Update');
		assert.equal(accepted.commentAction.commentId, 9001);
		assert.deepEqual(accepted.statusUrl, statusComment.html_url);
	});

	it('leaves an unchanged status comment alone', () => {
		const commits = [commit('111111111111')];
		const statusComment = ownBotComment(bodyOf(runEval({ commits })));
		assert.equal(runEval({ commits, comments: [statusComment] }).commentAction._tag, 'None');
	});

	it('creates no status comment when a PR passes without one', () => {
		const passed = runEval({ commits: [commit('111111111111')], events: [aliceGrant] });
		assert.equal(passed.commentAction._tag, 'None');
	});

	it('applies a grant only to its own repository', () => {
		const result = runEval({
			commits: [commit('111111111111')],
			events: [aliceGrant],
			repoId: REPO_ID + 1,
		});
		assert.equal(result.conclusion, 'action_required');
	});

	it('ignores status-comment markers posted by humans and other bots', () => {
		const result = runEval({
			commits: [commit('111111111111')],
			comments: [
				issueComment(7777, `${COMMENT_MARKER}\nspoofed`, { uid: 99, login: 'spoof' }),
				issueComment(7778, `${COMMENT_MARKER}\nquoted`, {
					uid: 100,
					login: 'github-actions[bot]',
					type: 'Bot',
				}),
			],
		});
		assert.equal(result.commentAction._tag, 'Create');
	});

	describe('authorship of commits pushed by someone else', () => {
		const prAuthorId = 99;
		const unsignedByAlice = commit('222222222222');
		const confirmation = (opts = {}) =>
			issueComment(12, ACCEPTANCE_PHRASE, { at: '2026-12-07T14:00:00Z', ...opts });

		it('needs proof when the commit is signed by another account', () => {
			const result = runEval({
				prAuthorId,
				commits: [commit('222222222222', { verifiedAuthorId: 99 })],
				events: [aliceGrant],
			});
			assert.equal(result.conclusion, 'action_required');
			assert.match(bodyOf(result), /\*\*Authorship confirmation needed:\*\* @alice/);
		});

		it('ignores ordinary, app-posted and earlier comments', () => {
			for (const [label, comment] of [
				['ordinary comment', issueComment(11, "I didn't write this commit.")],
				['app-posted acceptance', confirmation({ viaApp: true })],
				['early acceptance', confirmation({ at: '2026-12-07T12:00:00Z' })],
			] as const) {
				const result = runEval({
					prAuthorId,
					commits: [unsignedByAlice],
					comments: [comment],
					events: [aliceGrant],
				});
				assert.equal(result.conclusion, 'action_required', label);
			}
		});

		it('needs proof again for a commit after the confirmation', () => {
			const result = runEval({
				prAuthorId,
				commits: [
					unsignedByAlice,
					commit('444444444444', { committedAt: '2026-12-07T15:00:00Z' }),
				],
				comments: [confirmation()],
				events: [aliceGrant],
			});
			assert.equal(result.conclusion, 'action_required');
		});
	});

	describe('exempt accounts', () => {
		const renovate: AuthorSpec = {
			uid: 2,
			login: 'renovate[bot]',
			type: 'Bot',
			email: 'renovate[bot]@users.noreply.github.com',
		};
		const owner: AuthorSpec = { uid: 7, login: 'Owner', email: 'owner@example.com' };

		it('need proof when someone else pushes commits under their email', () => {
			for (const author of [owner, renovate]) {
				const result = runEval({
					prAuthorId: 99,
					commits: [commit('999999999999', { author })],
				});
				assert.equal(result.conclusion, 'action_required', author.login);
				assert.ok(bodyOf(result).includes(`@${author.login}`), author.login);
			}
		});

		it('skip exempt co-authors and keep human ones', () => {
			const result = runEval({
				commits: [
					commit('666666666666', {
						verifiedAuthorId: 42,
						coAuthors: [
							{ uid: 43, login: 'bob', email: 'bob@example.com' },
							{
								uid: 98,
								login: 'copilot-swe-agent[bot]',
								type: 'Bot',
								email: 'copilot@users.noreply.github.com',
							},
						],
					}),
				],
				events: [aliceGrant],
			});
			assert.equal(result.conclusion, 'action_required');
			assert.match(bodyOf(result), /\*\*Pending acceptance:\*\* @bob\n/);
			assert.doesNotMatch(bodyOf(result), /copilot/);
		});
	});

	describe('fails closed', () => {
		it('when GitHub lists fewer commits than the PR has', () => {
			const result = runEval({
				expectedCommitCount: 260,
				commits: [commit('444444444444')],
				events: [aliceGrant],
			});
			assert.equal(result.conclusion, 'action_required');
			assert.match(bodyOf(result), /Too many commits/);
		});

		it('when a commit author has no linked account', () => {
			const result = runEval({
				commits: [commit('555555555555', { author: { email: 'someone@example.com' } })],
			});
			assert.equal(result.conclusion, 'action_required');
			assert.match(bodyOf(result), /555555555555 {2}someone@example\.com/);
		});
	});

	describe('rendering limits', () => {
		it('strips backticks and line breaks from unlinked emails and caps their length', () => {
			const email = `evil\`\`\`\r\n${'x'.repeat(200)}@victim.com`;
			const body = bodyOf(
				runEval({ commits: [commit('555555555555', { author: { email } })] }),
			);
			assert.match(body, /555555555555 {2}evil {5}x+\n/);
			assert.doesNotMatch(body, /x{116}/);
		});

		it('lists at most 20 unlinked commits', () => {
			const commits = Array.from({ length: 21 }, (_, i) =>
				commit(`sha${String(i).padStart(9, '0')}`, {
					author: { email: `user${i}@example.com` },
				}),
			);
			const body = bodyOf(runEval({ expectedCommitCount: 21, commits }));
			assert.ok(body.includes('user19@example.com'));
			assert.ok(!body.includes('user20@example.com'));
			assert.ok(body.includes('... and 1 more'));
		});

		it('mentions at most 50 pending authors', () => {
			const commits = Array.from({ length: 51 }, (_, i) =>
				commit(`sha${String(i).padStart(9, '0')}`, {
					author: {
						uid: 1000 + i,
						login: `user${String(i).padStart(2, '0')}`,
						email: `u${i}@example.com`,
					},
				}),
			);
			const body = bodyOf(runEval({ expectedCommitCount: 51, commits }));
			assert.ok(body.includes('@user49 and 1 more'));
			assert.ok(!body.includes('@user50'));
		});
	});
});
