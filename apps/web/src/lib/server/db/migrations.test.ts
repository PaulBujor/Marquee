import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

describe('drizzle migrations', () => {
	it('applies every up migration cleanly and rolls every down migration back in reverse order', () => {
		const sqlite = new Database(':memory:');
		sqlite.pragma('foreign_keys = ON');

		const upDir = join(process.cwd(), 'drizzle');
		const downDir = join(upDir, 'down');
		const upFiles = readdirSync(upDir)
			.filter((f) => f.endsWith('.sql'))
			.sort();
		const downFiles = readdirSync(downDir)
			.filter((f) => f.endsWith('.down.sql'))
			.sort();

		expect(downFiles).toEqual(upFiles.map((f) => f.replace(/\.sql$/, '.down.sql')));

		for (const file of upFiles) {
			sqlite.exec(readFileSync(join(upDir, file), 'utf8'));
		}

		for (const file of [...downFiles].reverse()) {
			sqlite.exec(readFileSync(join(downDir, file), 'utf8'));
		}

		const remainingTables = sqlite
			.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
			.all();
		expect(remainingTables).toEqual([]);
	});
});
