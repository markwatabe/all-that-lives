import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { ERAS, eraDataDir } from '../src/atlas/shared/eras.js';

for (const era of ERAS) {
	test(`every ${era.id} ID shard is present, versioned and aligned with its map`, () => {
		const dir = `public/tol/${eraDataDir(era.id)}`;
		const { species, clades, speciesChunk, taxonIds } = JSON.parse(readFileSync(`${dir}meta.json`, 'utf8'));
		const hash = createHash('sha256');
		for (let first = 0; first < species + clades; first += speciesChunk) {
			const bytes = gunzipSync(readFileSync(`${dir}ids/${taxonIds}/${first / speciesChunk}.bin.gz`));
			expect(bytes.length).toBe(4 * Math.min(speciesChunk, species + clades - first));
			hash.update(bytes);
		}
		expect(hash.digest('hex').slice(0, 16)).toBe(taxonIds);
	});
}
