import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

const MIGRATION_SQL = readFileSync(
	resolve(import.meta.dirname, '../migrations/0001_init.sql'),
	'utf8',
);

interface BoundStatement {
	readonly executeAll: () => { results: Array<unknown>; success: true; meta: {} };
}

// ClaStore runs every query through batch(), so the fake implements only prepare, bind and batch.
// batch() runs in one transaction, as in D1.
export const createMemoryD1 = () => {
	const raw = new DatabaseSync(':memory:');
	raw.exec(MIGRATION_SQL);

	const db = {
		prepare(sql: string) {
			const stmt = raw.prepare(sql);
			return {
				bind: (...params: Array<SQLInputValue>): BoundStatement => ({
					executeAll() {
						const results =
							stmt.columns().length > 0
								? stmt.all(...params)
								: (stmt.run(...params), []);
						return { results, success: true, meta: {} };
					},
				}),
			};
		},
		async batch(statements: ReadonlyArray<BoundStatement>) {
			raw.exec('BEGIN');
			try {
				const results = statements.map((s) => s.executeAll());
				raw.exec('COMMIT');
				return results;
			} catch (err) {
				raw.exec('ROLLBACK');
				throw err;
			}
		},
	} as unknown as D1Database;

	return { db, raw };
};

export const insertCcla = (
	raw: DatabaseSync,
	{
		slug,
		claSha256,
		repositories,
		domains,
	}: {
		slug: string;
		claSha256: string;
		repositories: ReadonlyArray<string>;
		domains: ReadonlyArray<string>;
	},
) =>
	raw
		.prepare(
			`INSERT INTO ccla_records
				(entity_slug, entity_name, cla_sha256, document_sha256, repositories_json, corporate_domains_json)
				VALUES (?, ?, ?, ?, ?, ?)`,
		)
		.run(
			slug,
			slug,
			claSha256,
			'b'.repeat(64),
			JSON.stringify(repositories),
			JSON.stringify(domains),
		);

// An admin event, inserted through SQL as docs/setup.md describes.
export const insertEvent = (
	raw: DatabaseSync,
	{
		action,
		scope,
		claSha256,
		userId,
		occurredAt,
	}: {
		action: 'granted' | 'revoked';
		scope: string;
		claSha256: string;
		userId: number;
		occurredAt: string;
	},
) =>
	raw
		.prepare(
			`INSERT INTO cla_events (action, scope, cla_sha256, github_user_id, occurred_at)
				VALUES (?, ?, ?, ?, ?)`,
		)
		.run(action, scope, claSha256, userId, occurredAt);
