import path from 'node:path';
import { defineConfig } from 'vitest/config';

// Plain node: the worker's handlers are ordinary functions over `Request`/`Response`,
// so the tests exercise them directly rather than through workerd. Anything that needs
// a real binding gets an explicit stub in the test, never a global.
export default defineConfig({
	resolve: {
		alias: {
			// workerd provides this module; the worker's module graph reaches it through the Durable
			// Object class, so the tests need a stand-in rather than a Durable Object to test.
			'cloudflare:workers': path.resolve(import.meta.dirname, 'src/testing/cloudflare-workers.ts')
		}
	},
	test: {
		environment: 'node',
		include: ['src/**/*.test.ts']
	}
});
