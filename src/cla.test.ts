import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DateTime, Option } from 'effect';
import {
	COMMENT_MARKER,
	acceptancePhrase,
	authorshipPhrase,
	collectAuthors,
	evaluate,
	hasActiveGrant,
	isActionableComment,
	parseAcceptedSha,
	parseAllowlist,
	parseConfirmedHead,
	projectEvents,
	repoScope,
} from './cla.ts';
import type { ClaEvent, Commit, CommitUser, IssueComment } from './model.ts';

const REPO = 'example/repo';
const REPO_ID = 1001;
const CLA_SHA = '1'.repeat(64);
const CLA_REF = 'abc123def456';
const HEAD_SHA = 'a'.repeat(40);
const SHA256_HEAD = 'b'.repeat(64);
const CLA_ACCEPTANCE = `I have read and hereby sign the CLA (sha256 ${CLA_SHA}).`;
const HEAD_CONFIRMATION = `I confirm I authored the commits attributed to me in this pull request (head ${HEAD_SHA}).`;

const CREATED_AT = DateTime.makeUnsafe('2026-12-07T14:00:00Z');
const EDITED_AT = DateTime.makeUnsafe('2026-12-07T14:05:00Z');

interface AuthorSpec {
	readonly uid?: number;
	readonly login?: string;
}

const ALICE: AuthorSpec = { uid: 42, login: 'alice' };

const commitUser = ({ uid, login = '' }: AuthorSpec): Option.Option<CommitUser> =>
	uid === undefined ? Option.none() : Option.some({ id: uid, login });

const commit = (
	sha: string,
	{
		author = ALICE,
		coAuthors = [],
		verifiedAuthorId,
	}: {
		author?: AuthorSpec;
		coAuthors?: ReadonlyArray<AuthorSpec>;
		verifiedAuthorId?: number;
	} = {},
): Commit => ({
	sha,
	verifiedAuthorId: Option.fromUndefinedOr(verifiedAuthorId),
	authors: [author, ...coAuthors].map(commitUser),
	authorsTruncated: false,
});

const issueComment = (
	id: number,
	body: string,
	{ uid = 42, login = 'alice', type = 'User', edited = false, viaApp = false } = {},
): IssueComment => ({
	id,
	body,
	html_url: Option.some(`https://github.com/${REPO}/pull/7#issuecomment-${id}`),
	created_at: CREATED_AT,
	updated_at: edited ? EDITED_AT : CREATED_AT,
	user: Option.some({ id: uid, login, type }),
	performed_via_github_app: viaApp ? Option.some({ slug: 'some-app' }) : Option.none(),
});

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
	allowlist = '',
}: {
	prAuthorId?: number;
	expectedCommitCount?: number;
	commits: ReadonlyArray<Commit>;
	comments?: ReadonlyArray<IssueComment>;
	events?: ReadonlyArray<ClaEvent>;
	allowlist?: string;
}) =>
	evaluate({
		pr: { commits: expectedCommitCount, head: { sha: HEAD_SHA } },
		commitCount: commits.length,
		summary: collectAuthors(commits, Option.some(prAuthorId), parseAllowlist(allowlist)),
		comments,
		coverage: projectEvents(events),
		repo: REPO,
		repoId: REPO_ID,
		agreement: { ref: CLA_REF, sha256: CLA_SHA },
		privacyNoticeUrl: Option.none(),
	});

const bodyOf = (result: ReturnType<typeof runEval>) => result.output.summary;

describe('comment phrases', () => {
	it('parses only the exact full-hash acceptance and authorship confirmation phrases', () => {
		assert.equal(acceptancePhrase(CLA_SHA), CLA_ACCEPTANCE);
		assert.equal(authorshipPhrase(HEAD_SHA), HEAD_CONFIRMATION);
		assert.deepEqual(parseAcceptedSha(CLA_ACCEPTANCE), Option.some(CLA_SHA));
		assert.deepEqual(parseConfirmedHead(HEAD_CONFIRMATION), Option.some(HEAD_SHA));
		assert.deepEqual(
			parseConfirmedHead(authorshipPhrase(SHA256_HEAD)),
			Option.some(SHA256_HEAD),
		);
		assert.equal(isActionableComment(CLA_ACCEPTANCE), true);
		assert.equal(isActionableComment(HEAD_CONFIRMATION), true);
		for (const body of [
			`> ${CLA_ACCEPTANCE}`,
			`${CLA_ACCEPTANCE}\nJust kidding.`,
			CLA_ACCEPTANCE.slice(0, -1),
			acceptancePhrase(CLA_SHA.slice(0, 12)),
			acceptancePhrase('A'.repeat(64)),
			acceptancePhrase('g'.repeat(64)),
			`I did not write these. ${HEAD_CONFIRMATION}`,
			`${HEAD_CONFIRMATION} Not really.`,
			HEAD_CONFIRMATION.slice(0, -1),
			authorshipPhrase(HEAD_SHA.slice(0, 12)),
			authorshipPhrase('A'.repeat(40)),
		]) {
			assert.deepEqual(parseAcceptedSha(body), Option.none(), body);
			assert.deepEqual(parseConfirmedHead(body), Option.none(), body);
		}
	});
});

describe('parseAllowlist', () => {
	it('parses positive GitHub user IDs and drops invalid entries', () => {
		const allowlist = parseAllowlist(' 7 ,, 42 , owner , 0 , -5 , 1.5 ');
		assert.deepEqual(
			[...allowlist].sort((a, b) => a - b),
			[7, 42],
		);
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
		const otherScope = repoScope(REPO_ID + 1);
		const coverage = projectEvents([
			event(1, 'granted', scope, 42),
			event(2, 'granted', otherScope, 101),
		]);
		assert.equal(hasActiveGrant(coverage, scope, 42, CLA_SHA), true);
		assert.equal(hasActiveGrant(coverage, scope, 101, CLA_SHA), false);
		assert.equal(hasActiveGrant(coverage, otherScope, 101, CLA_SHA), true);
		assert.equal(hasActiveGrant(coverage, scope, 42, '2'.repeat(64)), false);
	});
});

describe('evaluate', () => {
	it('reuses a pending status comment, closes it on pass, and opens a new one on later failure', () => {
		const commits = [commit(HEAD_SHA)];
		const bot = { uid: 99999, login: 'quick-cla[bot]', type: 'Bot' };
		const pending = issueComment(9001, bodyOf(runEval({ commits })), bot);

		const unchanged = runEval({ commits, comments: [pending] });
		assert.equal(unchanged.commentAction._tag, 'None');
		assert.deepEqual(unchanged.statusUrl, pending.html_url);

		const passed = runEval({ commits, comments: [pending], events: [aliceGrant] });
		assert.equal(passed.commentAction._tag, 'Update');

		const closed = issueComment(9001, passed.commentAction.body, bot);
		assert.equal(runEval({ commits, comments: [closed] }).commentAction._tag, 'Create');
	});

	it('ignores status-comment markers posted by humans and other bots', () => {
		const result = runEval({
			commits: [commit(HEAD_SHA)],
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

	describe('authorship of third-party commits', () => {
		const prAuthorId = 99;
		const unsignedByAlice = commit(HEAD_SHA);
		const confirmation = (opts = {}) => issueComment(12, HEAD_CONFIRMATION, opts);

		it('asks an uncovered author to both sign and confirm authorship', () => {
			const result = runEval({
				prAuthorId,
				commits: [unsignedByAlice],
			});
			assert.equal(result.conclusion, 'action_required');
			assert.equal(
				result.output.title,
				'CLA action required (1 to sign, 1 to confirm authorship)',
			);
			assert.match(bodyOf(result), /\*\*Pending signature:\*\* @alice/);
			assert.match(bodyOf(result), /\*\*Authorship confirmation needed:\*\* @alice/);
			assert.ok(bodyOf(result).includes(HEAD_CONFIRMATION));
		});

		it('still needs confirmation when an author mixes verified and unverified commits', () => {
			const result = runEval({
				prAuthorId,
				expectedCommitCount: 2,
				commits: [commit('b'.repeat(40), { verifiedAuthorId: 42 }), unsignedByAlice],
				events: [aliceGrant],
			});
			assert.equal(result.conclusion, 'action_required');
		});

		it('ignores signing, wrong-user, ordinary, edited, app-posted and stale-head confirmations', () => {
			for (const [label, comment] of [
				['signing comment', issueComment(10, CLA_ACCEPTANCE)],
				[
					'PR author confirming for alice',
					confirmation({ uid: prAuthorId, login: 'mallory' }),
				],
				['ordinary comment', issueComment(11, "I didn't write this commit.")],
				['edited confirmation', confirmation({ edited: true })],
				['app-posted confirmation', confirmation({ viaApp: true })],
				['stale head confirmation', issueComment(14, authorshipPhrase('f'.repeat(40)))],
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
	});

	describe('allowlisted accounts', () => {
		const owner: AuthorSpec = { uid: 7, login: 'Owner' };
		const renovate: AuthorSpec = { uid: 2, login: 'renovate[bot]' };
		const dependabot: AuthorSpec = { uid: 43, login: 'dependabot[bot]' };

		it('need proof on unverified third-party commits', () => {
			const result = runEval({
				prAuthorId: 99,
				allowlist: '7',
				commits: [commit(HEAD_SHA, { author: owner })],
			});
			assert.equal(result.conclusion, 'action_required');
			assert.ok(bodyOf(result).includes('@Owner'));
		});

		it('skip allowlisted co-authors and still require coverage for unallowlisted bots', () => {
			const result = runEval({
				allowlist: '7, 2',
				commits: [
					commit(HEAD_SHA, {
						verifiedAuthorId: 42,
						coAuthors: [dependabot, renovate],
					}),
				],
				events: [aliceGrant],
			});
			assert.equal(result.conclusion, 'action_required');
			assert.match(bodyOf(result), /\*\*Pending signature:\*\* @dependabot\[bot\]\n/);
			assert.doesNotMatch(bodyOf(result), /renovate/);
		});
	});

	describe('fails closed', () => {
		it('when GitHub lists fewer commits than the PR has', () => {
			const result = runEval({
				expectedCommitCount: 260,
				commits: [commit(HEAD_SHA)],
				events: [aliceGrant],
			});
			assert.equal(result.conclusion, 'action_required');
			assert.match(bodyOf(result), /Incomplete commit list/);
		});

		it('when a commit author has no linked account', () => {
			const result = runEval({
				commits: [commit('555555555555', { author: {}, coAuthors: [{}] })],
			});
			assert.equal(result.conclusion, 'action_required');
			assert.equal(result.output.title, 'CLA action required (1 unlinked commit)');
			assert.ok(
				bodyOf(result).includes(
					`**Unlinked commit authors:** https://github.com/${REPO}/commit/555555555555\n`,
				),
			);
		});
	});

	describe('rendering limits', () => {
		it('lists at most 10 unlinked commits', () => {
			const commits = Array.from({ length: 11 }, (_, i) =>
				commit(`sha${String(i).padStart(9, '0')}`, { author: {} }),
			);
			const body = bodyOf(runEval({ expectedCommitCount: 11, commits }));
			assert.ok(body.includes(`https://github.com/${REPO}/commit/sha000000009, and 1 more`));
			assert.ok(!body.includes('sha000000010'));
		});

		it('mentions at most 10 pending authors', () => {
			const commits = Array.from({ length: 11 }, (_, i) =>
				commit(`sha${String(i).padStart(9, '0')}`, {
					author: { uid: 1000 + i, login: `user${String(i).padStart(2, '0')}` },
				}),
			);
			const body = bodyOf(runEval({ expectedCommitCount: 11, commits }));
			assert.ok(body.includes('@user09, and 1 more'));
			assert.ok(!body.includes('@user10'));
		});
	});
});
