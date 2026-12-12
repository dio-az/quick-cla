import { type DateTime, Effect, Option, Schema, SchemaGetter, SchemaTransformation } from 'effect';

export const NullishString = Schema.NullOr(Schema.String).pipe(
	Schema.decodeTo(Schema.String, {
		decode: SchemaGetter.transform((s) => s ?? ''),
		encode: SchemaGetter.passthrough(),
	}),
	Schema.withDecodingDefaultKey(Effect.succeed('')),
);

// Comment comparisons rely on this trim.
const CommentBody = NullishString.pipe(Schema.decode(SchemaTransformation.trim()));

// Never displayed, so lowercasing is safe. An empty domain would match `x@`.
const Identifier = Schema.Trim.pipe(
	Schema.decode(SchemaTransformation.toLowerCase()),
	Schema.check(Schema.isNonEmpty()),
);

const GitHubUser = Schema.Struct({
	id: Schema.Int,
	login: NullishString,
	type: NullishString,
});
export type GitHubUser = typeof GitHubUser.Type;

export const PullRequest = Schema.Struct({
	number: Schema.Int,
	state: Schema.String,
	commits: Schema.Int,
	user: Schema.OptionFromNullOr(GitHubUser),
	head: Schema.Struct({ sha: Schema.String }),
	base: Schema.Struct({ repo: Schema.Struct({ default_branch: Schema.String }) }),
	html_url: Schema.String,
});
export type PullRequest = typeof PullRequest.Type;

export const IssueComment = Schema.Struct({
	id: Schema.Int,
	body: CommentBody,
	html_url: Schema.OptionFromOptionalKey(Schema.String),
	created_at: Schema.DateTimeUtcFromString,
	user: Schema.OptionFromNullOr(GitHubUser),
	performed_via_github_app: Schema.OptionFromOptionalNullOr(Schema.Unknown),
});
export type IssueComment = typeof IssueComment.Type;

export interface CommitAuthor {
	readonly email: string;
	readonly user: Option.Option<GitHubUser>;
}

export interface Commit {
	readonly sha: string;
	readonly committedAt: DateTime.Utc;
	readonly verifiedAuthorId: Option.Option<number>;
	readonly authors: ReadonlyArray<CommitAuthor>;
	readonly authorsTruncated: boolean;
}

export type CheckConclusion = 'success' | 'action_required';

// One version of CLA.md, pinned to the default-branch commit that last changed it.
export interface Agreement {
	readonly ref: string;
	readonly sha256: string;
	readonly text: string;
	readonly changedAt: DateTime.Utc;
}

export const ClaEvent = Schema.Struct({
	seq: Schema.Int,
	action: Schema.Literals(['granted', 'revoked']),
	scope: Schema.String,
	cla_sha256: Schema.String,
	github_user_id: Schema.Int,
});
export type ClaEvent = typeof ClaEvent.Type;

export const CclaRecord = Schema.Struct({
	entity_slug: Schema.String,
	cla_sha256: Schema.String,
	repositories: Schema.fromJsonString(Schema.Array(Identifier)),
	corporate_domains: Schema.fromJsonString(Schema.Array(Identifier)),
});
export type CclaRecord = typeof CclaRecord.Type;

const JobTarget = Schema.Struct({
	repo: Schema.String,
	// Grants are scoped by ID, which survives renames; the name builds API paths and links.
	repoId: Schema.Int,
	installationId: Schema.Int,
	deliveryId: Schema.OptionFromNullOr(Schema.String),
});
export type JobTarget = typeof JobTarget.Type;

const CheckPullRequest = Schema.TaggedStruct('CheckPullRequest', {
	...JobTarget.fields,
	prNumber: Schema.Int,
	commentId: Schema.OptionFromNullOr(Schema.Int),
});
export type CheckPullRequest = typeof CheckPullRequest.Type;

// Queues a CheckPullRequest for every open PR in the repo.
const CheckRepo = Schema.TaggedStruct('CheckRepo', JobTarget.fields);
export type CheckRepo = typeof CheckRepo.Type;

// Copies only the target fields, since callers pass whole jobs as targets.
const pickTarget = ({ repo, repoId, installationId, deliveryId }: JobTarget): JobTarget => ({
	repo,
	repoId,
	installationId,
	deliveryId,
});

export const checkPullRequest = (
	target: JobTarget,
	prNumber: number,
	commentId: Option.Option<number> = Option.none(),
): CheckPullRequest => ({ _tag: 'CheckPullRequest', ...pickTarget(target), prNumber, commentId });

export const checkRepo = (target: JobTarget): CheckRepo => ({
	_tag: 'CheckRepo',
	...pickTarget(target),
});

export const Job = Schema.Union([CheckPullRequest, CheckRepo]);
export type Job = typeof Job.Type;
export type JobEncoded = typeof Job.Encoded;
