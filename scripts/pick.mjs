// Record photo choices in picks.txt (first photo is the cover photo).
//
//   node scripts/pick.mjs Aves=3 Fungi=0@0.5,0.4,0.8 "Bacteria=File:EscherichiaColi NIAID.jpg"
//   node scripts/pick.mjs Aves=0,2,3 "Aves+=File:Another.jpg"
//
// Each argument is <node>=<choice>[@fx,fy,zoom] (or semicolon-separated choices,
// or comma-separated candidate numbers) where each choice is a candidate number
// from a `sheets.mjs cand` sheet or any Commons file title.
// "<node>+=<choice>" appends an additional photo after the cover photo.
// "<node>=" on its own forgets the choice (back to the automatic pick).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CACHE_DIR } from './lib/commons.mjs';
import { parseCurated } from './lib/curated.mjs';
import { loadPicks, savePicks } from './lib/picks.mjs';

const candidates = JSON.parse(readFileSync(join(CACHE_DIR, 'candidates.json'), 'utf8'));
const curated = parseCurated();
const specs = new Set(curated.map((c) => c.spec));
const picks = loadPicks();

function resolveItem(spec, raw, existingCover) {
	let choice = raw.trim();
	let crop = null;
	const at = choice.lastIndexOf('@');
	if (at >= 0 && /^[\d.,]+$/.test(choice.slice(at + 1))) {
		crop = choice.slice(at + 1).split(',').map(Number);
		if (crop.length !== 3 || crop.some((v) => !Number.isFinite(v))) throw new Error(`Bad crop in "${raw}" (want fx,fy,zoom)`);
		choice = choice.slice(0, at).trim();
	}
	let file;
	if (/^\d+$/.test(choice)) {
		file = candidates[spec]?.list[Number(choice)]?.title;
		if (!file) throw new Error(`${spec} has no candidate #${choice}`);
	} else if (choice) {
		file = choice.startsWith('File:') ? choice : `File:${choice}`;
	} else {
		file = existingCover ?? candidates[spec]?.list[0]?.title;
		if (!file) throw new Error(`${spec} has no photo to crop`);
	}
	return { file, crop };
}

for (const arg of process.argv.slice(2)) {
	const append = arg.includes('+=');
	const eq = arg.indexOf(append ? '+=' : '=');
	if (eq < 0) throw new Error(`Expected <node>=<choice> or <node>+=<choice>, got "${arg}"`);
	const spec = arg.slice(0, eq);
	if (!specs.has(spec)) throw new Error(`"${spec}" is not in curated.txt`);
	const rhs = arg.slice(eq + (append ? 2 : 1)).trim();
	if (!rhs) {
		if (append) throw new Error(`Expected photo after += in "${arg}"`);
		picks.delete(spec);
		console.log(`${spec}: back to automatic`);
		continue;
	}
	const existing = picks.get(spec);
	const parts = /^\d+(?:@[\d.,]+)?(?:\s*,\s*\d+(?:@[\d.,]+)?)+$/.test(rhs)
		? rhs.split(',').map((s) => s.trim())
		: rhs.split(/\s*;\s*(?=File:|\d)/).map((s) => s.trim()).filter(Boolean);
	const items = parts.map((p) => resolveItem(spec, p, existing?.file));
	let photos;
	if (append) {
		const base = existing?.photos?.length
			? [...existing.photos]
			: existing?.file
				? [{ file: existing.file, crop: existing.crop }]
				: candidates[spec]?.list?.[0]?.title
					? [{ file: candidates[spec].list[0].title, crop: null }]
					: [];
		for (const item of items) {
			if (!base.some((x) => x.file === item.file)) base.push(item);
		}
		photos = base;
	} else {
		photos = items;
	}
	picks.set(spec, { file: photos[0].file, crop: photos[0].crop, photos });
	console.log(`${spec}: ${photos.map((x) => `${x.file}${x.crop ? `@${x.crop.join(',')}` : ''}`).join(' ; ')}`);
}
savePicks(picks, curated.map((c) => c.spec));
