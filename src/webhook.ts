import { Array as Arr, Config, Effect, HashSet, Option, Schema, String as Str } from 'effect';
import { Headers, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { CHECK_NAME, CLA_PATH, isAcceptanceComment, isBot, isOpen } from './cla.ts';
import { decodeUtf8Strict, parseSignatureHeader, verifyWebhookSignature } from './github.ts';
import {
	IssueComment,
	type Job,
	type JobTarget,
	NullishString,
	checkPullRequest,
	checkRepo,
} from './model.ts';
import { JobQueue } from './queue.ts';

// A retarget (edited) keeps the head SHA but changes the commits, so the old check run is stale.
const PULL_REQUEST_ACTIONS = HashSet.make('opened', 'reopened', 'synchronize', 'edited');

const WebhookSecret = Config.schema(
	Schema.Redacted(Schema.NonEmptyString),
	'GITHUB_WEBHOOK_SECRET',
);

const PullRequestNumberFromString = Schema.String.pipe(
	Schema.check(Schema.isPattern(/^[1-9]\d*$/)),
	Schema.decodeTo(Schema.FiniteFromString.pipe(Schema.check(Schema.isInt()))),
);
const decodePullRequestNumberFromString = Schema.decodeOption(PullRequestNumberFromString);

const WebhookRepo = Schema.Struct({ id: Schema.Int, full_name: Schema.String });

const WebhookEnvelope = Schema.Struct({
	installation: Schema.Struct({ id: Schema.Int }),
	repository: WebhookRepo,
});
type WebhookEnvelope = typeof WebhookEnvelope.Type;

const PullRequestWebhook = Schema.Struct({
	...WebhookEnvelope.fields,
	action: Schema.String,
	pull_request: Schema.Struct({ number: Schema.Int, state: Schema.String }),
});

const IssueCommentWebhook = Schema.Struct({
	...WebhookEnvelope.fields,
	action: Schema.String,
	issue: Schema.Struct({
		number: Schema.Int,
		state: Schema.String,
		pull_request: Schema.OptionFromOptionalKey(Schema.Unknown),
	}),
	// The acceptance and bot checks below need the model's trimmed body and user.
	comment: Schema.Struct({
		id: Schema.Int,
		body: IssueComment.fields.body,
		user: IssueComment.fields.user,
	}),
});

const CheckRunWebhook = Schema.Struct({
	...WebhookEnvelope.fields,
	action: Schema.String,
	// GitHub sends rerequested only to the app that created the run, and every CLA Accepted run
	// carries its PR number in external_id.
	check_run: Schema.Struct({
		name: Schema.String,
		external_id: NullishString,
	}),
});

const CheckSuiteWebhook = Schema.Struct({
	...WebhookEnvelope.fields,
	action: Schema.String,
	check_suite: Schema.Struct({
		pull_requests: Schema.Array(Schema.Struct({ number: Schema.Int })).pipe(
			Schema.withDecodingDefaultKey(Effect.succeed([])),
		),
	}),
});

const PushCommit = Schema.Struct({
	added: Schema.Array(Schema.String),
	modified: Schema.Array(Schema.String),
});
type PushCommit = typeof PushCommit.Type;

const PushWebhook = Schema.Struct({
	...WebhookEnvelope.fields,
	ref: Schema.String,
	repository: Schema.Struct({ ...WebhookRepo.fields, default_branch: Schema.String }),
	commits: Schema.Array(PushCommit),
});

const decodePullRequestWebhook = Schema.decodeEffect(Schema.fromJsonString(PullRequestWebhook));
const decodeIssueCommentWebhook = Schema.decodeEffect(Schema.fromJsonString(IssueCommentWebhook));
const decodeCheckRunWebhook = Schema.decodeEffect(Schema.fromJsonString(CheckRunWebhook));
const decodeCheckSuiteWebhook = Schema.decodeEffect(Schema.fromJsonString(CheckSuiteWebhook));
const decodePushWebhook = Schema.decodeEffect(Schema.fromJsonString(PushWebhook));

const json = (body: unknown, status = 200) => HttpServerResponse.jsonUnsafe(body, { status });

const isWebhookPath = (req: HttpServerRequest.HttpServerRequest) =>
	Option.exists(HttpServerRequest.toURL(req), (u) => u.pathname === '/webhook');

const jobTarget = (ev: WebhookEnvelope, deliveryId: Option.Option<string>): JobTarget => ({
	repo: ev.repository.full_name,
	repoId: ev.repository.id,
	installationId: ev.installation.id,
	deliveryId,
});

const touchesCla = (commit: PushCommit) =>
	commit.added.includes(CLA_PATH) || commit.modified.includes(CLA_PATH);

const parseJobs = Effect.fnUntraced(function* (
	eventName: string,
	rawJson: string,
	deliveryId: Option.Option<string>,
): Effect.fn.Return<ReadonlyArray<Job>, Schema.SchemaError> {
	switch (eventName) {
		case 'pull_request': {
			const ev = yield* decodePullRequestWebhook(rawJson);
			if (!HashSet.has(PULL_REQUEST_ACTIONS, ev.action) || !isOpen(ev.pull_request)) {
				return [];
			}
			return [checkPullRequest(jobTarget(ev, deliveryId), ev.pull_request.number)];
		}
		case 'issue_comment': {
			const ev = yield* decodeIssueCommentWebhook(rawJson);
			const isAcceptance =
				ev.action === 'created' &&
				Option.isSome(ev.issue.pull_request) &&
				isOpen(ev.issue) &&
				!Option.exists(ev.comment.user, isBot) &&
				isAcceptanceComment(ev.comment.body);
			if (!isAcceptance) return [];
			const target = jobTarget(ev, deliveryId);
			return [checkPullRequest(target, ev.issue.number, Option.some(ev.comment.id))];
		}
		case 'check_run': {
			const ev = yield* decodeCheckRunWebhook(rawJson);
			if (ev.action !== 'rerequested' || ev.check_run.name !== CHECK_NAME) return [];
			const prNumber = decodePullRequestNumberFromString(ev.check_run.external_id);
			if (Option.isNone(prNumber)) return [];
			return [checkPullRequest(jobTarget(ev, deliveryId), prNumber.value)];
		}
		case 'check_suite': {
			const ev = yield* decodeCheckSuiteWebhook(rawJson);
			if (ev.action !== 'rerequested') return [];
			const prNumbers = Arr.dedupe(ev.check_suite.pull_requests.map((p) => p.number));
			const target = jobTarget(ev, deliveryId);
			return prNumbers.map((n) => checkPullRequest(target, n));
		}
		// A new or edited CLA.md changes which grants apply, so every open PR needs a re-check.
		case 'push': {
			const ev = yield* decodePushWebhook(rawJson);
			const isDefaultBranch = ev.ref === `refs/heads/${ev.repository.default_branch}`;
			if (!isDefaultBranch || !ev.commits.some(touchesCla)) return [];
			return [checkRepo(jobTarget(ev, deliveryId))];
		}
		default:
			return [];
	}
});

const rejectSignature = Effect.logWarning('Rejected webhook: invalid signature').pipe(
	Effect.as(json({ ok: false, error: 'Invalid signature' }, 401)),
);

const rejectBody = (message: string) =>
	Effect.logWarning('Rejected webhook body').pipe(
		Effect.annotateLogs({ error: message }),
		Effect.as(json({ ok: false, error: message }, 400)),
	);

const handleDelivery = Effect.fn('handleDelivery')(
	function* (eventName: string, deliveryId: Option.Option<string>) {
		const req = yield* HttpServerRequest.HttpServerRequest;
		// Reject a missing or malformed signature header before buffering the body.
		const tag = parseSignatureHeader(Headers.get(req.headers, 'x-hub-signature-256'));
		if (Option.isNone(tag)) return yield* rejectSignature;

		const webhookSecret = yield* WebhookSecret;
		const bodyBuffer = yield* req.arrayBuffer;
		const rawBody = new Uint8Array(bodyBuffer);
		const valid = yield* verifyWebhookSignature(webhookSecret, rawBody, tag.value);
		if (!valid) return yield* rejectSignature;
		if (eventName === 'ping') return json({ ok: true, action: 'pong' });

		const rawJson = yield* decodeUtf8Strict(rawBody);
		const jobs = yield* parseJobs(eventName, rawJson, deliveryId);
		if (jobs.length === 0) return json({ ok: true, action: 'ignored' });

		const queue = yield* JobQueue;
		yield* queue.send(jobs);
		yield* Effect.logInfo('Queued CLA jobs').pipe(
			Effect.annotateLogs({ jobs: jobs.map((job) => job._tag) }),
		);
		return json(
			{ ok: true, action: 'queued', deliveryId: Option.getOrUndefined(deliveryId) },
			202,
		);
	},
	Effect.catchTags({
		Utf8DecodeError: () => rejectBody('Invalid UTF-8 body'),
		SchemaError: (err) => rejectBody(err.message),
	}),
	(effect, eventName, deliveryId) =>
		effect.pipe(
			Effect.annotateLogs({
				event: eventName,
				deliveryId: Option.getOrUndefined(deliveryId),
			}),
		),
);

export const handleWebhookRequest = Effect.gen(function* () {
	const req = yield* HttpServerRequest.HttpServerRequest;
	if (!isWebhookPath(req)) return HttpServerResponse.text('Not Found', { status: 404 });
	if (req.method !== 'POST') {
		return HttpServerResponse.text('Method Not Allowed', {
			status: 405,
			headers: { Allow: 'POST' },
		});
	}

	const eventName = Option.getOrElse(Headers.get(req.headers, 'x-github-event'), () => '');
	const deliveryId = Headers.get(req.headers, 'x-github-delivery').pipe(
		Option.filter(Str.isNonEmpty),
	);
	return yield* handleDelivery(eventName, deliveryId);
});
