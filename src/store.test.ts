import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DateTime, Effect } from 'effect';
import { acceptancePhrase, hasActiveGrant, repoScope } from './cla.ts';
import { ClaStore } from './store.ts';
import { createMemoryD1, insertEvent } from './test-helpers.ts';

const CLA_SHA = 'a'.repeat(64);
const CLA_ACCEPTANCE = acceptancePhrase(CLA_SHA);
const REPO_ID = 1001;

const acceptance = ({
	commentId,
	signedAt,
	prNumber = 7,
}: {
	commentId: number;
	signedAt: string;
	prNumber?: number;
}) => ({
	repoId: REPO_ID,
	claSha256: CLA_SHA,
	claText: '# CLA\n',
	userId: 42,
	prNumber,
	commentId,
	commentBody: CLA_ACCEPTANCE,
	signedAt: DateTime.makeUnsafe(signedAt),
});

const firstAcceptance = acceptance({ commentId: 501, signedAt: '2026-12-07T14:32:10Z' });

const withStore = <A, E>(db: D1Database, f: (store: ClaStore['Service']) => Effect.Effect<A, E>) =>
	Effect.runPromise(ClaStore.use(f).pipe(Effect.provide(ClaStore.layer(db))));

const isCovered = (db: D1Database) =>
	withStore(db, (store) =>
		store
			.loadCoverage({ repoId: REPO_ID, claSha256: CLA_SHA, userIds: [42] })
			.pipe(
				Effect.map((coverage) => hasActiveGrant(coverage, repoScope(REPO_ID), 42, CLA_SHA)),
			),
	);

describe('ClaStore', () => {
	it('reports a retried comment as recorded and a second comment as not', async () => {
		const { db } = createMemoryD1();
		const results = await withStore(db, (store) =>
			Effect.forEach(
				[
					firstAcceptance,
					firstAcceptance,
					acceptance({
						commentId: 502,
						prNumber: 8,
						signedAt: '2026-12-07T14:33:00Z',
					}),
				],
				store.recordAcceptance,
			),
		);
		assert.deepEqual(results, [true, true, false]);
	});

	it('keeps a revocation when older comments are replayed, and restores coverage on a newer one', async () => {
		const { db, raw } = createMemoryD1();
		await withStore(db, (store) => store.recordAcceptance(firstAcceptance));
		insertEvent(raw, {
			action: 'revoked',
			scope: repoScope(REPO_ID),
			claSha256: CLA_SHA,
			userId: 42,
			occurredAt: '2026-12-07T15:00:00.000Z',
		});

		const replays = await withStore(db, (store) =>
			Effect.forEach(
				[
					firstAcceptance,
					acceptance({ commentId: 502, signedAt: '2026-12-07T14:33:00Z' }),
					// Same second as the revocation.
					acceptance({ commentId: 503, signedAt: '2026-12-07T15:00:00Z' }),
				],
				store.recordAcceptance,
			),
		);
		assert.deepEqual(replays, [false, false, false]);
		assert.equal(await isCovered(db), false);

		const reAccepted = await withStore(db, (store) =>
			store.recordAcceptance(
				acceptance({ commentId: 504, signedAt: '2026-12-07T16:00:00Z' }),
			),
		);
		assert.equal(reAccepted, true);
		assert.equal(await isCovered(db), true);
	});

	it('ignores a comment ID already recorded for another agreement', async () => {
		const { db } = createMemoryD1();
		const results = await withStore(db, (store) =>
			Effect.forEach(
				[firstAcceptance, { ...firstAcceptance, claSha256: 'f'.repeat(64) }],
				store.recordAcceptance,
			),
		);
		assert.deepEqual(results, [true, false]);
	});

	it('rolls back the agreement when the grant insert fails', async () => {
		const { db, raw } = createMemoryD1();
		// Repository ID 0 fails the scope CHECK.
		await assert.rejects(
			withStore(db, (store) => store.recordAcceptance({ ...firstAcceptance, repoId: 0 })),
		);
		assert.deepEqual(
			{ ...raw.prepare('SELECT COUNT(*) AS n FROM agreements').get() },
			{ n: 0 },
		);
	});

	it('blocks updates, replaces, and malformed ledger rows', async () => {
		const { db, raw } = createMemoryD1();
		await withStore(db, (store) => store.recordAcceptance(firstAcceptance));

		for (const sql of [
			"UPDATE cla_events SET action = 'revoked'",
			"UPDATE agreements SET content = 'changed'",
			`INSERT OR REPLACE INTO agreements (cla_sha256, content, first_seen_at)
			 VALUES ('${CLA_SHA}', 'TAMPERED', '2000-01-01T00:00:00.000Z')`,
			`INSERT OR REPLACE INTO cla_events (seq, action, scope, cla_sha256, github_user_id, occurred_at)
			 VALUES (1, 'revoked', '${repoScope(REPO_ID)}', '${CLA_SHA}', 42, '2026-12-07T15:00:00.000Z')`,
			`INSERT OR REPLACE INTO cla_events (action, scope, cla_sha256, github_user_id, pull_request, comment_id, comment_body, occurred_at)
			 VALUES ('granted', '${repoScope(REPO_ID)}', '${CLA_SHA}', 99, 8, 501, 'tampered', '2026-12-07T15:00:00.000Z')`,
		]) {
			assert.throws(() => raw.prepare(sql).run(), /append-only/, sql);
		}

		for (const [label, fields] of [
			['non-UTC timestamp', { action: 'revoked', occurredAt: '2026-12-07T15:00:00+02:00' }],
			[
				'grant without evidence',
				{ action: 'granted', occurredAt: '2026-12-07T15:00:00.000Z' },
			],
		] as const) {
			assert.throws(
				() =>
					insertEvent(raw, {
						scope: repoScope(REPO_ID),
						claSha256: CLA_SHA,
						userId: 42,
						...fields,
					}),
				/CHECK constraint failed/,
				label,
			);
		}
	});
});
