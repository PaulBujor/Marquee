/**
 * The first preview deploy failed to start with `ReferenceError: window is not defined`, thrown from a
 * dependency's *browser* entry — a build nobody's tests ever loaded, because Node resolves a package's
 * `main` entry instead. No amount of unit testing catches that, and a bundler-level test would be the
 * slowest way to find out. So this walks the module graph the Worker actually ships and asserts the
 * two things that broke stay true: no module on that path names `window`, and every package on it is
 * one we have vetted for workerd.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = import.meta.dirname;

/** Packages reachable from `src/index.ts`. A new one is a bundle risk, so it has to be added here. */
const RUNTIME_PACKAGES = ['cloudflare:workers', 'pako'];

/** Modules as written: `from './x'` covers static imports, re-exports and `export … from`. */
const IMPORTED = /from\s+'([^']+)'/g;

/** Source only: comments are stripped, so prose mentioning `window` is not what is being asserted. */
function code(file: string): string {
	return readFileSync(file, 'utf8')
		.replace(/\/\*[\s\S]*?\*\//g, '')
		.replace(/\/\/.*$/gm, '');
}

function moduleGraph(entry: string): { modules: string[]; packages: string[] } {
	const modules: string[] = [];
	const packages = new Set<string>();
	const queue = [path.resolve(SRC, entry)];

	while (queue.length > 0) {
		const file = queue.pop() as string;
		if (modules.includes(file)) continue;
		modules.push(file);

		for (const [, specifier] of code(file).matchAll(IMPORTED)) {
			if (specifier.startsWith('.'))
				queue.push(`${path.resolve(path.dirname(file), specifier)}.ts`);
			else packages.add(specifier);
		}
	}

	return { modules, packages: [...packages].sort() };
}

describe('the module graph the Worker ships', () => {
	const graph = moduleGraph('index.ts');

	it('reaches the whole worker, not just its entry point', () => {
		expect(graph.modules.length).toBeGreaterThan(10);
	});

	it('names no `window`, so nothing on the path expects a browser', () => {
		for (const file of graph.modules) {
			expect(code(file)).not.toMatch(/\bwindow\b/);
		}
	});

	it('imports only packages vetted for workerd', () => {
		expect(graph.packages).toEqual(RUNTIME_PACKAGES);
	});
});
