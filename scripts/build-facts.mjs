// The fun facts listed under the search box (scripts/fun-facts.txt), placed on
// every era's map:
//
//   node scripts/build-facts.mjs
//
// Reads what build-atlas.mjs baked (species names, named groups, everyday
// names) rather than the tree, so it takes a few seconds; build-atlas.mjs runs
// it after baking every era. For each era it writes data/…/facts.json:
//
//   [{ title, sci, fact, s, n, era?, video?, videoBy? }, …]
//
// in the order of fun-facts.txt, where s and n are the species' first cell and
// cell count, and video (with the channel that made it) is a YouTube link. A species missing from a map of the past is given where it is on
// today's map, with era "now", so the page can go there instead.

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { ERAS, eraDataDir } from '../src/atlas/shared/eras.js';

const ROOT = new URL('../', import.meta.url).pathname;
const SOURCE = join(ROOT, 'scripts/fun-facts.txt');

/** @typedef {{ title: string, sci: string, fact: string, video?: string, videoBy?: string }} Fact */

const YOUTUBE = /^https:\/\/www\.youtube\.com\/watch\?v=[\w-]{11}$/;

/** @returns {Fact[]} */
function readFacts() {
	const facts = [];
	readFileSync(SOURCE, 'utf8')
		.split('\n')
		.forEach((line, i) => {
			const text = line.trim();
			if (!text || text.startsWith('#')) return;
			const parts = text.split('|').map((p) => p.trim());
			if ((parts.length !== 3 && parts.length !== 5) || parts.some((p) => !p)) {
				throw new Error(`fun-facts.txt line ${i + 1}: expected "Scientific name | Title | Fact", then optionally "| YouTube video | Who made it"`);
			}
			const [sci, title, fact, video, videoBy] = parts;
			if (video && !YOUTUBE.test(video)) throw new Error(`fun-facts.txt line ${i + 1}: the video should be https://www.youtube.com/watch?v=…`);
			facts.push(video ? { sci, title, fact, video, videoBy } : { sci, title, fact });
		});
	return facts;
}

const gunzipText = (file) => gunzipSync(readFileSync(file)).toString('utf8');

/** Every named group as [start, tips, parent, name], decoded as src/atlas/data.ts decodeClades does. */
function readClades(dir) {
	const bytes = gunzipSync(readFileSync(join(dir, 'nodes.bin.gz')));
	const names = gunzipText(join(dir, 'names.txt.gz')).split('\n');
	const count = bytes.readUInt32LE(0);
	const start = new Uint32Array(count);
	const tips = new Uint32Array(count);
	const parent = new Int32Array(count);
	const unnamed = new Uint8Array(count);
	let p = 4;
	const varint = () => {
		let v = 0;
		let shift = 0;
		for (;;) {
			const b = bytes[p++];
			v += (b & 0x7f) * 2 ** shift;
			if (b < 0x80) return v;
			shift += 7;
		}
	};
	const stack = [];
	let prev = 0;
	for (let i = 0; i < count; i++) {
		prev += varint();
		start[i] = prev;
		tips[i] = varint();
		while (stack.length && start[stack.at(-1)] + tips[stack.at(-1)] <= prev) stack.pop();
		parent[i] = stack.length ? stack.at(-1) : -1;
		stack.push(i);
		// (curated groups that are not named taxa are stored as "=Label")
		if (names[i].startsWith('=')) {
			unnamed[i] = 1;
			names[i] = names[i].slice(1);
		}
	}
	return { count, start, tips, parent, unnamed, names };
}

/** Where everything named is on one era's map: scientific name (lower case) -> [first cell, cell count]. */
function placesOn(dir) {
	const meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'));
	const clades = readClades(dir);
	const places = new Map();
	for (let i = 0; i < clades.count; i++) {
		if (!clades.unnamed[i] && !places.has(clades.names[i].toLowerCase())) places.set(clades.names[i].toLowerCase(), [clades.start[i], clades.tips[i]]);
	}
	// Species, in map order. A line "~epithet" is in the genus of its deepest named group.
	let k = 0; // the deepest group holding the current species, walked forward with it
	const deepest = (rank) => {
		while (k + 1 < clades.count && clades.start[k + 1] <= rank) k++;
		let i = k;
		while (i >= 0 && (clades.start[i] + clades.tips[i] <= rank || clades.unnamed[i])) i = clades.parent[i];
		return i;
	};
	const chunks = Math.ceil(meta.species / meta.speciesChunk);
	for (let c = 0; c < chunks; c++) {
		const lines = gunzipText(join(dir, 'species', `${c}.txt.gz`)).split('\n');
		lines.forEach((line, j) => {
			if (!line) return;
			const rank = c * meta.speciesChunk + j;
			let name = line;
			if (line.startsWith('~')) {
				const g = deepest(rank);
				name = g >= 0 ? `${clades.names[g]} ${line.slice(1)}` : line.slice(1);
			}
			const key = name.toLowerCase();
			if (!places.has(key)) places.set(key, [rank, 1]);
		});
	}
	// Scientific names they used to go by (marked "=" in the everyday names).
	const commonDir = join(dir, 'common');
	if (existsSync(commonDir)) {
		for (const file of readdirSync(commonDir)) {
			for (const [s, n, , , ...names] of JSON.parse(gunzipText(join(commonDir, file)))) {
				for (const name of names) {
					if (!name.startsWith('=')) continue;
					const key = name.slice(1).toLowerCase();
					if (!places.has(key)) places.set(key, [s, n]);
				}
			}
		}
	}
	return places;
}

const facts = readFacts();
const now = new Map();
for (const era of ERAS) {
	const dir = join(ROOT, 'public/tol', eraDataDir(era.id));
	if (!existsSync(join(dir, 'meta.json'))) {
		console.warn(`[${era.id}] not baked: no facts.json`);
		continue;
	}
	const places = placesOn(dir);
	const out = [];
	const missing = [];
	for (const f of facts) {
		const here = places.get(f.sci.toLowerCase());
		const video = f.video ? { video: f.video, videoBy: f.videoBy } : {};
		if (era.id === 'now') {
			if (!here) throw new Error(`fun-facts.txt: "${f.sci}" is not on today's map`);
			now.set(f.sci, here);
		}
		if (here) out.push({ title: f.title, sci: f.sci, fact: f.fact, s: here[0], n: here[1], ...video });
		else {
			missing.push(f.sci);
			const [s, n] = now.get(f.sci);
			out.push({ title: f.title, sci: f.sci, fact: f.fact, s, n, era: 'now', ...video });
		}
	}
	writeFileSync(join(dir, 'facts.json'), JSON.stringify(out));
	console.log(`[${era.id}] facts.json: ${out.length - missing.length} of ${out.length} on this map${missing.length ? ` (not: ${missing.join(', ')})` : ''}`);
}
