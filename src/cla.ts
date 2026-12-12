import {
	Array as Arr,
	Data,
	DateTime,
	Filter,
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
import type {
	Agreement,
	CclaRecord,
	CheckConclusion,
	ClaEvent,
	Commit,
	CommitAuthor,
	GitHubUser,
	IssueComment,
	PullRequest,
} from './model.ts';

const BOT_LOGIN = 'quick-cla[bot]';
export const CLA_PATH = 'CLA.md';
export const CHECK_NAME = 'CLA Accepted';
export const COMMENT_MARKER = '<!-- quick-cla:status -->';
export const ACCEPTANCE_PHRASE = 'I have read and accept the CLA.';
// Caps keep comments and check summaries under GitHub's 65,535-character limit, and keep a spoofed
// author list from notifying hundreds of accounts.
const MAX_UNLINKED_DISPLAY = 20;
const MAX_MENTIONS = 50;

export interface AuthorInfo {
	readonly userId: number;
	readonly login: string;
	readonly emails: HashSet.HashSet<string>;
	readonly latestUnverifiedThirdPartyAt: Option.Option<DateTime.Utc>;
}

interface AuthorSummary {
	readonly authors: HashMap.HashMap<number, AuthorInfo>;
	readonly unlinked: ReadonlyArray<{ readonly sha: string; readonly email: string }>;
	readonly authorsTruncated: boolean;
}

type Coverage = HashSet.HashSet<string>;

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
// A CHECK in the migration keeps entity slugs lowercase.
export const cclaScope = (slug: string) => `ccla:${slug}`;

export const isAcceptanceComment = (body: string) => body === ACCEPTANCE_PHRASE;

// A comment an app posts with a contributor's token doesn't show that contributor's assent.
export const isPersonalAcceptance = (comment: IssueComment) =>
	Option.isNone(comment.performed_via_github_app) && isAcceptanceComment(comment.body);

export const renderWrongAuthorReply = (login: string) =>
	`@${login}, your GitHub account is not listed as a commit author on this pull request. Only listed commit authors can accept the CLA for their own commits (if your commit email isn't linked to this account, add it in GitHub settings first).`;

const grantKey = (scope: string, uid: number, sha: string) => `${scope}\0${uid}\0${sha}`;

export const parseAllowlist = flow(
	Str.split(','),
	Arr.map(flow(Str.trim, Str.toLowerCase)),
	Arr.filter(Str.isNonEmpty),
	HashSet.fromIterable,
);

export const projectEvents = (events: ReadonlyArray<ClaEvent>): Coverage =>
	pipe(
		events,
		Arr.sortWith((e) => e.seq, Order.Number),
		Arr.reduce(HashSet.empty<string>(), (active, ev) =>
			(ev.action === 'granted' ? HashSet.add : HashSet.remove)(
				active,
				grantKey(ev.scope, ev.github_user_id, ev.cla_sha256),
			),
		),
	);

export const hasActiveGrant = (coverage: Coverage, scope: string, uid: number, sha: string) =>
	HashSet.has(coverage, grantKey(scope, uid, sha));

// Option.makeOrder sorts None first, so max returns the later of two optional times.
const latest = Order.max(Option.makeOrder<DateTime.Utc>(DateTime.Order));

const UNKNOWN_AUTHOR: CommitAuthor = { email: '', user: Option.none() };

interface AuthorRow {
	readonly commit: Commit;
	readonly email: string;
	readonly user: Option.Option<GitHubUser>;
	readonly isGitAuthor: boolean;
}

interface LinkedRow extends Omit<AuthorRow, 'user'> {
	readonly user: GitHubUser;
}

// A commit with no authors yields one unlinked row, which fails the check. GitHub lists the git
// author first, then the Co-authored-by trailers.
const authorRows = (commits: ReadonlyArray<Commit>): ReadonlyArray<AuthorRow> =>
	commits.flatMap((commit) =>
		(commit.authors.length > 0 ? commit.authors : [UNKNOWN_AUTHOR]).map((author, index) => ({
			commit,
			email: author.email,
			user: author.user,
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
		// Empty emails stay, so their author fails the CCLA domain check.
		emails: HashSet.fromIterable(rows.map((r) => r.email)),
		latestUnverifiedThirdPartyAt: Arr.reduce(rows, Option.none<DateTime.Utc>(), (acc, r) =>
			hasAuthorshipProof(r.commit, user.id, prAuthorId)
				? acc
				: latest(acc, Option.some(r.commit.committedAt)),
		),
	};
};

export const collectAuthors = (
	commits: ReadonlyArray<Commit>,
	prAuthorId: Option.Option<number>,
	allowlist: HashSet.HashSet<string>,
): AuthorSummary => {
	// Anyone can put an exempt account's email on a commit, so an exempt git author needs proof of
	// authorship. An exempt co-author is skipped, since the git author still answers for the commit.
	const isExempt = (r: LinkedRow) =>
		(isBot(r.user) || HashSet.has(allowlist, r.user.login.toLowerCase())) &&
		(!r.isGitAuthor || hasAuthorshipProof(r.commit, r.user.id, prAuthorId));
	const [linked, unlinked] = Arr.partition(authorRows(commits), (r) =>
		Option.match(r.user, {
			onSome: (user) => Result.succeed({ ...r, user }),
			onNone: () =>
				Result.fail({ sha: r.commit.sha.slice(0, 12), email: r.email || '<unknown>' }),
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
		unlinked,
		authorsTruncated: commits.some((c) => c.authorsTruncated),
	};
};

// CclaRecord already lowercases domains and repositories.
const emailInDomains = (email: string, domains: ReadonlyArray<string>) => {
	const at = email.lastIndexOf('@');
	return at > 0 && domains.includes(email.slice(at + 1).toLowerCase());
};

const coversRepo = (ccla: CclaRecord, repo: string) =>
	ccla.repositories.includes('*') || ccla.repositories.includes(repo.toLowerCase());

export const coveredByCcla = ({
	cclas,
	coverage,
	repo,
	claSha256,
}: {
	readonly cclas: ReadonlyArray<CclaRecord>;
	readonly coverage: Coverage;
	readonly repo: string;
	readonly claSha256: string;
}) => {
	const eligible = cclas.filter((c) => c.cla_sha256 === claSha256 && coversRepo(c, repo));
	return ({ userId, emails }: Pick<AuthorInfo, 'userId' | 'emails'>) =>
		HashSet.size(emails) > 0 &&
		eligible.some(
			(ccla) =>
				hasActiveGrant(coverage, cclaScope(ccla.entity_slug), userId, claSha256) &&
				HashSet.every(emails, (email) => emailInDomains(email, ccla.corporate_domains)),
		);
};

const latestConfirmationByUser = (comments: ReadonlyArray<IssueComment>) =>
	Arr.reduce(comments, HashMap.empty<number, DateTime.Utc>(), (acc, c) =>
		Option.isSome(c.user) && isPersonalAcceptance(c)
			? HashMap.modifyAt(acc, c.user.value.id, (prev) =>
					latest(prev, Option.some(c.created_at)),
				)
			: acc,
	);

const mentions = (authors: ReadonlyArray<AuthorInfo>) => {
	const shown = authors
		.slice(0, MAX_MENTIONS)
		.map((a) => `@${a.login}`)
		.join(', ');
	const hidden = authors.length - MAX_MENTIONS;
	return hidden > 0 ? `${shown} and ${hidden} more` : shown;
};
const section = (condition: boolean, lines: ReadonlyArray<string>) =>
	condition ? [...lines, ''] : [];
// Anyone can set a commit email; a backtick or newline would escape the code block.
const sanitizeEmail = (email: string) => email.replace(/[`\r\n]/g, ' ').slice(0, 120);

const renderUnlinkedLines = (
	unlinked: ReadonlyArray<{ readonly sha: string; readonly email: string }>,
) => {
	const visible = unlinked.slice(0, MAX_UNLINKED_DISPLAY);
	const remaining = unlinked.length - visible.length;
	return [
		'**Unlinked commit author email(s):** Not linked to a verified GitHub account:',
		'```text',
		...visible.map((u) => `${u.sha}  ${sanitizeEmail(u.email)}`),
		...(remaining > 0 ? [`... and ${remaining} more`] : []),
		'```',
		'',
		'Link the email in GitHub settings (or amend the commit), then click **Re-run** on the check.',
	];
};

const renderPrivacyNotice = (privacyContact: Option.Option<string>) => [
	'<details><summary>What we store when you accept</summary>',
	'',
	`To prove who accepted which agreement, we store your numeric GitHub user ID, this repository and pull request, the comment ID, acceptance text and timestamp, and the SHA-256 hash of the agreement in an append-only ledger in the EU. We keep this while the project uses your contribution and for 3 years after to defend the project's rights, and we do not store your email address, real name, or IP address.${Option.match(privacyContact, { onNone: () => '', onSome: (c) => ` Contact: ${c}.` })}`,
	'</details>',
];

const renderComment = ({
	passed,
	claUrl,
	truncated,
	authorsTruncated,
	missing,
	needsProof,
	unlinked,
	privacyContact,
}: {
	readonly passed: boolean;
	readonly claUrl: string;
	readonly truncated: boolean;
	readonly authorsTruncated: boolean;
	readonly missing: ReadonlyArray<AuthorInfo>;
	readonly needsProof: ReadonlyArray<AuthorInfo>;
	readonly unlinked: ReadonlyArray<{ readonly sha: string; readonly email: string }>;
	readonly privacyContact: Option.Option<string>;
}) =>
	passed
		? `${COMMENT_MARKER}\nCLA check passed for this pull request ([Contributor License Agreement](${claUrl})). Thank you!`
		: [
				COMMENT_MARKER,
				`Before this pull request can be merged, every commit author (including co-authors) must accept the [Contributor License Agreement](${claUrl}).`,
				'',
				...section(truncated, [
					'**Too many commits:** GitHub listed fewer commits than this pull request has, so not every commit author could be verified. Squash or split this pull request.',
				]),
				...section(authorsTruncated, [
					'**Too many commit authors:** One or more commits list more than 20 authors/co-authors, so not all authors could be verified. Split those commits so every author can be checked.',
				]),
				...section(missing.length > 0, [
					`**Pending acceptance:** ${mentions(missing)}`,
					'',
					'Comment on this pull request with:',
					'',
					'```text',
					ACCEPTANCE_PHRASE,
					'```',
				]),
				...section(needsProof.length > 0, [
					`**Authorship confirmation needed:** ${mentions(needsProof)} accepted the CLA, but their commits on this PR are not GitHub-verified and were opened by another user. Sign those commits or comment \`${ACCEPTANCE_PHRASE}\` from that account to confirm authorship.`,
				]),
				...section(unlinked.length > 0, renderUnlinkedLines(unlinked)),
				...renderPrivacyNotice(privacyContact),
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

export const evaluate = ({
	pr,
	commitCount,
	summary,
	comments,
	coverage,
	cclas,
	repo,
	repoId,
	agreement,
	privacyContact,
}: {
	readonly pr: Pick<PullRequest, 'commits'>;
	readonly commitCount: number;
	readonly summary: AuthorSummary;
	readonly comments: ReadonlyArray<IssueComment>;
	readonly coverage: Coverage;
	readonly cclas: ReadonlyArray<CclaRecord>;
	readonly repo: string;
	readonly repoId: number;
	readonly agreement: Pick<Agreement, 'ref' | 'sha256'>;
	readonly privacyContact: Option.Option<string>;
}): Evaluation => {
	// An unlisted commit could hide an author, so a PR with unlisted commits fails the check.
	const truncated = pr.commits > commitCount;
	const confirmations = latestConfirmationByUser(comments);
	const scope = repoScope(repoId);
	const claSha256 = agreement.sha256;
	const isCoveredByCcla = coveredByCcla({ cclas, coverage, repo, claSha256 });

	const isCovered = (info: AuthorInfo) =>
		hasActiveGrant(coverage, scope, info.userId, claSha256) || isCoveredByCcla(info);

	const [covered, missing] = pipe(
		HashMap.toValues(summary.authors),
		Arr.sortWith((a) => a.login.toLowerCase(), Order.String),
		Arr.partition(Filter.fromPredicate(isCovered)),
	);
	// A confirmation covers only commits dated at or before it.
	const needsProof = covered.filter((a) =>
		Option.exists(
			a.latestUnverifiedThirdPartyAt,
			(commitAt) =>
				!Option.exists(HashMap.get(confirmations, a.userId), (confirmedAt) =>
					DateTime.isGreaterThanOrEqualTo(confirmedAt, commitAt),
				),
		),
	);

	const pendingCount =
		missing.length +
		needsProof.length +
		summary.unlinked.length +
		(truncated ? 1 : 0) +
		(summary.authorsTruncated ? 1 : 0);
	const passed = pendingCount === 0;
	// Link the pinned commit, so the reader sees the version they accept.
	const claUrl = `https://github.com/${repo}/blob/${agreement.ref}/${CLA_PATH}`;
	const body = renderComment({
		passed,
		claUrl,
		truncated,
		authorsTruncated: summary.authorsTruncated,
		missing,
		needsProof,
		unlinked: summary.unlinked,
		privacyContact,
	});
	const statusComment = Arr.findFirst(
		comments,
		(c) => Option.exists(c.user, isOwnBot) && c.body.includes(COMMENT_MARKER),
	);

	return {
		conclusion: passed ? 'success' : 'action_required',
		output: {
			title: passed
				? 'All commit authors accepted the CLA'
				: `CLA action required (${pendingCount} pending)`,
			summary: body,
		},
		commentAction: decideCommentAction(statusComment, passed, body),
		statusUrl: Option.flatMap(statusComment, (c) => c.html_url),
	};
};
