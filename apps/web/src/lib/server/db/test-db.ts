import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from './schema';
import type { createDb } from './index';

type Db = ReturnType<typeof createDb>;

/** Cloudflare D1 rejects any single statement with more than 100 bound SQL variables. */
export const D1_MAX_BIND_PARAMS = 100;

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== 'object') return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function countBoundParams(args: unknown[]): number {
	if (args.length === 1) {
		const only = args[0];
		if (Array.isArray(only)) return only.length;
		if (isPlainObject(only)) return Object.keys(only).length;
	}
	return args.length;
}

/** In-memory SQLite with the real migrations applied, typed as the D1-backed `Db`; tests only. */
export function createTestDb(): Db {
	const sqlite = new Database(':memory:');
	const origPrepare = sqlite.prepare.bind(sqlite);
	(sqlite as unknown as { prepare: typeof sqlite.prepare }).prepare = ((source: string) => {
		const stmt = origPrepare(source);
		const guard = <F extends (...args: unknown[]) => unknown>(fn: F): F =>
			((...args: unknown[]) => {
				const count = countBoundParams(args);
				if (count > D1_MAX_BIND_PARAMS) {
					throw new Error(`D1_ERROR: too many SQL variables (${count} > ${D1_MAX_BIND_PARAMS})`);
				}
				return fn.apply(stmt, args);
			}) as F;
		stmt.run = guard(stmt.run);
		stmt.get = guard(stmt.get);
		stmt.all = guard(stmt.all);
		stmt.iterate = guard(stmt.iterate);
		return stmt;
	}) as typeof sqlite.prepare;

	const dir = join(process.cwd(), 'drizzle');
	const files = readdirSync(dir)
		.filter((f) => f.endsWith('.sql'))
		.sort();
	for (const file of files) {
		// `--> statement-breakpoint` is a `--` comment, so the migration (incl. the trigger) runs as one script.
		sqlite.exec(readFileSync(join(dir, file), 'utf8'));
	}

	const db = drizzle(sqlite, { schema });
	// better-sqlite3 has no db.batch(), so shim it with a real transaction to keep D1's all-or-nothing guarantee.
	(db as unknown as { batch: (queries: PromiseLike<unknown>[]) => Promise<unknown[]> }).batch =
		async (queries) => {
			sqlite.exec('BEGIN');
			try {
				const results: unknown[] = [];
				for (const query of queries) results.push(await query);
				sqlite.exec('COMMIT');
				return results;
			} catch (err) {
				sqlite.exec('ROLLBACK');
				throw err;
			}
		};
	return db as unknown as Db;
}
