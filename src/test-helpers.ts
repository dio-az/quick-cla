import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

const MIGRATION_SQL = readFileSync(
	resolve(import.meta.dirname, '../migrations/0001_init.sql'),
	'utf8',
);

interface BoundStatement {
	readonly all: () => Promise<{ results: Array<unknown>; success: true; meta: {} }>;
	readonly executeAll: () => { results: Array<unknown>; success: true; meta: {} };
}

// D1Client executes standalone queries via prepare().bind().all() and atomic writes via batch().
// batch() runs in one transaction, as in D1.
export const createMemoryD1 = () => {
	const raw = new DatabaseSync(':memory:');
	raw.exec('PRAGMA foreign_keys = ON');
	raw.exec(MIGRATION_SQL);

	const db = {
		prepare(sql: string) {
			const stmt = raw.prepare(sql);
			return {
				bind: (...params: Array<SQLInputValue>): BoundStatement => {
					const executeAll = () => {
						const results =
							stmt.columns().length > 0
								? stmt.all(...params)
								: (stmt.run(...params), []);
						return { results, success: true as const, meta: {} };
					};
					return { all: async () => executeAll(), executeAll };
				},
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

// Inserts an admin event directly into D1 and adds the referenced agreement if it is absent.
export const insertEvent = (
	raw: DatabaseSync,
	{
		action,
		scope,
		claSha256,
		userId,
		occurredAt,
		pullRequest = null,
		commentId = null,
		commentBody = null,
	}: {
		action: 'granted' | 'revoked';
		scope: string;
		claSha256: string;
		userId: number;
		occurredAt: string;
		pullRequest?: number | null;
		commentId?: number | null;
		commentBody?: string | null;
	},
) => {
	raw.prepare(
		`INSERT INTO agreements (cla_sha256, content, first_seen_at)
		 SELECT ?, ?, ?
		 WHERE NOT EXISTS (SELECT 1 FROM agreements WHERE cla_sha256 = ?)`,
	).run(claSha256, '# CLA\n', occurredAt, claSha256);
	return raw
		.prepare(
			`INSERT INTO cla_events (
					action, scope, cla_sha256, github_user_id,
					pull_request, comment_id, comment_body, occurred_at
				)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.run(action, scope, claSha256, userId, pullRequest, commentId, commentBody, occurredAt);
};
