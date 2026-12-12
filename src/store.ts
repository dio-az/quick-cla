import { D1Client } from '@effect/sql-d1';
import { Context, DateTime, Effect, HashSet, Layer, Schema } from 'effect';
import { projectEvents, repoScope } from './cla.ts';
import { CclaRecord, ClaEvent } from './model.ts';

const decodeClaEvents = Schema.decodeUnknownEffect(Schema.Array(ClaEvent));
const decodeCclaRecords = Schema.decodeUnknownEffect(Schema.Array(CclaRecord));

export class ClaStore extends Context.Service<ClaStore>()('@dio-az/quick-cla/store/ClaStore', {
	make: Effect.gen(function* () {
		const sql = yield* D1Client.D1Client;

		const loadCoverage = Effect.fn('ClaStore.loadCoverage')(function* ({
			repoId,
			claSha256,
			userIds,
		}: {
			readonly repoId: number;
			readonly claSha256: string;
			readonly userIds: ReadonlyArray<number>;
		}) {
			if (userIds.length === 0) return { coverage: HashSet.empty<string>(), cclas: [] };

			const scope = repoScope(repoId);

			const [eventsRaw, cclasRaw] = yield* sql.batch([
				sql`SELECT seq, action, scope, cla_sha256, github_user_id
					FROM cla_events
					WHERE cla_sha256 = ${claSha256}
					  AND github_user_id IN (SELECT value FROM json_each(${JSON.stringify(userIds)}))
					  AND (scope = ${scope} OR scope LIKE 'ccla:%')`,
				sql`SELECT entity_slug, cla_sha256,
					       repositories_json AS repositories, corporate_domains_json AS corporate_domains
					FROM ccla_records
					WHERE cla_sha256 = ${claSha256}`,
			]);

			const events = yield* decodeClaEvents(eventsRaw);
			const cclas = yield* decodeCclaRecords(cclasRaw);
			return { coverage: projectEvents(events), cclas };
		});

		const recordIclaAcceptance = Effect.fn('ClaStore.recordIclaAcceptance')(function* (input: {
			readonly repoId: number;
			readonly claSha256: string;
			readonly claText: string;
			readonly userId: number;
			readonly prNumber: number;
			readonly commentId: number;
			readonly acceptedText: string;
			readonly signedAt: DateTime.Utc;
		}) {
			const scope = repoScope(input.repoId);
			const signedAtIso = DateTime.formatIso(input.signedAt);
			const latestEvent = sql`SELECT action, occurred_at, comment_id
				FROM cla_events
				WHERE cla_sha256 = ${input.claSha256}
				  AND github_user_id = ${input.userId}
				  AND scope = ${scope}
				ORDER BY seq DESC
				LIMIT 1`;
			// The grant insert skips if the user's latest event is a grant or at least as recent, so a
			// replayed old comment cannot undo a revocation. The result reports whether this comment's
			// grant is the user's latest event, so a retried job repeats the follow-up work of its grant.
			const [, , recorded] = yield* sql.batch([
				sql`INSERT OR IGNORE INTO agreements ${sql.insert({
					cla_sha256: input.claSha256,
					content: input.claText,
					first_seen_at: signedAtIso,
				})}`,
				sql`INSERT INTO cla_events (
						action, scope, cla_sha256, github_user_id,
						pull_request, comment_id, accepted_text, occurred_at
					)
					SELECT
						'granted', ${scope}, ${input.claSha256}, ${input.userId},
						${input.prNumber}, ${input.commentId}, ${input.acceptedText}, ${signedAtIso}
					WHERE NOT EXISTS (
						SELECT 1 FROM (${latestEvent}) latest
						WHERE latest.action = 'granted'
						   OR unixepoch(latest.occurred_at, 'subsec') >= unixepoch(${signedAtIso}, 'subsec')
					)
					ON CONFLICT(scope, comment_id) WHERE comment_id IS NOT NULL DO NOTHING`,
				sql`SELECT 1 FROM (${latestEvent}) latest
					WHERE latest.action = 'granted' AND latest.comment_id = ${input.commentId}`,
			]);
			return recorded.length > 0;
		});

		return { recordIclaAcceptance, loadCoverage } as const;
	}),
}) {
	static readonly layer = (db: D1Database) =>
		Layer.effect(this, this.make).pipe(Layer.provide(D1Client.layer({ db })));
}
