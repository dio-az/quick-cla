import {
	Array as Arr,
	Data,
	DateTime,
	HashMap,
	HashSet,
	Option,
	Order,
	Predicate,
	Record as Rec,
	Result,
	String as Str,
	flow,
	pipe,
} from 'effect';
import {
	type Agreement,
	type CheckConclusion,
	type ClaEvent,
	type Commit,
	type CommitUser,
	type GitHubUser,
	type IssueComment,
	type PullRequest,
	decodePositiveInt,
} from './model.ts';

const BOT_LOGIN = 'quick-cla[bot]';
export const CLA_PATH = 'CLA.md';
export const CHECK_NAME = 'CLA Signed';
export const COMMENT_MARKER = '<!-- quick-cla:status -->';
const ACCEPTANCE_RE = /^I have read and hereby sign the CLA \(sha256 ([0-9a-f]{64})\)\.$/;
const AUTHORSHIP_RE =
	/^I confirm I authored the commits attributed to me in this pull request \(head ([0-9a-f]{40}|[0-9a-f]{64})\)\.$/;
// Cap keeps comments and check summaries under GitHub's 65,535-character limit, and keeps a spoofed
// author list from notifying hundreds of accounts.
const MAX_DISPLAY = 10;

export const acceptancePhrase = (sha256: string) =>
	`I have read and hereby sign the CLA (sha256 ${sha256}).`;
export const authorshipPhrase = (headSha: string) =>
	`I confirm I authored the commits attributed to me in this pull request (head ${headSha}).`;

export interface AuthorInfo {
	readonly userId: number;
	readonly login: string;
	readonly needsAuthorshipProof: boolean;
}

interface AuthorSummary {
	readonly authors: HashMap.HashMap<number, AuthorInfo>;
	readonly unlinked: ReadonlyArray<string>;
	readonly authorsTruncated: boolean;
}

type GrantKey = readonly [scope: string, userId: number, claSha256: string];
type Coverage = HashSet.HashSet<GrantKey>;

export type CommentAction = Data.TaggedEnum<{
	None: {};
	Create: { readonly body: string };
	Update: { readonly commentId: number; readonly body: string };
}>;
export const CommentAction = Data.taggedEnum<CommentAction>();

// GitHub returns `[bot]` and `quick-cla[bot]` in lowercase.
export const isBot = (user: Pick<GitHubUser, 'type' | 'login'>) =>
	user.type === 'Bot' || user.login.endsWith('[bot]');
export const isOwnBot = (user: Pick<GitHubUser, 'login'>) => user.login === BOT_LOGIN;
export const isOpen = (item: { readonly state: string }) => item.state === 'open';

export const repoScope = (repoId: number) => `repo:${repoId}`;

export const parseAcceptedSha = flow(Str.match(ACCEPTANCE_RE), Option.flatMap(Arr.get(1)));
export const parseConfirmedHead = flow(Str.match(AUTHORSHIP_RE), Option.flatMap(Arr.get(1)));
export const isActionableComment = (body: string) =>
	Option.isSome(parseAcceptedSha(body)) || Option.isSome(parseConfirmedHead(body));

// A comment edited after creation or posted by an app with a contributor's token cannot prove assent.
const isUneditedPersonalComment = (comment: IssueComment) =>
	Option.isNone(comment.performed_via_github_app) &&
	DateTime.Equivalence(comment.created_at, comment.updated_at);
const personalMatch = (parse: (body: string) => Option.Option<string>) => (comment: IssueComment) =>
	isUneditedPersonalComment(comment) ? parse(comment.body) : Option.none();
export const personalAcceptedSha = personalMatch(parseAcceptedSha);
export const personalConfirmedHead = personalMatch(parseConfirmedHead);

const privacyInline = (url: Option.Option<string>) =>
	Option.match(url, {
		onNone: () => '',
		onSome: (href) => ` See the [privacy notice](${href}).`,
	});

const privacyParagraph = (url: Option.Option<string>, suffix = '.') =>
	Option.match(url, {
		onNone: () => [],
		onSome: (href) => ['', `See the [privacy notice](${href})${suffix}`],
	});

export const renderWrongAuthorReply = (login: string, privacyNoticeUrl: Option.Option<string>) =>
	`@${login}, Quick CLA did not record your signature. This account does not appear as a commit author who must sign on this pull request. If your commit email is not linked to this account, add and verify it in GitHub Settings → Emails. Then sign again in a new comment.${privacyInline(privacyNoticeUrl)}`;

export const renderStaleVersionReply = (
	login: string,
	claUrl: string,
	sha256: string,
	privacyNoticeUrl: Option.Option<string>,
) =>
	[
		`@${login}, Quick CLA did not record your signature. Read the [Contributor License Agreement](${claUrl}). Then post a new comment with the line below:`,
		'',
		'```text',
		acceptancePhrase(sha256),
		'```',
		...privacyParagraph(privacyNoticeUrl),
	].join('\n');

const grantKey = (scope: string, uid: number, sha: string): GrantKey => [scope, uid, sha];

export const parseAllowlist = flow(
	Str.split(','),
	Arr.map((s) => decodePositiveInt(s)),
	Arr.getSomes,
	HashSet.fromIterable,
);

export const projectEvents = (events: ReadonlyArray<ClaEvent>): Coverage =>
	pipe(
		events,
		Arr.sortWith((e) => e.seq, Order.Number),
		Arr.reduce(HashSet.empty<GrantKey>(), (active, ev) =>
			(ev.action === 'granted' ? HashSet.add : HashSet.remove)(
				active,
				grantKey(ev.scope, ev.github_user_id, ev.cla_sha256),
			),
		),
	);

export const hasActiveGrant = (coverage: Coverage, scope: string, uid: number, sha: string) =>
	HashSet.has(coverage, grantKey(scope, uid, sha));

interface AuthorRow {
	readonly commit: Commit;
	readonly user: Option.Option<CommitUser>;
	readonly isGitAuthor: boolean;
}

interface LinkedRow extends Omit<AuthorRow, 'user'> {
	readonly user: CommitUser;
}

// A commit with no authors yields one unlinked row, which fails the check. GitHub lists the git
// author first, then the Co-authored-by trailers.
const authorRows = (commits: ReadonlyArray<Commit>): ReadonlyArray<AuthorRow> =>
	commits.flatMap((commit) =>
		(commit.authors.length > 0 ? commit.authors : [Option.none()]).map((user, index) => ({
			commit,
			user,
			isGitAuthor: index === 0,
		})),
	);

const hasAuthorshipProof = (commit: Commit, userId: number, prAuthorId: Option.Option<number>) =>
	Option.contains(prAuthorId, userId) || Option.contains(commit.verifiedAuthorId, userId);

const toAuthorInfo = (
	rows: Arr.NonEmptyReadonlyArray<LinkedRow>,
	prAuthorId: Option.Option<number>,
): AuthorInfo => {
	const { user } = rows[0];
	return {
		userId: user.id,
		login: user.login,
		needsAuthorshipProof: rows.some((r) => !hasAuthorshipProof(r.commit, user.id, prAuthorId)),
	};
};

export const collectAuthors = (
	commits: ReadonlyArray<Commit>,
	prAuthorId: Option.Option<number>,
	allowlist: HashSet.HashSet<number>,
): AuthorSummary => {
	// Anyone can put an allowlisted account's email on a commit, so an allowlisted git author needs
	// proof of authorship. Quick CLA skips an allowlisted co-author because the git author still
	// answers for the commit.
	const isExempt = (r: LinkedRow) =>
		HashSet.has(allowlist, r.user.id) &&
		(!r.isGitAuthor || hasAuthorshipProof(r.commit, r.user.id, prAuthorId));
	const [linked, unlinked] = Arr.partition(authorRows(commits), (r) =>
		Option.match(r.user, {
			onSome: (user) => Result.succeed({ ...r, user }),
			onNone: () => Result.fail(r.commit.sha),
		}),
	);
	const authors = pipe(
		linked,
		Arr.filter(Predicate.not(isExempt)),
		Arr.groupBy(({ user }) => String(user.id)),
		Rec.values,
		Arr.map((group) => [group[0].user.id, toAuthorInfo(group, prAuthorId)] as const),
		HashMap.fromIterable,
	);
	return {
		authors,
		unlinked: Arr.dedupe(unlinked),
		authorsTruncated: commits.some((c) => c.authorsTruncated),
	};
};

const confirmedUsersForHead = (comments: ReadonlyArray<IssueComment>, headSha: string) =>
	pipe(
		comments,
		Arr.map((c) =>
			Option.isSome(c.user) && Option.contains(personalConfirmedHead(c), headSha)
				? Option.some(c.user.value.id)
				: Option.none(),
		),
		Arr.getSomes,
		HashSet.fromIterable,
	);

const listFormat = new Intl.ListFormat('en');

const joinCapped = <A>(items: ReadonlyArray<A>, format: (item: A) => string) => {
	const shown = items.slice(0, MAX_DISPLAY).map(format);
	const hidden = items.length - MAX_DISPLAY;
	return listFormat.format(hidden > 0 ? [...shown, `${hidden} more`] : shown);
};
const mentions = (authors: ReadonlyArray<AuthorInfo>) => joinCapped(authors, (a) => `@${a.login}`);
const commitLinks = (repo: string, shas: ReadonlyArray<string>) =>
	joinCapped(shas, (sha) => `https://github.com/${repo}/commit/${sha}`);
const section = (condition: boolean, lines: ReadonlyArray<string>) =>
	condition ? [...lines, ''] : [];

const renderPrivacyFooter = (privacyNoticeUrl: Option.Option<string>) => [
	'<details><summary>What we store when you sign</summary>',
	'',
	'When Quick CLA records your signature, it saves a copy of the CLA and writes these details to an append-only ledger:',
	'',
	'- Your GitHub user ID',
	'- This repository and pull request',
	'- The ID, text, and time of your comment',
	'- The SHA-256 hash of the CLA version that you signed, and whether the grant is active or revoked',
	'</details>',
	...privacyParagraph(privacyNoticeUrl, ' for data handling and your right to object.'),
];

const renderComment = ({
	passed,
	repo,
	claUrl,
	claSha256,
	headSha,
	truncated,
	authorsTruncated,
	missing,
	needsProof,
	unlinked,
	privacyNoticeUrl,
}: {
	readonly passed: boolean;
	readonly repo: string;
	readonly claUrl: string;
	readonly claSha256: string;
	readonly headSha: string;
	readonly truncated: boolean;
	readonly authorsTruncated: boolean;
	readonly missing: ReadonlyArray<AuthorInfo>;
	readonly needsProof: ReadonlyArray<AuthorInfo>;
	readonly unlinked: ReadonlyArray<string>;
	readonly privacyNoticeUrl: Option.Option<string>;
}) =>
	passed
		? `${COMMENT_MARKER}\nCLA check passed ([Contributor License Agreement](${claUrl}), sha256 \`${claSha256}\`). Thank you!${privacyInline(privacyNoticeUrl)}`
		: [
				COMMENT_MARKER,
				`To pass this check, every required commit author and co-author must sign the [Contributor License Agreement](${claUrl}).`,
				'',
				...section(truncated, [
					'**Incomplete commit list:** GitHub returned fewer commits than this pull request reports. Squash or split this pull request.',
				]),
				...section(authorsTruncated, [
					'**Too many commit authors:** One or more commits list more than 20 authors and co-authors. Split those commits and keep all authors and co-authors.',
				]),
				...section(missing.length > 0, [
					`**Pending signature:** ${mentions(missing)}`,
					'',
					'Contributing on behalf of a company? Confirm you have permission to sign before commenting.',
					'',
					'Quick CLA reuses your signature in this repository while this CLA version is current. To sign, comment with the line below:',
					'',
					'```text',
					acceptancePhrase(claSha256),
					'```',
				]),
				...section(needsProof.length > 0, [
					`**Authorship confirmation needed:** ${mentions(needsProof)}`,
					'',
					'This pull request includes unverified commits under your account. If you authored those commits, comment with the line below:',
					'',
					'```text',
					authorshipPhrase(headSha),
					'```',
					'',
					'You can also push GitHub-verified commits instead. If you did not author those commits, tell a maintainer and do not confirm.',
				]),
				...section(unlinked.length > 0, [
					`**Unlinked commit authors:** ${commitLinks(repo, unlinked)}`,
					'',
					'GitHub did not link an author or co-author on these commits to a GitHub account. Add and verify the commit email in GitHub Settings → Emails, or amend the commits to a linked address. Then click **Re-run** on `CLA Signed`.',
				]),
				...renderPrivacyFooter(privacyNoticeUrl),
			].join('\n');

const decideCommentAction = (
	statusComment: Option.Option<IssueComment>,
	passed: boolean,
	body: string,
): CommentAction =>
	Option.match(statusComment, {
		onNone: () => (passed ? CommentAction.None() : CommentAction.Create({ body })),
		onSome: (c) =>
			c.body === body
				? CommentAction.None()
				: CommentAction.Update({ commentId: c.id, body }),
	});

export interface Evaluation {
	readonly conclusion: CheckConclusion;
	readonly output: { readonly title: string; readonly summary: string };
	readonly commentAction: CommentAction;
	readonly statusUrl: Option.Option<string>;
}

export const claBlobUrl = (repo: string, ref: string) =>
	`https://github.com/${repo}/blob/${ref}/${CLA_PATH}`;

const renderFailureTitle = ({
	missing,
	needsProof,
	unlinked,
	incomplete,
}: {
	readonly missing: number;
	readonly needsProof: number;
	readonly unlinked: number;
	readonly incomplete: boolean;
}) => {
	const when = (condition: boolean, label: string) =>
		condition ? Option.some(label) : Option.none();
	const parts = Arr.getSomes([
		when(missing > 0, `${missing} to sign`),
		when(needsProof > 0, `${needsProof} to confirm authorship`),
		when(unlinked > 0, `${unlinked} unlinked ${unlinked === 1 ? 'commit' : 'commits'}`),
		when(incomplete, 'incomplete commit data'),
	]);
	return `CLA action required (${parts.join(', ')})`;
};

export const evaluate = ({
	pr,
	commitCount,
	summary,
	comments,
	coverage,
	repo,
	repoId,
	agreement,
	privacyNoticeUrl,
}: {
	readonly pr: Pick<PullRequest, 'commits' | 'head'>;
	readonly commitCount: number;
	readonly summary: AuthorSummary;
	readonly comments: ReadonlyArray<IssueComment>;
	readonly coverage: Coverage;
	readonly repo: string;
	readonly repoId: number;
	readonly agreement: Pick<Agreement, 'ref' | 'sha256'>;
	readonly privacyNoticeUrl: Option.Option<string>;
}): Evaluation => {
	// An unlisted commit can hide an author, so a PR with unlisted commits fails the check.
	const truncated = pr.commits > commitCount;
	const scope = repoScope(repoId);
	const claSha256 = agreement.sha256;
	const confirmed = confirmedUsersForHead(comments, pr.head.sha);

	const isCovered = (info: AuthorInfo) => hasActiveGrant(coverage, scope, info.userId, claSha256);

	const sorted = pipe(
		HashMap.toValues(summary.authors),
		Arr.sortWith((a) => a.login.toLowerCase(), Order.String),
	);
	const missing = sorted.filter(Predicate.not(isCovered));
	// Every author with unverified third-party commits needs an explicit confirmation for this head,
	// even when they also still need to sign the CLA.
	const needsProof = sorted.filter(
		(a) => a.needsAuthorshipProof && !HashSet.has(confirmed, a.userId),
	);

	const passed =
		missing.length === 0 &&
		needsProof.length === 0 &&
		summary.unlinked.length === 0 &&
		!truncated &&
		!summary.authorsTruncated;
	// Link the pinned commit, so the reader sees the version they sign.
	const claUrl = claBlobUrl(repo, agreement.ref);
	const body = renderComment({
		passed,
		repo,
		claUrl,
		claSha256,
		headSha: pr.head.sha,
		truncated,
		authorsTruncated: summary.authorsTruncated,
		missing,
		needsProof,
		unlinked: summary.unlinked,
		privacyNoticeUrl,
	});
	const statusComment = Arr.findFirst(
		comments,
		(c) => Option.exists(c.user, isOwnBot) && c.body.includes(COMMENT_MARKER),
	);

	return {
		conclusion: passed ? 'success' : 'action_required',
		output: {
			title: passed
				? 'CLA check passed'
				: renderFailureTitle({
						missing: missing.length,
						needsProof: needsProof.length,
						unlinked: summary.unlinked.length,
						incomplete: truncated || summary.authorsTruncated,
					}),
			summary: body,
		},
		commentAction: decideCommentAction(statusComment, passed, body),
		statusUrl: Option.flatMap(statusComment, (c) => c.html_url),
	};
};
