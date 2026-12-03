// Step 3e of the pipeline: photos for the maps of the past.
//
//   node --max-old-space-size=8192 scripts/fetch-fossil-photos.mjs
//
// The photos of steps 1-3 are of living things. On the maps of the past most
// species and groups are known only from fossils, so for each of those (every
// named group or species on a map of the past whose species are all extinct)
// this asks the English Wikipedia for the lead image of its article: a fossil,
// a skeleton or a reconstruction. Wikipedia only offers freely licensed lead
// images here; each is checked against licenseOk all the same, and drawings
// of no use as a portrait (maps, diagrams, silhouettes) are left out.
//
// Writes scripts/fossil-photos.json: for each taxon name, its article's title
// (an everyday name, when that is what Wikipedia files it under), the Commons file, a
// 250 px rendition served by Wikimedia (the page loads it from there), its size,
// and its author and licence. build-atlas.mjs makes photo discs of them.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { imageInfo, licenseOk, thumbUrl, wikipediaApi } from './lib/commons.mjs';
import { loadLife, treeAt } from './lib/time.mjs';
import { ERAS } from '../src/atlas/shared/eras.js';

const ROOT = new URL('../', import.meta.url).pathname;
const OUT_PATH = join(ROOT, 'scripts/fossil-photos.json');
const IMG_MANIFEST = join(ROOT, 'scripts/images.json');
const t0 = Date.now();
const log = (msg) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);

/** Lead images that are not a picture of the creature. */
const NOT_A_PORTRAIT = /\.(svg|gif|tiff?)$|map|distribution|range|diagram|cladogram|chart|timeline|stratigraph|logo|icon|silhouette|scale|size[ _]comparison|comparison|locality|outcrop|label|drawing[ _]of[ _]the[ _]holotype/i;

const manifest = existsSync(IMG_MANIFEST) ? JSON.parse(readFileSync(IMG_MANIFEST, 'utf8')) : { images: {} };

// ── what to look for: the fossil-only groups and species of each past map
const life = loadLife({ log: () => {} });
const wanted = new Set();
for (const era of ERAS) {
	if (!(era.at > 0)) continue;
	const { tree, oldOf } = treeAt(life, era.at);
	// (a group is fossil-only when every species in it, on this map, is extinct)
	const allExtinct = new Uint8Array(tree.n).fill(1);
	for (let id = tree.n - 1; id >= 0; id--) {
		if (tree.isLeaf(id) && !life.extinct[oldOf[id]]) allExtinct[id] = 0;
		if (id > 0 && !allExtinct[id]) allExtinct[tree.parent[id]] = 0;
	}
	let n = 0;
	for (let id = 0; id < tree.n; id++) {
		if (!allExtinct[id] || tree.mrca[id]) continue;
		const l = tree.label(id);
		if (!l.name || (l.ott && manifest.images[`ott${l.ott}`])) continue;
		wanted.add(l.name);
		n++;
	}
	log(`${era.id}: ${n} fossil groups and species to picture`);
}
const names = [...wanted].sort();
log(`${names.length} names to look up on Wikipedia`);

// ── Wikipedia lead images, 50 titles a request
const fileOf = new Map(); // name -> "File:…"
const titleOf = new Map(); // name -> the article's title: often the everyday name ("Dodo", "Steller's sea cow")
for (let i = 0; i < names.length; i += 50) {
	const batch = names.slice(i, i + 50);
	const data = await wikipediaApi({ action: 'query', prop: 'pageimages', piprop: 'name', pilicense: 'free', redirects: '1', titles: batch.join('|') });
	const q = data.query ?? {};
	// Each name asked for may be normalized, then redirected, to its article;
	// several can share one (a genus and its species often do), and each gets it.
	const normalized = new Map((q.normalized ?? []).map((x) => [x.from, x.to]));
	const redirected = new Map((q.redirects ?? []).map((x) => [x.from, x.to]));
	const imageOf = new Map((q.pages ?? []).filter((p) => p.pageimage).map((p) => [p.title, p.pageimage]));
	for (const name of batch) {
		const title = normalized.get(name) ?? name;
		const article = redirected.get(title) ?? title;
		const image = imageOf.get(article);
		if (!image || NOT_A_PORTRAIT.test(image)) continue;
		fileOf.set(name, `File:${image}`);
		titleOf.set(name, article);
	}
	if ((i / 50) % 40 === 0) log(`  ${Math.min(names.length, i + 50)} of ${names.length}: ${fileOf.size} with an image`);
}

// ── licence, author and a rendition of each
const info = await imageInfo([...new Set(fileOf.values())], 250);
const photos = {};
let refused = 0;
for (const [name, file] of fileOf) {
	const im = info.get(file);
	if (!im || !licenseOk(im) || !im.width || !im.height) {
		refused++;
		continue;
	}
	photos[name] = {
		title: titleOf.get(name),
		file,
		thumb: thumbUrl(im, 250).replace(/\?utm_.*$/, ''),
		w: im.width,
		h: im.height,
		artist: im.artist || undefined,
		license: im.license,
		licenseUrl: im.licenseUrl || undefined,
		page: im.page,
	};
}
writeFileSync(OUT_PATH, JSON.stringify({ generated: new Date().toISOString().slice(0, 10), photos }, null, '\t'));
log(`wrote ${OUT_PATH}: ${Object.keys(photos).length} photos (${refused} left out for their licence or size)`);
