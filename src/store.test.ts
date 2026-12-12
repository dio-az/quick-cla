import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DateTime, Effect } from 'effect';
import { ACCEPTANCE_PHRASE, cclaScope, hasActiveGrant, repoScope } from './cla.ts';
import { ClaStore } from './store.ts';
import { createMemoryD1, insertCcla, insertEvent } from './test-helpers.ts';

const CLA_SHA = 'a'.repeat(64);
const REPO = 'example/repo';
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
	acceptedText: ACCEPTANCE_PHRASE,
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
				Effect.map(({ coverage }) =>
					hasActiveGrant(coverage, repoScope(REPO_ID), 42, CLA_SHA),
				),
			),
	);

describe('ClaStore', () => {
	it('records a grant and its agreement text', async () => {
		const { db, raw } = createMemoryD1();
		const recorded = await withStore(db, (store) =>
			store.recordIclaAcceptance(firstAcceptance),
		);
		assert.equal(recorded, true);
		assert.equal(await isCovered(db), true);
		assert.deepEqual(
			{ ...raw.prepare('SELECT cla_sha256, content FROM agreements').get() },
			{ cla_sha256: CLA_SHA, content: '# CLA\n' },
		);
	});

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
				store.recordIclaAcceptance,
			),
		);
		assert.deepEqual(results, [true, true, false]);
	});

	it('keeps a revocation when older comments are replayed, and restores coverage on a newer one', async () => {
		const { db, raw } = createMemoryD1();
		await withStore(db, (store) => store.recordIclaAcceptance(firstAcceptance));
		insertEvent(raw, {
			action: 'revoked',
			scope: repoScope(REPO_ID),
			claSha256: CLA_SHA,
			userId: 42,
			occurredAt: '2026-12-07T15:00:00+00:00',
		});

		const replays = await withStore(db, (store) =>
			Effect.forEach(
				[
					firstAcceptance,
					acceptance({ commentId: 502, signedAt: '2026-12-07T14:33:00Z' }),
					// Same second as the revocation.
					acceptance({ commentId: 503, signedAt: '2026-12-07T15:00:00Z' }),
				],
				store.recordIclaAcceptance,
			),
		);
		assert.deepEqual(replays, [false, false, false]);
		assert.equal(await isCovered(db), false);

		const reAccepted = await withStore(db, (store) =>
			store.recordIclaAcceptance(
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
				store.recordIclaAcceptance,
			),
		);
		assert.deepEqual(results, [true, false]);
	});

	it('rolls back the agreement when the grant insert fails', async () => {
		const { db, raw } = createMemoryD1();
		// Repository ID 0 fails the scope CHECK.
		await assert.rejects(
			withStore(db, (store) => store.recordIclaAcceptance({ ...firstAcceptance, repoId: 0 })),
		);
		assert.deepEqual(
			{ ...raw.prepare('SELECT COUNT(*) AS n FROM agreements').get() },
			{ n: 0 },
		);
	});

	it('rejects updates, deletes and malformed timestamps in the ledger', async () => {
		const { db, raw } = createMemoryD1();
		await withStore(db, (store) => store.recordIclaAcceptance(firstAcceptance));
		for (const sql of [
			"UPDATE cla_events SET action = 'revoked'",
			'DELETE FROM cla_events',
			"UPDATE agreements SET content = 'changed'",
			'DELETE FROM agreements',
		]) {
			assert.throws(() => raw.prepare(sql).run(), /append-only/, sql);
		}
		assert.throws(
			() =>
				insertEvent(raw, {
					action: 'revoked',
					scope: repoScope(REPO_ID),
					claSha256: CLA_SHA,
					userId: 42,
					occurredAt: 'yesterday',
				}),
			/CHECK constraint failed/,
		);
	});

	it('loads CCLA records with their members granted and revoked events', async () => {
		const { db, raw } = createMemoryD1();
		insertCcla(raw, {
			slug: 'acme-corp',
			claSha256: CLA_SHA,
			repositories: [REPO],
			domains: ['acme.example'],
		});
		const scope = cclaScope('acme-corp');
		for (const [action, userId, occurredAt] of [
			['granted', 101, '2026-12-07T10:00:00Z'],
			['granted', 102, '2026-12-07T10:01:00Z'],
			['revoked', 102, '2026-12-07T10:02:00Z'],
		] as const) {
			insertEvent(raw, { action, scope, claSha256: CLA_SHA, userId, occurredAt });
		}

		const { coverage, cclas } = await withStore(db, (store) =>
			store.loadCoverage({ repoId: REPO_ID, claSha256: CLA_SHA, userIds: [101, 102] }),
		);
		assert.deepEqual(cclas, [
			{
				entity_slug: 'acme-corp',
				cla_sha256: CLA_SHA,
				repositories: [REPO],
				corporate_domains: ['acme.example'],
			},
		]);
		assert.equal(hasActiveGrant(coverage, scope, 101, CLA_SHA), true);
		assert.equal(hasActiveGrant(coverage, scope, 102, CLA_SHA), false);
	});

	it('rejects a CCLA record with a blank domain', async () => {
		const { db, raw } = createMemoryD1();
		insertCcla(raw, {
			slug: 'acme-corp',
			claSha256: CLA_SHA,
			repositories: [REPO],
			domains: [' '],
		});
		await assert.rejects(
			withStore(db, (store) =>
				store.loadCoverage({ repoId: REPO_ID, claSha256: CLA_SHA, userIds: [101] }),
			),
		);
	});
});
