// Step 1 of the image pipeline: gather candidate photos.
//
//   node scripts/find-images.mjs
//
// For every curated group this searches Wikimedia Commons, preferring community
// "Featured pictures", then "Quality images", then anything freely licensed.
// It also asks Wikidata for the lead image of every sizeable named taxon, which
// becomes the fallback photo for groups nobody hand-picked.
//
// Output: .cache/candidates.json, .cache/wikidata.json and
// .cache/wikidata-images.json. The first run takes several minutes; afterwards
// only what is new is fetched.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadTree } from './lib/tree.mjs';
import { indexTree, resolveCurated } from './lib/curated.mjs';
import { CACHE_DIR, imageInfo, licenseOk, searchFiles, wikidataByOtt } from './lib/commons.mjs';
import { LONG_TAIL_MIN } from './lib/longtail.mjs';

const WANT = 8; // candidates we would like per group before we stop widening the search

/**
 * Is this file usable, given how large it will be shown? A hand-picked photo
 * is shown up to 384 px across; a long-tail tile is 160 px.
 */
const acceptable = (c, minSide = 600) =>
	c &&
	/^image\/(jpeg|png|tiff|webp)$/.test(c.mime) &&
	Math.min(c.width, c.height) >= minSide &&
	c.width / c.height > 0.5 &&
	c.width / c.height < 2.4 &&
	licenseOk(c);
const TILE_MIN_SIDE = 160;

const tree = loadTree();
const index = indexTree(tree);
const curated = resolveCurated(tree, index);
console.log(`${curated.length} curated groups resolved`);

// ---- Wikidata lead images for every sizeable named taxon (runs alongside the searches)
const longTail = [];
for (const id of tree.order) {
	if (tree.isNamed(id) && tree.tips[id] >= LONG_TAIL_MIN) longTail.push(tree.label(id).ott);
}
const inRange = new Set(longTail);
for (const c of curated) if (c.ott && !inRange.has(c.ott)) longTail.push(c.ott);
// What Wikidata said is kept per taxon, with a list of every id it has been
// asked about, so that widening the net only asks about the taxa that are new.
const answersPath = join(CACHE_DIR, 'wikidata.json');
const askedPath = join(CACHE_DIR, 'wikidata-asked.json');
const answers = existsSync(answersPath) ? JSON.parse(readFileSync(answersPath, 'utf8')) : {};
const asked = new Set(existsSync(askedPath) ? JSON.parse(readFileSync(askedPath, 'utf8')) : Object.keys(answers).map(Number));
const unasked = longTail.filter((ott) => !asked.has(ott));
console.log(`wikidata: ${longTail.length} taxa in range, ${unasked.length} not asked about before`);
const wikidataJob = wikidataByOtt(unasked, (done, total) => {
	if (done % 1500 === 0 || done === total) console.log(`  wikidata ${done}/${total}`);
}).then((fresh) => {
	for (const [ott, rec] of fresh) answers[ott] = rec;
	for (const ott of unasked) asked.add(ott);
	writeFileSync(answersPath, JSON.stringify(answers));
	writeFileSync(askedPath, JSON.stringify([...asked]));
	const wd = new Map(longTail.filter((ott) => answers[ott]).map((ott) => [ott, answers[ott]]));
	console.log(`wikidata: ${wd.size} taxa matched, ${[...wd.values()].filter((v) => v.image).length} with an image`);
	return wd;
});

// ---- Commons searches for the curated groups
const candidates = {};
const save = () => writeFileSync(join(CACHE_DIR, 'candidates.json'), JSON.stringify(candidates, null, 1));
let n = 0;
for (const c of curated) {
	const found = new Map();
	const add = (list, source) => {
		for (const x of list) if (acceptable(x) && !found.has(x.title)) found.set(x.title, { ...x, source });
	};
	// Terms may start with "quality:" or "any:" to skip the featured-picture
	// (and quality-image) pools, for groups where those only return lookalikes.
	const [, scope, terms] = /^(?:(quality|any):\s*)?(.*)$/.exec(c.terms);
	// Commons search has no real grouping: parentheses are only tolerated around
	// bare words, and silently break a query that contains a quoted phrase.
	const q = terms.includes('"') ? terms : `(${terms})`;
	if (!scope) add(await searchFiles(`incategory:"Featured pictures on Wikimedia Commons" ${q}`, 24), 'featured');
	if (scope !== 'any' && found.size < WANT) add(await searchFiles(`incategory:"Quality images" ${q}`, 24), 'quality');
	if (found.size < WANT) add(await searchFiles(`filetype:bitmap ${q}`, 24), 'search');
	candidates[c.spec] = { label: c.label, name: c.name, ott: c.ott, tips: c.tips, list: [...found.values()] };
	n++;
	if (n % 10 === 0 || n === curated.length) {
		console.log(`  searched ${n}/${curated.length} (${c.label}: ${found.size})`);
		save();
	}
}
save();

// ---- add each group's Wikidata lead image as one more candidate, and fetch
//      licence details for the long tail
const wd = await wikidataJob;
const titles = [...new Set([...wd.values()].flatMap((v) => v.images || (v.image ? [v.image] : [])).filter(Boolean))];
console.log(`fetching licence details for ${titles.length} Wikidata lead images`);
const info = await imageInfo(titles);
for (const c of curated) {
	const rec = c.ott && wd.get(c.ott);
	const candImgs = rec?.images || (rec?.image ? [rec.image] : []);
	const entry = candidates[c.spec];
	for (const t of candImgs) {
		const lead = info.get(t);
		if (acceptable(lead) && !entry.list.some((x) => x.title === lead.title)) entry.list.push({ ...lead, source: 'wikidata' });
	}
}
save();
const tail = {};
const tailExtra = {};
for (const [ott, rec] of wd) {
	const list = (rec.images || (rec.image ? [rec.image] : [])).map((t) => info.get(t)).filter((x) => acceptable(x, TILE_MIN_SIDE));
	if (list[0]) tail[ott] = list[0];
	if (list.length > 1) tailExtra[ott] = list.slice(1, 4);
}
writeFileSync(join(CACHE_DIR, 'wikidata-images.json'), JSON.stringify(tail));
writeFileSync(join(CACHE_DIR, 'wikidata-extra-images.json'), JSON.stringify(tailExtra));
console.log(`done: ${Object.keys(candidates).length} curated groups, ${Object.keys(tail).length} long-tail lead images (${Object.keys(tailExtra).length} with extra photos)`);
