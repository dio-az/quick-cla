import {
	Array as Arr,
	Cause,
	Config,
	Context,
	Effect,
	HashMap,
	Layer,
	Match,
	Option,
	Schema,
	String as Str,
	flow,
} from 'effect';
import { Digest } from 'effect/crypto';
import { HttpClientError } from 'effect/http';
import {
	type AuthorInfo,
	CHECK_NAME,
	CLA_PATH,
	CommentAction,
	type Evaluation,
	claBlobUrl,
	collectAuthors,
	evaluate,
	isOpen,
	isOwnBot,
	parseAllowlist,
	personalAcceptedSha,
	personalConfirmedHead,
	renderStaleVersionReply,
	renderWrongAuthorReply,
} from './cla.ts';
import { GitHub, type RepoClient, decodeUtf8Strict } from './github.ts';
import {
	type Agreement,
	type CheckPullRequest,
	type CheckRepo,
	type IssueComment,
	Job,
	type JobEncoded,
	type JobTarget,
	type PullRequest,
	checkPullRequest,
	checkRepo,
} from './model.ts';
import { ClaStore } from './store.ts';

const SkipReason = Schema.Literals([
	'pr_closed',
	'no_cla',
	'invalid_cla_utf8',
	'comment_deleted',
	'not_an_author',
	'not_an_acceptance',
	'cla_changed',
]);
type SkipReason = typeof SkipReason.Type;

const decodeJob = Schema.decodeUnknownEffect(Job);
const encodeJob = Schema.encodeSync(Job);

class SkipJob extends Schema.TaggedError<SkipJob>()('SkipJob', {
	reason: SkipReason,
}) {}

class HeadChangedError extends Schema.TaggedError<HeadChangedError>()('HeadChangedError', {}) {}

class QueueSendError extends Schema.TaggedError<QueueSendError>()('QueueSendError', {
	cause: Schema.Defect(),
}) {}

export class JobQueue extends Context.Service<JobQueue>()('@dio-az/quick-cla/queue/JobQueue', {
	make: (queue: Queue<JobEncoded>) => {
		const send = Effect.fn('JobQueue.send')(function* (jobs: ReadonlyArray<Job>) {
			// Encode outside tryPromise so an encoding bug surfaces as a defect.
			const messages = jobs.map((job) => ({ body: encodeJob(job) }));
			// sendBatch takes at most 100 messages.
			yield* Effect.forEach(
				Arr.chunksOf(messages, 100),
				(chunk) =>
					Effect.tryPromise({
						try: () => queue.sendBatch(chunk),
						catch: (cause) => new QueueSendError({ cause }),
					}),
				{ discard: true },
			);
		});
		return Effect.succeed({ send } as const);
	},
}) {
	static readonly layer = (queue: Queue<JobEncoded>) => Layer.effect(this, this.make(queue));
}

const CheckConfig = Config.all({
	allowlist: Config.String('ALLOWLIST').pipe(Config.withDefault(''), Config.map(parseAllowlist)),
	privacyNoticeUrl: Config.option(Config.String('PRIVACY_NOTICE_URL')).pipe(
		Config.map(flow(Option.map(Str.trim), Option.filter(Str.isNonEmpty))),
	),
});

const skip = (reason: SkipReason) => new SkipJob({ reason });
const orSkip = (reason: SkipReason) => Effect.fromOption(() => skip(reason));

// evaluate() ignores comment order, so the fresh copy can go last.
const mergeComment = (existing: ReadonlyArray<IssueComment>, fresh: Option.Option<IssueComment>) =>
	Option.match(fresh, {
		onNone: () => existing,
		onSome: (comment) => [...existing.filter((c) => c.id !== comment.id), comment],
	});

const repoClient = (target: JobTarget) => GitHub.use((github) => github.forInstallation(target));

// Read CLA.md at the default branch's latest commit that touched it. The PR head is untrusted,
// and one pinned commit keeps the hash, the stored text and the link on the same version.
const readAgreement = Effect.fnUntraced(function* (gh: RepoClient, defaultBranch: string) {
	const digest = yield* Digest.Digest;
	const ref = yield* gh
		.getLatestCommit(CLA_PATH, defaultBranch)
		.pipe(Effect.flatMap(orSkip('no_cla')));
	const bytes = yield* gh.getRawFile(CLA_PATH, ref).pipe(Effect.flatMap(orSkip('no_cla')));
	const text = yield* decodeUtf8Strict(bytes).pipe(
		Effect.mapError(() => skip('invalid_cla_utf8')),
	);
	const sha256 = yield* digest.digestHex(Digest.sha256, bytes);
	return { ref, sha256, text } satisfies Agreement;
});

const processRepoJob = Effect.fn('processRepoJob')(function* (job: CheckRepo) {
	const gh = yield* repoClient(job);
	const queue = yield* JobQueue;
	const prNumbers = yield* gh.listOpenPullRequestNumbers();
	yield* queue.send(prNumbers.map((prNumber) => checkPullRequest(job, prNumber)));
	yield* Effect.logInfo('Queued checks of open PRs').pipe(Effect.annotateLogs({ prNumbers }));
});

const postReplyOnce = (
	gh: RepoClient,
	prNumber: number,
	existingComments: ReadonlyArray<IssueComment>,
	reply: string,
	warning: string,
) =>
	existingComments.some((c) => Option.exists(c.user, isOwnBot) && c.body === reply)
		? Effect.void
		: gh
				.createComment(prNumber, reply)
				.pipe(Effect.catch((err) => Effect.logWarning(warning, err)));

const handleActionComment = Effect.fnUntraced(function* ({
	gh,
	job,
	agreement,
	authors,
	existingComments,
	freshComment,
	privacyNoticeUrl,
}: {
	readonly gh: RepoClient;
	readonly job: CheckPullRequest;
	readonly agreement: Agreement;
	readonly authors: HashMap.HashMap<number, AuthorInfo>;
	readonly existingComments: ReadonlyArray<IssueComment>;
	readonly freshComment: Option.Option<IssueComment>;
	readonly privacyNoticeUrl: Option.Option<string>;
}) {
	if (Option.isNone(freshComment) || Option.isNone(job.comment)) return Option.none();
	const comment = freshComment.value;
	if (Option.isNone(comment.user)) return yield* skip('not_an_acceptance');
	// Reject a comment whose text changed between the creation webhook and this fetch.
	if (comment.body !== job.comment.value.body) {
		return yield* skip('not_an_acceptance');
	}
	const user = comment.user.value;

	// An authorship confirmation re-evaluates the PR for listed authors without recording a grant.
	if (Option.isSome(personalConfirmedHead(comment))) {
		if (!HashMap.has(authors, user.id)) return yield* skip('not_an_author');
		return Option.none();
	}

	const acceptedSha = personalAcceptedSha(comment);
	if (Option.isNone(acceptedSha)) return yield* skip('not_an_acceptance');

	if (!HashMap.has(authors, user.id)) {
		yield* postReplyOnce(
			gh,
			job.prNumber,
			existingComments,
			renderWrongAuthorReply(user.login, privacyNoticeUrl),
			'Failed to post wrong-author reply',
		);
		return yield* skip('not_an_author');
	}
	if (acceptedSha.value !== agreement.sha256) {
		yield* postReplyOnce(
			gh,
			job.prNumber,
			existingComments,
			renderStaleVersionReply(
				user.login,
				claBlobUrl(job.repo, agreement.ref),
				agreement.sha256,
				privacyNoticeUrl,
			),
			'Failed to post stale-version reply',
		);
		return yield* skip('cla_changed');
	}

	const store = yield* ClaStore;
	const recorded = yield* store.recordAcceptance({
		repoId: job.repoId,
		claSha256: agreement.sha256,
		claText: agreement.text,
		userId: user.id,
		prNumber: job.prNumber,
		commentId: comment.id,
		commentBody: comment.body,
		signedAt: comment.created_at,
	});
	if (!recorded) return Option.none();
	// The grant covers every PR in the repo, so re-check them all. Only the comment that recorded the
	// grant queues this, so repeated acceptance comments cannot flood the queue.
	const queue = yield* JobQueue;
	yield* queue.send([checkRepo(job)]);
	return Option.some(comment.id);
});

const syncStatusComment = (gh: RepoClient, prNumber: number, result: Evaluation) =>
	CommentAction.$match(result.commentAction, {
		Create: ({ body }) => gh.createComment(prNumber, body),
		Update: ({ commentId, body }) => gh.updateComment(commentId, body),
		None: () => Effect.succeedNone,
	}).pipe(Effect.map(Option.orElse(() => result.statusUrl)));

const publishEvaluation = Effect.fn('publishEvaluation')(function* (
	gh: RepoClient,
	pr: PullRequest,
	result: Evaluation,
	recordedCommentId: Option.Option<number>,
) {
	// If the comment fails to post, still publish the required check run.
	const statusUrl = yield* syncStatusComment(gh, pr.number, result).pipe(
		Effect.catch((err) =>
			Effect.logWarning('Failed to sync the status comment', err).pipe(
				Effect.as(result.statusUrl),
			),
		),
	);
	yield* gh.createCheckRun({
		name: CHECK_NAME,
		head_sha: pr.head.sha,
		status: 'completed',
		conclusion: result.conclusion,
		details_url: Option.getOrElse(statusUrl, () => pr.html_url),
		external_id: String(pr.number),
		output: result.output,
	});
	if (Option.isSome(recordedCommentId)) {
		yield* gh
			.addHoorayReaction(recordedCommentId.value)
			.pipe(Effect.catch((err) => Effect.logWarning('Failed to react to CLA comment', err)));
	}
});

const processPullRequestJob = Effect.fn('processPullRequestJob')(function* (job: CheckPullRequest) {
	const config = yield* CheckConfig;
	const store = yield* ClaStore;
	const gh = yield* repoClient(job);

	const pr = yield* gh
		.getPullRequest(job.prNumber)
		.pipe(Effect.filterOrFail(isOpen, () => skip('pr_closed')));
	const agreement = yield* readAgreement(gh, pr.base.repo.default_branch);

	const [commitPages, existingComments, freshComment] = yield* Effect.all(
		[
			gh.listCommitPages(job.prNumber),
			gh.listComments(job.prNumber),
			job.comment.pipe(
				Option.map(({ id }) =>
					gh.getComment(id).pipe(Effect.flatMap(orSkip('comment_deleted'))),
				),
				Effect.transposeOption,
			),
		],
		{ concurrency: 'unbounded' },
	);

	const commits = commitPages.flatMap((page) => page.commits);
	// Retry when the PR head moved between REST and GraphQL reads (or across GraphQL pages) so the
	// check is never dropped on transient replica lag and signing comments are kept.
	if (commitPages.some((page) => page.headRefOid !== pr.head.sha)) {
		return yield* new HeadChangedError();
	}

	const summary = collectAuthors(
		commits,
		Option.map(pr.user, (u) => u.id),
		config.allowlist,
	);
	const recordedCommentId = yield* handleActionComment({
		gh,
		job,
		agreement,
		authors: summary.authors,
		existingComments,
		freshComment,
		privacyNoticeUrl: config.privacyNoticeUrl,
	});
	const coverage = yield* store.loadCoverage({
		repoId: job.repoId,
		claSha256: agreement.sha256,
		userIds: [...HashMap.keys(summary.authors)],
	});
	const result = evaluate({
		pr,
		commitCount: commits.length,
		summary,
		comments: mergeComment(existingComments, freshComment),
		coverage,
		repo: job.repo,
		repoId: job.repoId,
		agreement,
		privacyNoticeUrl: config.privacyNoticeUrl,
	});

	yield* publishEvaluation(gh, pr, result, recordedCommentId);
	yield* Effect.logInfo('Evaluated PR').pipe(
		Effect.annotateLogs({
			conclusion: result.conclusion,
			claSha256: agreement.sha256,
			recorded: Option.isSome(recordedCommentId),
		}),
	);
});

const processJob = Match.typeTags<Job>()({
	CheckRepo: processRepoJob,
	CheckPullRequest: processPullRequestJob,
});

const isPermanentError = (err: unknown) => {
	if (!HttpClientError.isHttpClientError(err) || err.reason._tag !== 'StatusCodeError') {
		return false;
	}
	const status = err.reason.response.status;
	// Retry 401 (key rotation or clock skew), 403/429 (rate limits), and 408 (timeout).
	return (
		status >= 400 &&
		status < 500 &&
		status !== 401 &&
		status !== 403 &&
		status !== 408 &&
		status !== 429
	);
};

// Parallel GitHub reads can fail together, so the consumer drops a job only when every failure is permanent.
const isPermanentFailure = (cause: Cause.Cause<unknown>) =>
	cause.reasons.length > 0 &&
	cause.reasons.every((reason) => Cause.isFailReason(reason) && isPermanentError(reason.error));

const retryDelaySeconds = (attempts: number) => 30 * 2 ** Math.min(attempts - 1, 5);
const ack = (msg: Message<unknown>) => Effect.sync(() => msg.ack());
const retryLater = (msg: Message<unknown>) =>
	Effect.sync(() => msg.retry({ delaySeconds: retryDelaySeconds(msg.attempts) }));

const handleMessage = Effect.fn('handleMessage')(
	function* (msg: Message<unknown>) {
		const job = yield* decodeJob(msg.body);
		yield* processJob(job).pipe(
			Effect.catchTag('SkipJob', ({ reason }) =>
				Effect.logInfo('Skipped CLA job').pipe(Effect.annotateLogs({ reason })),
			),
			Effect.matchCauseEffect({
				onSuccess: () => ack(msg),
				onFailure: (cause) =>
					isPermanentFailure(cause)
						? Effect.logError('Dropped CLA job after a permanent failure', cause).pipe(
								Effect.andThen(ack(msg)),
							)
						: Effect.logError('Scheduled CLA job retry', cause).pipe(
								Effect.andThen(retryLater(msg)),
							),
			}),
			Effect.annotateLogs({
				job: job._tag,
				repo: job.repo,
				prNumber: job._tag === 'CheckPullRequest' ? job.prNumber : undefined,
				deliveryId: Option.getOrUndefined(job.deliveryId),
			}),
		);
	},
	(effect, msg) =>
		effect.pipe(
			Effect.catchTag('SchemaError', () =>
				Effect.logError('Dropped invalid CLA job').pipe(Effect.andThen(ack(msg))),
			),
			Effect.annotateLogs({ msgId: msg.id, attempt: msg.attempts }),
		),
);

// max_concurrency: 1 plus this serial loop means each PR sees one job at a time.
export const consumeBatch = Effect.fn('consumeBatch')((batch: MessageBatch<unknown>) =>
	Effect.forEach(batch.messages, handleMessage, { discard: true }),
);
