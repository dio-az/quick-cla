import {
	Array as Arr,
	Clock,
	Config,
	Context,
	Effect,
	Layer,
	Option,
	Redacted,
	Result,
	Schema,
	Stream,
	String as Str,
	flow,
} from 'effect';
import { Digest, KeyFormat, Mac, SecureRandom, Signature } from 'effect/crypto';
import { Hex } from 'effect/encoding';
import { Headers, HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http';
import { Jwk, Jwt } from 'effect/jose';
import {
	type CheckConclusion,
	type Commit,
	type CommitUser,
	IssueComment,
	PullRequest,
} from './model.ts';

const GITHUB_API_URL = 'https://api.github.com';
const HTTP_TIMEOUT = '10 seconds';
const DEFAULT_HEADERS = Headers.fromInput({
	Accept: 'application/vnd.github+json',
	'User-Agent': 'quick-cla',
	'X-GitHub-Api-Version': '2022-11-28',
});
const encoder = new TextEncoder();
// Keep the BOM and reject invalid UTF-8 so stored agreements hash to their exact SHA-256.
const utf8Exact = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

class Utf8DecodeError extends Schema.TaggedError<Utf8DecodeError>()('Utf8DecodeError', {
	cause: Schema.Defect(),
}) {}

export const decodeUtf8Strict = (bytes: Uint8Array) =>
	Effect.try({
		try: () => utf8Exact.decode(bytes),
		catch: (cause) => new Utf8DecodeError({ cause }),
	});

const PULL_REQUEST_COMMITS_QUERY = `
query($owner: String!, $name: String!, $pr: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $pr) {
      headRefOid
      commits(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          commit {
            oid
            committedDate
            committer { user { databaseId } }
            signature {
              isValid
              wasSignedByGitHub
              signer { databaseId }
            }
            authors(first: 20) {
              totalCount
              nodes {
                user { databaseId login }
              }
            }
          }
        }
      }
    }
  }
}
`;

class GitHubGraphQLError extends Schema.TaggedError<GitHubGraphQLError>()('GitHubGraphQLError', {
	message: Schema.String,
}) {}

const GraphQLUserId = Schema.Struct({
	databaseId: Schema.OptionFromNullOr(Schema.Int),
});

const GraphQLUser = Schema.Struct({
	...GraphQLUserId.fields,
	login: Schema.String,
});

const GraphQLActor = Schema.Struct({
	user: Schema.OptionFromNullOr(GraphQLUser),
});
type GraphQLActor = typeof GraphQLActor.Type;

// The query requests every field below, so GitHub sends every key, null when unset.
const GraphQLSignature = Schema.Struct({
	isValid: Schema.Boolean,
	wasSignedByGitHub: Schema.Boolean,
	signer: Schema.OptionFromNullOr(GraphQLUserId),
});

const GraphQLCommitNode = Schema.Struct({
	commit: Schema.Struct({
		oid: Schema.String,
		committedDate: Schema.DateTimeUtcFromString,
		committer: Schema.OptionFromNullOr(
			Schema.Struct({ user: Schema.OptionFromNullOr(GraphQLUserId) }),
		),
		signature: Schema.OptionFromNullOr(GraphQLSignature),
		authors: Schema.Struct({
			totalCount: Schema.Int,
			nodes: Schema.Array(GraphQLActor),
		}),
	}),
});
type GraphQLCommitNode = typeof GraphQLCommitNode.Type;

const GraphQLCommitsConnection = Schema.Struct({
	pageInfo: Schema.Struct({
		hasNextPage: Schema.Boolean,
		endCursor: Schema.OptionFromNullOr(Schema.String),
	}),
	nodes: Schema.Array(GraphQLCommitNode),
});

const GraphQLCommitsResponse = Schema.Struct({
	data: Schema.OptionFromOptionalNullOr(
		Schema.Struct({
			repository: Schema.OptionFromNullOr(
				Schema.Struct({
					pullRequest: Schema.OptionFromNullOr(
						Schema.Struct({
							headRefOid: Schema.String,
							commits: GraphQLCommitsConnection,
						}),
					),
				}),
			),
		}),
	),
	errors: Schema.OptionFromOptionalNullOr(
		Schema.Array(Schema.Struct({ message: Schema.String })),
	),
});
type GraphQLCommitsResponse = typeof GraphQLCommitsResponse.Type;

const PathCommit = Schema.Struct({
	sha: Schema.String,
	commit: Schema.Struct({ committer: Schema.Struct({ date: Schema.DateTimeUtcFromString }) }),
});

const CommentUrl = Schema.Struct({ html_url: Schema.OptionFromOptionalKey(Schema.String) });
const PullRequestNumber = Schema.Struct({ number: Schema.Int });
const TokenResponse = Schema.Struct({ token: Schema.Redacted(Schema.String) });

const decodeGraphQLCommitsResponse = HttpClientResponse.schemaBodyJson(GraphQLCommitsResponse);
const decodePullRequest = HttpClientResponse.schemaBodyJson(PullRequest);
const decodePathCommits = HttpClientResponse.schemaBodyJson(Schema.Array(PathCommit));
const decodeCommentUrl = HttpClientResponse.schemaBodyJson(CommentUrl);
const decodePullRequestNumbers = HttpClientResponse.schemaBodyJson(Schema.Array(PullRequestNumber));
const decodeIssueComments = HttpClientResponse.schemaBodyJson(Schema.Array(IssueComment));
const decodeIssueComment = HttpClientResponse.schemaBodyJson(IssueComment);
const decodeTokenResponse = HttpClientResponse.schemaBodyJson(TokenResponse);

export const CryptoLayer = Layer.mergeAll(
	Digest.layerWebCrypto,
	Mac.layerWebCrypto,
	Signature.layerWebCrypto,
).pipe(Layer.provide(SecureRandom.layerWebCrypto));

export const parseSignatureHeader = flow(
	Option.flatMap(Str.match(/^sha256=([0-9a-f]{64})$/i)),
	Option.flatMap(Arr.get(1)),
	Option.flatMap(flow(Hex.decode, Result.getSuccess)),
);

export const verifyWebhookSignature = Effect.fn('verifyWebhookSignature')(function* (
	secret: Redacted.Redacted<string>,
	rawBody: Uint8Array,
	tag: Uint8Array,
) {
	const mac = yield* Mac.Mac;
	const key = yield* Mac.key(Mac.hmacSha256, encoder.encode(Redacted.value(secret)));
	return yield* mac.verify(key, tag, rawBody);
});

// GitHub exports app keys as PKCS#1 PEM, but Jwk.importPkcs8 needs PKCS#8.
const toPkcs8Input = Effect.fnUntraced(function* (normalized: string) {
	if (!normalized.startsWith('-----BEGIN RSA PRIVATE KEY-----')) return normalized;
	const pk = yield* KeyFormat.decodePrivate(
		KeyFormat.pem(KeyFormat.pkcs1),
		Signature.rsaPkcs1v15Sha256,
		normalized,
	);
	return yield* KeyFormat.encode(KeyFormat.pkcs8, pk);
});

export const importAppKey = Effect.fn('importAppKey')(function* (pem: Redacted.Redacted<string>) {
	const pkcs8 = yield* toPkcs8Input(Redacted.value(pem).replace(/\\n/g, '\n').trim());
	return yield* Jwk.importPkcs8(Redacted.make(pkcs8), 'RS256');
});

export const createAppJwt = Effect.fn('createAppJwt')(function* (
	clientId: string,
	key: Jwk.PrivateKey,
) {
	const nowMs = yield* Clock.currentTimeMillis;
	const now = Math.floor(nowMs / 1000);
	return yield* Jwt.sign(
		Jwt.RegisteredClaims,
		{ iss: clientId, iat: now - 60, exp: now + 540 },
		key,
		{ typ: 'JWT' },
	);
});

const nextPagePath = (res: HttpClientResponse.HttpClientResponse) =>
	HttpClientResponse.link(res, 'next').pipe(
		Option.filter((url) => url.origin === GITHUB_API_URL),
		Option.map((url) => `${url.pathname}${url.search}`),
	);

const withBearer = (client: HttpClient.HttpClient, token: Redacted.Redacted<string>) =>
	client.pipe(HttpClient.mapRequest(HttpClientRequest.bearerToken(token)));

const getOptional = <A, E>(
	client: HttpClient.HttpClient,
	path: string,
	decode: (res: HttpClientResponse.HttpClientResponse) => Effect.Effect<A, E>,
	options?: HttpClientRequest.Options.NoUrl,
) =>
	client.get(path, options).pipe(
		Effect.asSome,
		Effect.catchReason('HttpClientError', 'StatusCodeError', (reason, err) =>
			reason.response.status === 404 ? Effect.succeedNone : Effect.fail(err),
		),
		Effect.flatMap(flow(Option.map(decode), Effect.transposeOption)),
	);

const paginate = <A, E>(
	client: HttpClient.HttpClient,
	path: string,
	decodePage: (res: HttpClientResponse.HttpClientResponse) => Effect.Effect<ReadonlyArray<A>, E>,
) =>
	Stream.paginate(
		`${path}?per_page=100`,
		Effect.fnUntraced(function* (url: string) {
			const res = yield* client.get(url);
			const items = yield* decodePage(res);
			return [items, nextPagePath(res)] as const;
		}),
	).pipe(Stream.runCollect);

const toCommitUser = (actor: GraphQLActor): Option.Option<CommitUser> =>
	Option.flatMap(actor.user, (u) => Option.map(u.databaseId, (id) => ({ id, login: u.login })));

// A valid signature vouches only for its signer: the committer, for GitHub web-flow signatures.
const extractVerifiedAuthorId = (c: GraphQLCommitNode['commit']) =>
	c.signature.pipe(
		Option.filter((sig) => sig.isValid),
		Option.flatMap((sig) =>
			sig.wasSignedByGitHub ? Option.flatMap(c.committer, (cm) => cm.user) : sig.signer,
		),
		Option.flatMap((u) => u.databaseId),
	);

const toCommit = ({ commit: c }: GraphQLCommitNode): Commit => ({
	sha: c.oid,
	committedAt: c.committedDate,
	verifiedAuthorId: extractVerifiedAuthorId(c),
	authors: c.authors.nodes.map(toCommitUser),
	authorsTruncated: c.authors.totalCount > c.authors.nodes.length,
});

const parseCommitsPage = Effect.fnUntraced(function* (
	res: GraphQLCommitsResponse,
	repo: string,
	prNumber: number,
) {
	const errors = Option.getOrElse(res.errors, () => []);
	if (errors.length > 0) {
		return yield* new GitHubGraphQLError({ message: errors.map((e) => e.message).join('; ') });
	}
	const { headRefOid, commits } = yield* res.data.pipe(
		Option.flatMap((d) => d.repository),
		Option.flatMap((r) => r.pullRequest),
		Effect.fromOption(
			() =>
				new GitHubGraphQLError({
					message: `Pull request ${repo}#${prNumber} not found in GraphQL response`,
				}),
		),
	);
	const { nodes, pageInfo } = commits;
	if (pageInfo.hasNextPage && Option.isNone(pageInfo.endCursor)) {
		return yield* new GitHubGraphQLError({
			message: `Missing endCursor while paginating commits for ${repo}#${prNumber}`,
		});
	}
	const next = pageInfo.hasNextPage ? pageInfo.endCursor : Option.none();
	return [[{ headRefOid, commits: nodes.map(toCommit) }], next] as const;
});

const makeRepoClient = (authed: HttpClient.HttpClient, repo: string) => {
	const [owner, name] = repo.split('/');

	const sendComment = (method: 'POST' | 'PATCH', path: string, body: string) =>
		HttpClientRequest.make(method)(path).pipe(
			HttpClientRequest.bodyJsonUnsafe({ body }),
			authed.execute,
			Effect.flatMap(decodeCommentUrl),
			Effect.map((c) => c.html_url),
		);

	const listCommitPages = (prNumber: number) =>
		Stream.paginate(null, (after: string | null) =>
			HttpClientRequest.post('/graphql').pipe(
				HttpClientRequest.bodyJsonUnsafe({
					query: PULL_REQUEST_COMMITS_QUERY,
					variables: { owner, name, pr: prNumber, after },
				}),
				authed.execute,
				Effect.flatMap(decodeGraphQLCommitsResponse),
				Effect.flatMap((res) => parseCommitsPage(res, repo, prNumber)),
			),
		).pipe(Stream.runCollect);

	return {
		getPullRequest: (prNumber: number) =>
			authed.get(`/repos/${repo}/pulls/${prNumber}`).pipe(Effect.flatMap(decodePullRequest)),

		getLatestCommit: (filePath: string, ref: string) =>
			authed
				.get(`/repos/${repo}/commits`, {
					urlParams: { path: filePath, sha: ref, per_page: 1 },
				})
				.pipe(
					Effect.flatMap(decodePathCommits),
					Effect.map(
						flow(
							Arr.head,
							Option.map((c) => ({
								sha: c.sha,
								committedAt: c.commit.committer.date,
							})),
						),
					),
				),

		getRawFile: (filePath: string, ref: string) =>
			getOptional(
				authed,
				`/repos/${repo}/contents/${filePath.split('/').map(encodeURIComponent).join('/')}`,
				(res) => Effect.map(res.arrayBuffer, (b) => new Uint8Array(b)),
				{ urlParams: { ref }, headers: { Accept: 'application/vnd.github.raw+json' } },
			),

		listCommitPages,
		// GitHub lists only open pull requests by default.
		listOpenPullRequestNumbers: () =>
			paginate(authed, `/repos/${repo}/pulls`, decodePullRequestNumbers).pipe(
				Effect.map(Arr.map((p) => p.number)),
			),
		listComments: (prNumber: number) =>
			paginate(authed, `/repos/${repo}/issues/${prNumber}/comments`, decodeIssueComments),

		getComment: (id: number) =>
			getOptional(authed, `/repos/${repo}/issues/comments/${id}`, decodeIssueComment),

		createComment: (prNumber: number, body: string) =>
			sendComment('POST', `/repos/${repo}/issues/${prNumber}/comments`, body),

		updateComment: (id: number, body: string) =>
			sendComment('PATCH', `/repos/${repo}/issues/comments/${id}`, body),

		addHoorayReaction: (id: number) =>
			HttpClientRequest.post(`/repos/${repo}/issues/comments/${id}/reactions`).pipe(
				HttpClientRequest.bodyJsonUnsafe({ content: 'hooray' }),
				authed.execute,
				Effect.asVoid,
			),

		createCheckRun: (check: {
			readonly name: string;
			readonly head_sha: string;
			readonly status: 'completed';
			readonly conclusion: CheckConclusion;
			readonly details_url: string;
			readonly external_id: string;
			readonly output: { readonly title: string; readonly summary: string };
		}) =>
			HttpClientRequest.post(`/repos/${repo}/check-runs`).pipe(
				HttpClientRequest.bodyJsonUnsafe(check),
				authed.execute,
				Effect.asVoid,
			),
	} as const;
};

export type RepoClient = ReturnType<typeof makeRepoClient>;

const AppConfig = Config.all({
	clientId: Config.NonEmptyString('GITHUB_APP_CLIENT_ID'),
	privateKey: Config.schema(Schema.Redacted(Schema.NonEmptyString), 'GITHUB_APP_PRIVATE_KEY'),
});

export class GitHub extends Context.Service<GitHub>()('@dio-az/quick-cla/github', {
	make: Effect.gen(function* () {
		const { clientId, privateKey } = yield* AppConfig;
		const appKey = yield* importAppKey(privateKey);
		const rawClient = yield* HttpClient.HttpClient;
		// Per-request headers win over these defaults, so getRawFile can override Accept.
		// Pre-reading arrayBuffer before timeout bounds both headers and body reads in one budget.
		const base = rawClient.pipe(
			HttpClient.mapRequest(
				flow(
					HttpClientRequest.prependUrl(GITHUB_API_URL),
					HttpClientRequest.updateHeaders((headers) =>
						Headers.merge(DEFAULT_HEADERS, headers),
					),
				),
			),
			HttpClient.filterStatusOk,
			HttpClient.tap((res) => Effect.asVoid(res.arrayBuffer)),
			HttpClient.timeout(HTTP_TIMEOUT),
		);

		const forInstallation = Effect.fn('GitHub.forInstallation')(function* ({
			installationId,
			repo,
			repoId,
		}: {
			readonly installationId: number;
			readonly repo: string;
			readonly repoId: number;
		}) {
			const jwt = yield* createAppJwt(clientId, appKey);
			const { token } = yield* HttpClientRequest.post(
				`/app/installations/${installationId}/access_tokens`,
			).pipe(
				HttpClientRequest.bodyJsonUnsafe({
					repository_ids: [repoId],
					permissions: {
						checks: 'write',
						contents: 'read',
						pull_requests: 'write',
					},
				}),
				withBearer(base, jwt).execute,
				Effect.flatMap(decodeTokenResponse),
			);
			return makeRepoClient(withBearer(base, token), repo);
		});

		return { forInstallation } as const;
	}),
}) {
	static readonly layer = Layer.effect(this, this.make);
}
