// Contact sheets for reviewing photo choices by eye.
//
//   node scripts/sheets.mjs qa                 every current pick, as it will be cropped
//   node scripts/sheets.mjs cand Aves Fungi …  the candidates for specific groups
//   node scripts/sheets.mjs files "File:X.jpg"  check and preview specific Commons files
//   node scripts/sheets.mjs tail 60            a random sample of the automatic photos
//   node scripts/sheets.mjs tail all           every automatic photo, 160 to a sheet
//   node scripts/sheets.mjs tail new 30        the automatic photos made in the last 30 minutes
//   node scripts/sheets.mjs tail suspects 30   of those, only the ones that look like ink on paper
//   node scripts/sheets.mjs tail rejected      what the automatic check for line drawings left out
//   node scripts/sheets.mjs collage            every collage, beside the photos and close-ups it is made of
//   node scripts/sheets.mjs collage Insecta    the same for specific groups
//   node scripts/sheets.mjs detail Aves Fungi  photos under a grid, for choosing a close-up (details.txt)
//   node scripts/sheets.mjs detail             the same for every close-up nobody has chosen yet
//
// The "all" and "new" sheets put first, framed in orange, the photos that look
// like ink on paper (lib/looks.mjs): that is where most of the unusable ones
// are. Unusable files go in longtail-skip.txt; a good photo found among the
// rejected goes there too, under "keep".
//
// The largest groups are pictured by a collage of close-ups (lib/collage.mjs).
// The "collage" sheets name a close-up in green if it was chosen by hand and
// in orange if it was found automatically: those are worth a look, since the
// search goes wrong about one time in three. The "detail" sheets outline the
// close-up in use in the same colours, and print a line for details.txt.
//
// Sheets are written to .cache/sheets/.

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { chosenDetail, findDetail, loadDetails, rosette } from './lib/collage.mjs';
import { CACHE_DIR, fetchRendition, imageInfo, licenseOk, renditionPath } from './lib/commons.mjs';
import { isSuspect, looksLike, tileOf } from './lib/looks.mjs';
import { parseCurated } from './lib/curated.mjs';
import { IMG_DIR } from './lib/paths.mjs';
import { autoPick, loadPicks, squareCrop } from './lib/picks.mjs';

const OUT = join(CACHE_DIR, 'sheets');
mkdirSync(OUT, { recursive: true });
const candidates = JSON.parse(readFileSync(join(CACHE_DIR, 'candidates.json'), 'utf8'));
const curated = parseCurated();
const picks = loadPicks();
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Hand-picked files that no search returned are looked up together, in one API call.
let extraInfo = new Map();
async function preloadInfo(pairs) {
	const unknown = pairs.filter(([title, entry]) => title && !entry?.list.some((x) => x.title === title)).map(([title]) => title);
	if (unknown.length) extraInfo = await imageInfo(unknown);
}
function infoFor(title, entry) {
	return entry?.list.find((x) => x.title === title) ?? extraInfo.get(title);
}

async function thumb(info, size, crop) {
	const file = await fetchRendition(info.title, crop ? 960 : 330, info);
	return (await squareCrop(file, size, crop)).jpeg({ quality: 85 }).toBuffer();
}

const [mode, ...rest] = process.argv.slice(2);

if (mode === 'qa') {
	const COLS = 10;
	const ROWS = 6;
	const S = 148;
	const CW = S + 8;
	const CH = S + 34;
	// QA_FROM=120 skips groups already reviewed
	const list = curated.filter((c) => candidates[c.spec]).slice(Number(process.env.QA_FROM || 0));
	await preloadInfo(list.map((c) => [picks.get(c.spec)?.file ?? autoPick(candidates[c.spec]), candidates[c.spec]]));
	for (const f of ['qa']) rmSync(join(OUT, f), { recursive: true, force: true });
	for (let page = 0; page * COLS * ROWS < list.length; page++) {
		const slice = list.slice(page * COLS * ROWS, (page + 1) * COLS * ROWS);
		const comp = [];
		let svg = '';
		await Promise.all(
			slice.map(async (c, i) => {
				const x = (i % COLS) * CW + 4;
				const y = Math.floor(i / COLS) * CH + 4;
				const pick = picks.get(c.spec);
				const title = pick?.file ?? autoPick(candidates[c.spec]);
				svg += `<text x="${x + S / 2}" y="${y + S + 13}" font-size="11.5" fill="#fff" text-anchor="middle" font-family="Helvetica">${esc(c.label.slice(0, 25))}</text>`;
				svg += `<text x="${x + S / 2}" y="${y + S + 26}" font-size="10" fill="${pick ? '#8fd18f' : '#aab'}" text-anchor="middle" font-family="Helvetica">${esc(c.spec.slice(0, 22))}</text>`;
				if (!title) {
					svg += `<rect x="${x}" y="${y}" width="${S}" height="${S}" fill="#402"/><text x="${x + S / 2}" y="${y + S / 2}" font-size="14" fill="#f88" text-anchor="middle" font-family="Helvetica">NONE</text>`;
					return;
				}
				try {
					const info = infoFor(title, candidates[c.spec]);
					if (!info) throw new Error(`no such file on Commons: ${title}`);
					const buf = await thumb(info, S, pick?.crop ?? null);
					const mask = Buffer.from(`<svg width="${S}" height="${S}"><circle cx="${S / 2}" cy="${S / 2}" r="${S / 2}" fill="#fff"/></svg>`);
					const round = await sharp(buf).composite([{ input: mask, blend: 'dest-in' }]).png().toBuffer();
					comp.push({ input: round, left: x, top: y });
				} catch (err) {
					svg += `<text x="${x + S / 2}" y="${y + S / 2}" font-size="12" fill="#f88" text-anchor="middle" font-family="Helvetica">ERR</text>`;
					console.warn(c.spec, err.message);
				}
			}),
		);
		const Wd = COLS * CW;
		const Ht = ROWS * CH;
		comp.push({ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${Wd}" height="${Ht}">${svg}</svg>`), left: 0, top: 0 });
		const file = join(OUT, `qa-${page}.jpg`);
		await sharp({ create: { width: Wd, height: Ht, channels: 3, background: '#161b26' } }).composite(comp).jpeg({ quality: 88 }).toFile(file);
		console.log(file);
	}
} else if (mode === 'cand') {
	const PER_ROW = 9;
	const ROWS = 5;
	const S = 150;
	const LW = 196;
	const specs = rest.filter((s) => candidates[s]);
	const missing = rest.filter((s) => !candidates[s]);
	if (missing.length) console.warn('no candidates for:', missing.join(', '));
	const tag = process.env.SHEET_TAG || 'cand';
	for (let page = 0; page * ROWS < specs.length; page++) {
		const slice = specs.slice(page * ROWS, (page + 1) * ROWS);
		const comp = [];
		let svg = '';
		await Promise.all(
			slice.map(async (spec, r) => {
				const entry = candidates[spec];
				const y = r * (S + 22) + 4;
				const cur = picks.get(spec)?.file ?? autoPick(entry);
				svg += `<text x="6" y="${y + 20}" font-size="15" fill="#fff" font-family="Helvetica" font-weight="bold">${esc(entry.label.slice(0, 24))}</text>`;
				svg += `<text x="6" y="${y + 40}" font-size="12" fill="#aab" font-family="Helvetica">${esc(spec.slice(0, 26))}</text>`;
				svg += `<text x="6" y="${y + 58}" font-size="12" fill="#aab" font-family="Helvetica">${entry.list.length} candidates</text>`;
				await Promise.all(
					entry.list.slice(0, PER_ROW).map(async (info, i) => {
						const x = LW + i * (S + 6);
						try {
							comp.push({ input: await thumb(info, S, null), left: x, top: y });
						} catch (err) {
							console.warn(spec, i, err.message);
						}
						const mark = info.title === cur ? '#8fd18f' : '#fff';
						svg += `<rect x="${x}" y="${y}" width="34" height="20" fill="#000" fill-opacity="0.7"/><text x="${x + 4}" y="${y + 15}" font-size="13" fill="${mark}" font-family="Helvetica" font-weight="bold">${i}${info.source[0].toUpperCase()}</text>`;
						svg += `<text x="${x + 2}" y="${y + S + 12}" font-size="9.5" fill="#99a" font-family="Helvetica">${esc(info.title.slice(5, 33))}</text>`;
					}),
				);
			}),
		);
		const Wd = LW + PER_ROW * (S + 6);
		const Ht = slice.length * (S + 22) + 8;
		comp.push({ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${Wd}" height="${Ht}">${svg}</svg>`), left: 0, top: 0 });
		const file = join(OUT, `${tag}-${page}.jpg`);
		await sharp({ create: { width: Wd, height: Ht, channels: 3, background: '#161b26' } }).composite(comp).jpeg({ quality: 88 }).toFile(file);
		console.log(file, slice.join(' '));
	}
} else if (mode === 'files') {
	// Any Commons files by title: checks that they exist and are freely licensed,
	// and lays them out for a look before hand-picking one with pick.mjs.
	const titles = rest.map((t) => (t.startsWith('File:') ? t : `File:${t}`));
	const info = await imageInfo(titles);
	const ok = [];
	for (const t of titles) {
		const i = info.get(t);
		if (!i) console.log(`  missing     ${t}`);
		else if (!licenseOk(i)) console.log(`  not free    ${t} (${i.license || 'no licence'})`);
		else ok.push(i);
	}
	const COLS = 8;
	const S = 180;
	const CW = S + 8;
	const CH = S + 36;
	const comp = [];
	let svg = '';
	for (const [i, im] of ok.entries()) {
		const x = (i % COLS) * CW + 4;
		const y = Math.floor(i / COLS) * CH + 4;
		svg += `<text x="${x + 2}" y="${y + S + 13}" font-size="10.5" fill="#fff" font-family="Helvetica">${esc(im.title.slice(5, 39))}</text>`;
		svg += `<text x="${x + 2}" y="${y + S + 27}" font-size="10" fill="#aab" font-family="Helvetica">${esc(`${im.license} · ${im.width}x${im.height}`)}</text>`;
		try {
			comp.push({ input: await thumb(im, S, null), left: x, top: y });
		} catch (err) {
			console.warn(im.title, err.message);
		}
	}
	const Wd = COLS * CW;
	const Ht = Math.max(1, Math.ceil(ok.length / COLS)) * CH;
	comp.push({ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${Wd}" height="${Ht}">${svg}</svg>`), left: 0, top: 0 });
	const file = join(OUT, `${process.env.SHEET_TAG || 'files'}.jpg`);
	await sharp({ create: { width: Wd, height: Ht, channels: 3, background: '#161b26' } }).composite(comp).jpeg({ quality: 88 }).toFile(file);
	console.log(file, `(${ok.length} of ${titles.length} usable)`);
	for (const im of ok) console.log(`  ok          ${im.title}`);
} else if (mode === 'tail') {
	// The automatic photos for smaller groups, exactly as the site shows them (the
	// tiles written by `fetch-images.mjs --long-tail`): a random sample, every
	// one of them, the ones a recent run added, or the files the automatic check
	// for line drawings left out (to see that it was right to).
	const manifest = JSON.parse(readFileSync(new URL('./images.json', import.meta.url), 'utf8'));
	const tiles = join(IMG_DIR, 't');
	const looksPath = join(CACHE_DIR, 'looks.json');
	const looks = existsSync(looksPath) ? JSON.parse(readFileSync(looksPath, 'utf8')) : {};
	const tail = Object.entries(manifest.images)
		.filter(([, im]) => im.tile)
		.map(([key, im]) => ({ key, title: im.credit.title, name: im.label || im.credit.title.slice(5).replace(/\.\w+$/, ''), file: join(tiles, `${key.slice(3)}.webp`) }));
	const what = ['all', 'new', 'suspects', 'rejected'].includes(rest[0]) ? rest[0] : 'sample';
	const since = Date.now() - Number(rest[1] || 60) * 60000;
	let picked = tail;
	if (what === 'new' || what === 'suspects') {
		// what the last run of fetch-images.mjs made
		picked = tail.filter((t) => statSync(t.file).mtimeMs >= since);
	} else if (what === 'rejected') {
		const listPath = join(CACHE_DIR, 'auto-rejected.txt');
		const titles = existsSync(listPath) ? readFileSync(listPath, 'utf8').split('\n').filter(Boolean) : [];
		picked = titles
			.filter((title) => existsSync(renditionPath(title, 330)))
			.map((title) => ({ key: '', title, name: title.slice(5).replace(/\.\w+$/, ''), file: null }));
	} else if (what === 'sample') {
		const want = Number(rest[0] || 60);
		let seed = Number(process.env.SEED || 7);
		const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
		const pool = [...tail];
		picked = [];
		while (picked.length < want && pool.length) picked.push(pool.splice(Math.floor(rnd() * pool.length), 1)[0]);
	}
	for (const f of readdirSync(OUT)) if (new RegExp(`^tail-${what}-\\d+\\.jpg$`).test(f)) rmSync(join(OUT, f));
	// Likely drawings first, framed in orange: they are the ones most worth a look.
	const suspect = new Set();
	if (what !== 'sample' && what !== 'rejected') {
		const paper = new Map();
		for (const t of picked) {
			const src = renditionPath(t.title, 330);
			const seen = looks[t.title] ?? (await looksLike(existsSync(src) ? src : t.file));
			paper.set(t, seen.paper);
			if (isSuspect(seen)) suspect.add(t);
		}
		if (what === 'suspects') picked = picked.filter((t) => suspect.has(t));
		picked = [...picked].sort((a, b) => Number(suspect.has(b)) - Number(suspect.has(a)) || (suspect.has(a) ? paper.get(b) - paper.get(a) : 0));
		console.log(`${suspect.size} of ${picked.length} look like ink on paper${what === 'suspects' ? '' : '; they come first'}`);
	}
	const sample = what === 'sample';
	// (the doubtful and the rejected are judged at a glance: more of them to a sheet)
	const dense = what === 'suspects' || what === 'rejected';
	const COLS = sample ? 10 : dense ? 20 : 16;
	const S = sample ? 148 : dense ? 88 : 112;
	const CW = S + 8;
	const CH = S + 34;
	const PER = sample ? Math.max(1, picked.length) : COLS * (dense ? 12 : 10);
	for (let page = 0; page * PER < picked.length; page++) {
		const cells = picked.slice(page * PER, (page + 1) * PER);
		const comp = [];
		let svg = '';
		for (const [i, t] of cells.entries()) {
			const x = (i % COLS) * CW + 4;
			const y = Math.floor(i / COLS) * CH + 4;
			svg += `<text x="${x + S / 2}" y="${y + S + 13}" font-size="11" fill="#fff" text-anchor="middle" font-family="Helvetica">${esc(t.name.slice(0, sample ? 25 : dense ? 15 : 19))}</text>`;
			svg += `<text x="${x + S / 2}" y="${y + S + 26}" font-size="10" fill="#aab" text-anchor="middle" font-family="Helvetica">${esc(sample || !t.key ? t.title.slice(5, sample ? 33 : 21) : t.key)}</text>`;
			if (suspect.has(t)) svg += `<rect x="${x - 2}" y="${y - 2}" width="${S + 4}" height="${S + 4}" fill="none" stroke="#ff9d2e" stroke-width="2.5"/>`;
			try {
				// a file that was left out has no tile: show the one it would have had
				const src = renditionPath(t.title, 330);
				const img = t.file ? sharp(t.file) : await tileOf(src, S, looks[t.title] ?? (await looksLike(src)));
				comp.push({ input: await img.resize(S, S).jpeg({ quality: 85 }).toBuffer(), left: x, top: y });
			} catch (err) {
				console.warn(t.key || t.title, err.message);
			}
		}
		const Wd = COLS * CW;
		const Ht = Math.ceil(cells.length / COLS) * CH;
		comp.push({ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${Wd}" height="${Ht}">${svg}</svg>`), left: 0, top: 0 });
		const file = join(OUT, sample ? `tail-${process.env.SEED || 7}.jpg` : `tail-${what}-${String(page + 1).padStart(2, '0')}.jpg`);
		await sharp({ create: { width: Wd, height: Ht, channels: 3, background: '#161b26' } }).composite(comp).jpeg({ quality: 88 }).toFile(file);
		console.log(file, `(${cells.length} of ${picked.length})`);
	}
} else if (mode === 'collage' || mode === 'detail') {
	// The collages of the largest groups, and the close-ups they are made of.
	// Which groups, and of what, is as the last run of fetch-images.mjs left it
	// (images.json); the close-ups are as details.txt says now, so a change there
	// can be looked at here before the photos are made again.
	const manifest = JSON.parse(readFileSync(new URL('./images.json', import.meta.url), 'utf8'));
	const collages = Object.entries(manifest.images).filter(([, im]) => im.collage);
	const labelOf = new Map(curated.map((c) => [c.spec, c.label]));
	const details = loadDetails();
	const titleOf = (spec) => picks.get(spec)?.file ?? autoPick(candidates[spec]);
	const inUse = [...new Set(collages.flatMap(([, im]) => im.collage))];
	await preloadInfo([...inUse, ...rest].map((spec) => [titleOf(spec), candidates[spec]]));
	/** A group's photo as large as it comes, and the close-up in use: chosen by hand, or found. */
	const closeUps = new Map();
	const closeUpOf = async (spec) => {
		if (!closeUps.has(spec)) {
			const title = titleOf(spec);
			const info = infoFor(title, candidates[spec]);
			if (!info) throw new Error(`no such file on Commons: ${title}`);
			const file = await fetchRendition(title, 1920, info);
			const chosen = chosenDetail(details, spec, title);
			closeUps.set(spec, { title, info, file, chosen: !!chosen, crop: chosen ?? (await findDetail(file)) });
		}
		return closeUps.get(spec);
	};
	const GREEN = '#8fd18f';
	const ORANGE = '#ffb347';

	if (mode === 'collage') {
		const BIG = 216;
		const S = 106;
		const ROW = BIG + 24;
		const PER = 8;
		const picked = collages.filter(([key]) => !rest.length || rest.includes(key));
		for (const f of readdirSync(OUT)) if (/^collage-\d+\.jpg$/.test(f)) rmSync(join(OUT, f));
		for (let page = 0; page * PER < picked.length; page++) {
			const slice = picked.slice(page * PER, (page + 1) * PER);
			const comp = [];
			let svg = '';
			for (const [r, [key, im]] of slice.entries()) {
				const y = r * ROW + 4;
				const pieces = await Promise.all(im.collage.map(closeUpOf));
				// the collage, as a disc
				const picture = await rosette(pieces.map((p) => async (side) => (await squareCrop(p.file, side, p.crop)).png().toBuffer()), BIG * 2);
				const mask = Buffer.from(`<svg width="${BIG}" height="${BIG}"><circle cx="${BIG / 2}" cy="${BIG / 2}" r="${BIG / 2}" fill="#fff"/></svg>`);
				comp.push({ input: await sharp(await sharp(picture).resize(BIG, BIG).png().toBuffer()).composite([{ input: mask, blend: 'dest-in' }]).png().toBuffer(), left: 4, top: y });
				svg += `<text x="6" y="${y + BIG + 15}" font-size="12.5" fill="#fff" font-family="Helvetica" font-weight="bold">${esc((labelOf.get(key) ?? key).slice(0, 34))}</text>`;
				// its pieces: the photo as the group's own picture, and the close-up cut from it
				for (const [i, spec] of im.collage.entries()) {
					const p = pieces[i];
					const x = BIG + 16 + i * (S + 4);
					comp.push({ input: await thumb(p.info, S, picks.get(spec)?.crop ?? null), left: x, top: y });
					comp.push({ input: await (await squareCrop(p.file, S, p.crop)).jpeg({ quality: 85 }).toBuffer(), left: x, top: y + S + 4 });
					svg += `<text x="${x + 2}" y="${y + 2 * S + 17}" font-size="10" fill="${p.chosen ? GREEN : ORANGE}" font-family="Helvetica">${esc((labelOf.get(spec) ?? spec).slice(0, 20))}</text>`;
				}
			}
			const Wd = BIG + 16 + 7 * (S + 4) + 4;
			const Ht = slice.length * ROW + 8;
			comp.push({ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${Wd}" height="${Ht}">${svg}</svg>`), left: 0, top: 0 });
			const file = join(OUT, `collage-${page}.jpg`);
			await sharp({ create: { width: Wd, height: Ht, channels: 3, background: '#161b26' } }).composite(comp).jpeg({ quality: 90 }).toFile(file);
			console.log(file, slice.map(([key]) => key).join(' '));
		}
		const found = (await Promise.all(inUse.map(async (spec) => ((await closeUpOf(spec)).chosen ? null : spec)))).filter(Boolean);
		console.log(found.length ? `close-ups found automatically (named in orange): ${found.join(', ')}` : 'every close-up was chosen by hand');
	} else {
		// With no groups named: every piece of a collage whose close-up nobody has chosen.
		const specs = rest.length ? rest : (await Promise.all(inUse.map(async (spec) => ((await closeUpOf(spec)).chosen ? null : spec)))).filter(Boolean);
		if (!specs.length) console.log('every close-up in use was chosen by hand: name a group to look at its photo');
		const BOX = 380;
		const COLS = 4;
		const PER = 16;
		for (const f of readdirSync(OUT)) if (/^detail-\d+\.jpg$/.test(f)) rmSync(join(OUT, f));
		for (let page = 0; page * PER < specs.length; page++) {
			const slice = specs.slice(page * PER, (page + 1) * PER);
			const comp = [];
			let top = 6;
			let rowHeight = 0;
			for (const [i, spec] of slice.entries()) {
				const p = await closeUpOf(spec);
				const { data, info } = await sharp(p.file, { failOn: 'none' }).rotate().resize(BOX, BOX, { fit: 'inside' }).jpeg({ quality: 85 }).toBuffer({ resolveWithObject: true });
				const { width: w, height: h } = info;
				// a grid of tenths, numbered along the top and down the side
				let svg = `<g stroke="#fff" stroke-opacity="0.5">`;
				for (let k = 1; k < 10; k++) svg += `<line x1="${(k * w) / 10}" y1="0" x2="${(k * w) / 10}" y2="${h}"/><line x1="0" y1="${(k * h) / 10}" x2="${w}" y2="${(k * h) / 10}"/>`;
				svg += `</g><g font-family="Helvetica" font-size="11" font-weight="bold" fill="#ff0" stroke="#000" stroke-width="0.5">`;
				for (let k = 1; k < 10; k++) svg += `<text x="${(k * w) / 10 + 1}" y="10">${k}</text><text x="1" y="${(k * h) / 10 - 2}">${k}</text>`;
				// the close-up in use
				const side = p.crop[2] * Math.min(w, h);
				svg += `</g><rect x="${(p.crop[0] * w - side / 2).toFixed(1)}" y="${(p.crop[1] * h - side / 2).toFixed(1)}" width="${side.toFixed(1)}" height="${side.toFixed(1)}" fill="none" stroke="${p.chosen ? GREEN : ORANGE}" stroke-width="2"/>`;
				svg += `<rect x="0" y="${h - 15}" width="${w}" height="15" fill="#000" fill-opacity="0.75"/><text x="3" y="${h - 4}" font-family="Helvetica" font-size="11" fill="#fff">${esc(`${(labelOf.get(spec) ?? spec).slice(0, 34)} · ${spec}`)}</text>`;
				if (i % COLS === 0 && i) {
					top += rowHeight + 8;
					rowHeight = 0;
				}
				comp.push({ input: await sharp(data).composite([{ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">${svg}</svg>`) }]).jpeg({ quality: 88 }).toBuffer(), left: 6 + (i % COLS) * (BOX + 8), top });
				rowHeight = Math.max(rowHeight, h);
				// the line for details.txt: move the centre, or change how much is kept, and it is chosen
				console.log(`${spec} | ${p.title} | ${p.crop.join(',')}${p.chosen ? '' : '    (found automatically)'}`);
			}
			const file = join(OUT, `detail-${page}.jpg`);
			await sharp({ create: { width: COLS * (BOX + 8) + 4, height: top + rowHeight + 6, channels: 3, background: '#161b26' } }).composite(comp).jpeg({ quality: 90 }).toFile(file);
			console.log(file);
		}
	}
} else {
	console.log('usage: sheets.mjs qa | cand <spec…> | files <title…> | tail [count | all | new <minutes> | suspects <minutes> | rejected] | collage [spec…] | detail [spec…]');
}
