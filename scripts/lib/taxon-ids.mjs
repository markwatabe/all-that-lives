// A sidecar for every name chunk and the named clade table. Keep identity out
// of the startup and search payloads: a lookup needs just one small file.
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

export function writeTaxonIds(tree, curatedIds, out, chunkSize) {
	const ids = new Set();
	function ott(id) {
		const key = tree.label(id).ott;
		if (!key) return 0; // No stable external ID: never substitute a rank or a label.
		if (!Number.isSafeInteger(key) || key < 1 || key > 0xffffffff || ids.has(key)) throw new Error(`Invalid or duplicate OTT ID ${key}`);
		ids.add(key);
		return key;
	}
	const groups = [];
	for (const id of tree.order) {
		if (tree.isLeaf(id) || (tree.mrca[id] && !curatedIds.has(id))) continue;
		groups.push(ott(id));
	}
	const table = Buffer.alloc((tree.nLeaves + groups.length) * 4);
	for (let rank = 0; rank < tree.nLeaves; rank++) table.writeUInt32LE(ott(tree.leafAt[rank]), rank * 4);
	groups.forEach((key, i) => table.writeUInt32LE(key, (tree.nLeaves + i) * 4));
	// A tab open across a deploy must not resolve new IDs at old positions.
	const version = createHash('sha256').update(table).digest('hex').slice(0, 16);
	const dir = join(out, 'ids', version);
	mkdirSync(dir, { recursive: true });
	for (let first = 0; first * 4 < table.length; first += chunkSize) {
		const bytes = table.subarray(first * 4, (first + chunkSize) * 4);
		writeFileSync(join(dir, `${first / chunkSize}.bin.gz`), gzipSync(bytes, { level: 9 }));
	}
	return version;
}
