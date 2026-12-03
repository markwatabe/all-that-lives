// Step 3 of the pipeline: download the chosen photos, crop them, and pack them
// for the page.
//
//   node --max-old-space-size=8192 scripts/fetch-images.mjs [--long-tail]
//
// Curated groups (curated.txt + picks.txt) get a large "hero" crop and a slot
// in the thumbnail atlas. The largest of them are pictured not by their own
// photo but by a collage of close-ups from the photos of the groups inside
// them (lib/collage.mjs, details.txt). With --long-tail, every other sizeable named taxon
// that has a lead image on Wikidata gets a small tile of its own, so that
// photos keep appearing as you zoom in. The page never waits on Wikimedia for
// a photo on the map: every one is served from our own storage bucket.
//
// Output: hero/*.webp, atlas-N.webp and t/<ott id>.webp under
// scripts/bucket/tol/img (the local mirror of the bucket: not in
// git, pushed with upload.mjs), and scripts/images.json (atlas
// layout plus source, author and licence of every photo; build-atlas.mjs turns
// it into what the page loads).

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { CACHE_DIR, fetchRendition, imageInfo, licenseOk, originalUploaders, thumbUrl } from './lib/commons.mjs';
import { indexTree, resolveCurated } from './lib/curated.mjs';
import { autoPick, loadPicks, savePicks, squareCrop } from './lib/picks.mjs';
import { loadTree } from './lib/tree.mjs';
import { chosenDetail, closeUp, loadDetails, planCollages, rosette } from './lib/collage.mjs';
import { loadSkips, selectLongTail, usableFileName } from './lib/longtail.mjs';
import { isDrawing, looksLike, tileOf } from './lib/looks.mjs';
import { IMG_DIR as IMG } from './lib/paths.mjs';

const HERO = 384;
const CELL = 128;
const GUTTER = 4;
const PAGE = 2048;
const PITCH = CELL + 2 * GUTTER;
const PER_PAGE = Math.floor(PAGE / PITCH) ** 2;
const TILE = 160; // long-tail tiles: their discs top out at about 100 CSS pixels across
const TILE_SOURCE = 330; // one of Wikimedia's standard thumbnail widths
const TILE_RECIPE = 2; // raise when the way a tile is cut from its source changes: every tile is then remade
const MAX_EXTRAS = 3; // up to 3 secondary photos after the cover photo (4 total)
const LONG_TAIL = process.argv.includes('--long-tail');

const NON_ORGANISM_TITLE = new RegExp(
	[
		'\\b(nebula|galaxy|constellation|astronom\\w*|star cluster|supernova)\\b',
		'\\b(cooked|roasted|grilled|fried|boiled|soup|salad|recipe|cuisine|restaurant|menu|supermarket|seafood market|fish market)\\b',
		'\\b(heap of|on a plate|plate of|lobster traps?|crab traps?)\\b',
		'\\b(statue|sculpture|coin|postage stamp|coat of arms|flag of|monument)\\b',
		'\\b(catamaran|pirogue|sailboat|building|street|plaza|cathedral|mosque|church|temple|theatre|theater)\\b',
		'\\b(complete aquarium|goldfish varieties|morphology of|life cycle of|anatomy of)\\b',
	].join('|'),
	'i',
);

const acceptableExtra = (c, minSide = 160) =>
	c &&
	/^image\/(jpeg|png|tiff|webp)$/.test(c.mime) &&
	Math.min(c.width, c.height) >= minSide &&
	c.width / c.height > 0.5 &&
	c.width / c.height < 2.4 &&
	licenseOk(c);

const ROOT = new URL('../', import.meta.url).pathname;
const MANIFEST = join(ROOT, 'scripts/images.json');
const TILES = join(IMG, 't');
mkdirSync(join(IMG, 'hero'), { recursive: true });
mkdirSync(TILES, { recursive: true });
/** The last run's manifest: tells us which tiles are already up to date. */
const previous = existsSync(MANIFEST) ? JSON.parse(readFileSync(MANIFEST, 'utf8')).images || {} : {};
const slug = (key) => key.toLowerCase().replace(/[^a-z0-9]+/g, '-');
const cleanArtist = (s) => {
	const t = (s || '').replace(/\s+/g, ' ').trim();
	return t.length > 90 ? t.slice(0, 87) + '…' : t;
};
const credit = (info) => ({
	title: info.title,
	artist: cleanArtist(info.artist) || cleanArtist(info.credit),
	license: info.license,
	licenseUrl: info.licenseUrl,
	page: info.page,
	thumb: thumbUrl(info, 500),
});

const tree = loadTree();
const index = indexTree(tree);
const curated = resolveCurated(tree, index);
const candidates = JSON.parse(readFileSync(join(CACHE_DIR, 'candidates.json'), 'utf8'));
const picks = loadPicks();
const { skip, keep: keepAnyway } = loadSkips();
const looksPath = join(CACHE_DIR, 'looks.json');
const looks = existsSync(looksPath) ? JSON.parse(readFileSync(looksPath, 'utf8')) : {};
const drawn = (title) => !!looks[title] && isDrawing(looks[title]) && !keepAnyway.has(title);
const extraTitleOk = (title) => usableFileName(title) && !NON_ORGANISM_TITLE.test(title.replaceAll('_', ' ')) && !skip.has(title);

/** Recover multi-image Wikidata P18 entries from cached SPARQL responses when wikidata-extra-images.json is absent. */
async function loadWikidataExtras() {
	const extraPath = join(CACHE_DIR, 'wikidata-extra-images.json');
	if (existsSync(extraPath)) return JSON.parse(readFileSync(extraPath, 'utf8'));
	const leadPath = join(CACHE_DIR, 'wikidata-images.json');
	const lead = existsSync(leadPath) ? JSON.parse(readFileSync(leadPath, 'utf8')) : {};
	const apiDir = join(CACHE_DIR, 'api');
	if (!existsSync(apiDir)) return {};
	const byOtt = new Map();
	for (const f of readdirSync(apiDir)) {
		if (!f.endsWith('.json')) continue;
		const txt = readFileSync(join(apiDir, f), 'utf8');
		if (!txt.includes('"results"')) continue;
		let data;
		try {
			data = JSON.parse(txt);
		} catch {
			continue;
		}
		if (!data.results?.bindings) continue;
		for (const b of data.results.bindings) {
			if (!b.ott || !b.img) continue;
			const ott = Number(b.ott.value);
			const title = 'File:' + decodeURIComponent(b.img.value.split('/Special:FilePath/')[1]).replaceAll('_', ' ');
			let list = byOtt.get(ott);
			if (!list) byOtt.set(ott, (list = []));
			if (list.length < 4 && !list.includes(title)) list.push(title);
		}
	}
	const knownByTitle = new Map();
	for (const im of Object.values(lead)) knownByTitle.set(im.title, im);
	for (const entry of Object.values(candidates)) {
		for (const im of entry.list) knownByTitle.set(im.title, im);
	}
	const missingTitles = [];
	for (const [ott, list] of byOtt) {
		const coverTitle = lead[ott]?.title;
		for (const t of list) {
			if (t === coverTitle || knownByTitle.has(t)) continue;
			missingTitles.push(t);
		}
	}
	if (missingTitles.length) {
		const unique = [...new Set(missingTitles)];
		console.log(`looking up ${unique.length} secondary Wikidata images`);
		const extraInfo = await imageInfo(unique);
		for (const [t, im] of extraInfo) knownByTitle.set(t, im);
	}
	const out = {};
	for (const [ott, list] of byOtt) {
		const coverTitle = lead[ott]?.title;
		const extras = [];
		for (const t of list) {
			if (t === coverTitle) continue;
			const im = knownByTitle.get(t);
			if (acceptableExtra(im, 160)) extras.push(im);
		}
		if (extras.length) out[ott] = extras.slice(0, MAX_EXTRAS);
	}
	writeFileSync(extraPath, JSON.stringify(out));
	console.log(`wikidata extras: ${Object.keys(out).length} taxa with secondary images`);
	return out;
}

const wdExtra = await loadWikidataExtras();

// ───────────────────────── curated photos ─────────────────────────
const jobs = [];
const needInfo = [];
for (const c of curated) {
	const entry = candidates[c.spec];
	let pick = picks.get(c.spec);
	if (!pick) {
		const file = autoPick(entry);
		if (!file) {
			console.warn(`no photo for ${c.spec} (${c.label})`);
			continue;
		}
		pick = { file, crop: null, photos: [{ file, crop: null }] };
		picks.set(c.spec, pick);
	}
	const info = entry?.list.find((x) => x.title === pick.file);
	if (!info) needInfo.push(pick.file);
	for (const extra of pick.photos?.slice(1) || []) {
		if (!entry?.list.some((x) => x.title === extra.file)) needInfo.push(extra.file);
	}
	jobs.push({ c, pick, info });
}
const extraInfoMap = needInfo.length ? await imageInfo(needInfo) : new Map();
if (needInfo.length) {
	console.log(`looking up ${needInfo.length} hand-picked files`);
	for (const j of jobs) {
		if (j.info) continue;
		j.info = extraInfoMap.get(j.pick.file);
		if (!j.info) console.warn(`Commons has no file "${j.pick.file}" (${j.c.spec})`);
		else if (!licenseOk(j.info)) console.warn(`"${j.pick.file}" is ${j.info.license || 'unlicensed'}: skipped (${j.c.spec})`);
	}
}
savePicks(picks, curated.map((c) => c.spec));

const images = {};
const tiles = []; // { key, buf, order }
const keepHero = new Set();
let done = 0;
for (const j of jobs) {
	if (!j.info || !licenseOk(j.info)) continue;
	const key = j.c.spec;
	const s = slug(key);
	if (keepHero.has(`${s}.webp`)) throw new Error(`File name clash for ${key}`);
	try {
		const zoomed = j.pick.crop && j.pick.crop[2] < 0.7;
		const file = await fetchRendition(j.info.title, zoomed ? 1920 : 960, j.info);
		await (await squareCrop(file, HERO, j.pick.crop)).webp({ quality: 80, effort: 5 }).toFile(join(IMG, 'hero', `${s}.webp`));
		keepHero.add(`${s}.webp`);
		const buf = await (await squareCrop(file, CELL, j.pick.crop)).png().toBuffer();
		tiles.push({ key, buf, order: -j.c.tips });
		images[key] = { hero: true, credit: credit(j.info) };

		// Secondary curated photos (cover remains photos[0] above)
		const seenTitles = new Set([j.info.title]);
		const pool = [];
		const entry = candidates[key];
		const manualExtras = j.pick.photos?.slice(1) || [];
		for (const item of manualExtras) {
			if (seenTitles.has(item.file)) continue;
			const info = entry?.list.find((x) => x.title === item.file) ?? extraInfoMap.get(item.file);
			if (info && licenseOk(info)) {
				seenTitles.add(info.title);
				pool.push({ info, crop: item.crop, manual: true });
			}
		}
		if (!manualExtras.length) {
			for (const info of [...(entry?.list || []), ...(wdExtra[j.c.ott] || [])]) {
				if (seenTitles.has(info.title)) continue;
				if (!acceptableExtra(info, 400) || !extraTitleOk(info.title)) continue;
				seenTitles.add(info.title);
				pool.push({ info, crop: null, manual: false });
			}
		}
		const more = [];
		for (const cand of pool) {
			if (more.length >= MAX_EXTRAS) break;
			try {
				const candZoomed = cand.crop && cand.crop[2] < 0.7;
				const candFile = await fetchRendition(cand.info.title, candZoomed ? 1920 : 960, cand.info);
				if (!cand.manual) {
					looks[cand.info.title] ??= await looksLike(candFile);
					if (drawn(cand.info.title)) continue;
				}
				const idx = more.length + 1;
				const filename = `${s}-${idx}.webp`;
				await (await squareCrop(candFile, HERO, cand.crop)).webp({ quality: 80, effort: 5 }).toFile(join(IMG, 'hero', filename));
				keepHero.add(filename);
				more.push({ local: `hero/${filename}`, credit: credit(cand.info), manual: cand.manual || undefined });
			} catch {
				// skip flaky/unusable secondary image
			}
		}
		if (more.length) images[key].more = more;
	} catch (err) {
		console.warn(`failed ${key}: ${err.message}`);
	}
	if (++done % 40 === 0) console.log(`  curated ${done}/${jobs.length}`);
}

// ───────────────────────── collages ─────────────────────────
// The largest groups are pictured by a collage: close-ups from the photos of
// the groups inside them, set in a rosette (lib/collage.mjs). It takes the
// place of the single photo such a group was given above. That photo is still
// wanted: it is the group's own piece of the collage of the group around it,
// and we keep it as `<slug>-own.webp` so its card can still show it as slide 1+.
{
	const jobOf = new Map(jobs.filter((j) => images[j.c.spec]).map((j) => [j.c.spec, j]));
	const details = loadDetails();
	const plan = planCollages(curated, tree, (spec) => jobOf.has(spec));
	const guessed = new Set();
	let made = 0;
	for (const [key, parts] of plan) {
		if (!jobOf.has(key)) continue;
		try {
			const pieces = [];
			for (const spec of parts) {
				const j = jobOf.get(spec);
				const crop = chosenDetail(details, spec, j.pick.file);
				if (!crop) guessed.add(spec);
				// (a close-up needs more of the photo than its portrait did)
				pieces.push(await closeUp(await fetchRendition(j.info.title, 1920, j.info), crop));
			}
			const s = slug(key);
			const ownFile = `${s}-own.webp`;
			copyFileSync(join(IMG, 'hero', `${s}.webp`), join(IMG, 'hero', ownFile));
			keepHero.add(ownFile);
			// drawn at twice the size and scaled down, so that the pieces meet cleanly
			const picture = await rosette(pieces, HERO * 2);
			const hero = await sharp(picture).resize(HERO, HERO).webp({ quality: 80, effort: 5 }).toBuffer();
			const thumb = await sharp(picture).resize(CELL, CELL).png().toBuffer();
			writeFileSync(join(IMG, 'hero', `${s}.webp`), hero);
			tiles.find((t) => t.key === key).buf = thumb;
			images[key].collage = parts;
			images[key].more = [{ local: `hero/${ownFile}`, credit: images[key].credit, manual: true }, ...(images[key].more || [])];
			made++;
		} catch (err) {
			console.warn(`no collage for ${key} (it keeps its own photo): ${err.message}`);
		}
	}
	console.log(`collages: ${made} of the largest groups are pictured by close-ups from the groups inside them`);
	if (guessed.size) console.log(`  close-ups found automatically, not chosen (look them over with sheets.mjs collage): ${[...guessed].join(', ')}`);
}

// Drop hero files left over from groups that are no longer curated or extras that changed.
for (const f of readdirSync(join(IMG, 'hero'))) {
	if (!keepHero.has(f)) rmSync(join(IMG, 'hero', f));
}
const curatedCount = tiles.length;
const curatedExtraCount = Object.values(images).reduce((sum, im) => sum + (im.more?.length || 0), 0);
console.log(`curated photos: ${curatedCount} covers, ${curatedExtraCount} additional photos`);

// ───────────────────────── long tail ─────────────────────────
if (LONG_TAIL) {
	const leadPath = join(CACHE_DIR, 'wikidata-images.json');
	const wdPath = join(CACHE_DIR, 'wikidata.json');
	if (!existsSync(leadPath)) throw new Error('Run find-images.mjs first (no wikidata-images.json)');
	const lead = JSON.parse(readFileSync(leadPath, 'utf8'));
	const wd = JSON.parse(readFileSync(wdPath, 'utf8'));
	// What each source looks like (lib/looks.mjs), remembered between runs: the
	// obvious line drawings are left out without anyone having to look at them.
	const unfetched = new Set();
	const usable = (ott) => {
		const x = lead[ott];
		return !!x && usableFileName(x.title) && !skip.has(x.title) && !unfetched.has(x.title) && !drawn(x.title);
	};
	// Leaving a photo out can let a neighbouring group in, so choose, fetch and
	// look until a pass changes nothing. Wikimedia throttles scripts that fetch
	// thumbnails in bulk: they come down one at a time (kept in .cache/img), and
	// the first run takes a while.
	let accepted = [];
	for (let pass = 1; ; pass++) {
		accepted = selectLongTail(tree, curated, usable).map((a) => ({ ...a, info: lead[a.ott] }));
		let looked = 0;
		let dropped = 0;
		for (const a of accepted) {
			const title = a.info.title;
			if (looks[title]) continue;
			try {
				looks[title] = await looksLike(await fetchRendition(title, TILE_SOURCE, a.info));
				if (drawn(title)) dropped++;
			} catch (err) {
				unfetched.add(title);
				dropped++;
				console.warn(`  no photo for ott${a.ott} (${tree.label(a.id).name}): ${err.message}`);
			}
			if (++looked % 250 === 0) {
				console.log(`  fetched ${looked} new sources`);
				writeFileSync(looksPath, JSON.stringify(looks));
			}
		}
		writeFileSync(looksPath, JSON.stringify(looks));
		console.log(`long tail, pass ${pass}: ${accepted.length} taxa; ${looked} new sources, ${dropped} of them left out`);
		if (!dropped) break;
	}
	const autoRejected = [...new Set(Object.values(lead).map((x) => x.title))].filter(drawn).sort();
	writeFileSync(join(CACHE_DIR, 'auto-rejected.txt'), autoRejected.join('\n') + '\n');
	console.log(`long tail: ${accepted.length} taxa with a usable Wikidata lead image (${skip.size} images set aside by hand, ${autoRejected.length} as line drawings by lib/looks.mjs)`);

	const keep = new Set();
	let made = 0;
	let extraMade = 0;
	let extraTotal = 0;
	for (const a of accepted) {
		const info = a.info;
		const key = `ott${a.ott}`;
		const out = join(TILES, `${a.ott}.webp`);
		const was = previous[key];
		if (!existsSync(out) || was?.credit?.title !== info.title || was?.tile !== TILE_RECIPE) {
			const file = await fetchRendition(info.title, TILE_SOURCE, info); // (already in the cache)
			await (await tileOf(file, TILE, looks[info.title])).webp({ quality: 80, effort: 5 }).toFile(out);
			if (++made % 500 === 0) console.log(`  made ${made} tiles`);
		}
		keep.add(`${a.ott}.webp`);

		// Secondary Wikidata P18 tiles for this taxon (cover stays t/<ott>.webp)
		const more = [];
		const extraCandidates = (wdExtra[a.ott] || []).filter((ex) => ex.title !== info.title && extraTitleOk(ex.title));
		for (const ex of extraCandidates) {
			if (more.length >= MAX_EXTRAS) break;
			try {
				const exFile = await fetchRendition(ex.title, TILE_SOURCE, ex);
				if (!looks[ex.title]) {
					looks[ex.title] = await looksLike(exFile);
				}
				if (drawn(ex.title)) continue;
				const idx = more.length + 1;
				const filename = `${a.ott}-${idx}.webp`;
				const exOut = join(TILES, filename);
				const prevEx = was?.more?.[idx - 1];
				if (!existsSync(exOut) || prevEx?.credit?.title !== ex.title || was?.tile !== TILE_RECIPE) {
					await (await tileOf(exFile, TILE, looks[ex.title])).webp({ quality: 80, effort: 5 }).toFile(exOut);
					extraMade++;
				}
				keep.add(filename);
				more.push({ local: `t/${filename}`, credit: credit(ex) });
				extraTotal++;
			} catch {
				// skip unavailable secondary Wikidata image
			}
		}

		const rec = wd[a.ott] || {};
		const sci = tree.label(a.id).name;
		// Wikidata's English label is often the everyday name; skip it when it only
		// repeats the scientific name or is missing (the service then returns the id).
		const wdLabel = rec.label && !/^Q\d+$/.test(rec.label) && rec.label.toLowerCase() !== sci.toLowerCase() ? rec.label : null;
		const common = rec.common || wdLabel;
		images[key] = {
			tile: TILE_RECIPE,
			label: common ? common[0].toUpperCase() + common.slice(1) : undefined,
			credit: credit(info),
			...(more.length ? { more } : {}),
		};
	}
	writeFileSync(looksPath, JSON.stringify(looks));
	for (const f of readdirSync(TILES)) if (!keep.has(f)) rmSync(join(TILES, f));
	console.log(`long-tail tiles: ${keep.size} (${made} cover + ${extraMade} extra made/remade, ${extraTotal} extra total, ${unfetched.size} could not be fetched)`);
} else {
	for (const f of readdirSync(TILES)) rmSync(join(TILES, f));
}

// ───────────────────────── missing authors ─────────────────────────
// Some files have no author in their metadata. Credit whoever first uploaded
// them, and say so, rather than leaving the name blank.
{
	const allCredits = [];
	for (const im of Object.values(images)) {
		if (im.credit && !im.credit.artist) allCredits.push(im.credit);
		for (const sub of im.more || []) {
			if (sub.credit && !sub.credit.artist) allCredits.push(sub.credit);
		}
	}
	if (allCredits.length) {
		const who = await originalUploaders(allCredits.map((c) => c.title));
		let fixed = 0;
		for (const c of allCredits) {
			const user = who.get(c.title);
			if (!user) continue;
			c.artist = `uploaded by ${user}`;
			fixed++;
		}
		console.log(`authors: ${allCredits.length} photos had none recorded; ${fixed} now credit their uploader`);
	}
}

// ───────────────────────── atlas pages ─────────────────────────
// Biggest groups first, so the first page covers what the opening view shows.
const placed = tiles
	.sort((a, b) => a.order - b.order)
	.map((t, i) => ({ ...t, page: Math.floor(i / PER_PAGE), slot: i % PER_PAGE }));
const pageCount = placed.length ? Math.max(...placed.map((p) => p.page)) + 1 : 0;
for (const f of readdirSync(IMG)) if (/^atlas-\d+\.webp$/.test(f)) rmSync(join(IMG, f));
const perRow = Math.floor(PAGE / PITCH);
let atlasBytes = 0;
for (let p = 0; p < pageCount; p++) {
	const comp = [];
	for (const t of placed.filter((x) => x.page === p)) {
		// Repeat the edge pixels into the gutter so mip-mapping never bleeds a neighbour in.
		const tile = await sharp(t.buf)
			.extend({ top: GUTTER, bottom: GUTTER, left: GUTTER, right: GUTTER, extendWith: 'copy' })
			.png()
			.toBuffer();
		comp.push({ input: tile, left: (t.slot % perRow) * PITCH, top: Math.floor(t.slot / perRow) * PITCH });
		images[t.key].atlas = p;
		images[t.key].slot = t.slot;
	}
	const out = join(IMG, `atlas-${p}.webp`);
	const info = await sharp({ create: { width: PAGE, height: PAGE, channels: 3, background: '#10141d' } })
		.composite(comp)
		.webp({ quality: 80, effort: 5 })
		.toFile(out);
	atlasBytes += info.size;
}
writeFileSync(MANIFEST, JSON.stringify({ cell: CELL, gutter: GUTTER, pageSize: PAGE, pages: pageCount, images }, null, '\t') + '\n');
console.log(
	`wrote ${Object.keys(images).length} photos: ${curatedCount} curated (${pageCount} atlas pages, ${(atlasBytes / 1048576).toFixed(1)} MB) and ${Object.keys(images).length - curatedCount} long-tail tiles. Now run build-atlas.mjs.`,
);
