import { describe, expect, it } from 'vitest';
import { IMPORT_MAX_BYTES, readImportFile } from './import';

describe('readImportFile', () => {
	it('rejects files larger than IMPORT_MAX_BYTES without reading text', async () => {
		const oversized = {
			size: IMPORT_MAX_BYTES + 1,
			text: async () => {
				throw new Error('should not read oversized file');
			}
		} as unknown as File;

		expect(await readImportFile(oversized)).toEqual({ ok: false, reason: 'too_large' });
	});
});
