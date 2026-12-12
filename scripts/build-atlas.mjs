// Step 4 of the pipeline: turn the tree into everything the page needs.
//
//   node --max-old-space-size=8192 scripts/build-atlas.mjs             every era
//   node --max-old-space-size=8192 scripts/build-atlas.mjs --era=66ma  one of them
//   node scripts/build-atlas.mjs --era=elsewhere                         then the cross-era search lists and fun facts
//
// The map is baked once for each moment in src/atlas/shared/eras.js: now (the
// species alive today, into data/) and three in the past (the species alive
// then, fossils included, into data/era/<id>/). See "Time" in scripts/README.md.
//
// Every species becomes one hexagonal cell. Cells are laid out along a Gosper
// curve in tree order, so every clade - at every depth - is one contiguous
// territory whose area is its species count. The largest divisions of life are
// continents: each has a stretch of the curve to itself, and water between it
// and the others. This script bakes:
//
//   data/meta.json        grid size, and where each continent lies
//   data/colors.bin.gz    RGB per species, in map order (its territory's tint)
//   data/borders.bin.gz   three bytes per species: how important each of three cell edges is
//   data/nodes.bin.gz     every named clade as a leaf interval (for hover and zoom)
//   data/names.txt.gz     their names, same order
//   data/species/N.txt.gz species names in map order, in chunks, fetched on hover
//   data/ids/version/N.bin.gz stable Open Tree IDs for tips and named clades (on demand)
//   data/genera.json.gz   which chunks hold the species of each genus that is not one branch of the tree
//   data/common/XX.json.gz everyday names of species and groups, filed by the first two letters of their words
//   data/medallions.json  where each major group's photo sits (a roomy circle inside its
//                         territory) and the zoom at which it appears
//   data/more.json.gz     the same for the several thousand smaller groups
//   data/credits.json.gz  author and licence of every photo, and which photos each collage is made of
//   data/ages/N.bin.gz    when each species began and ended, in map order, in chunks
//   data/clade-ages.bin.gz the age of every named clade, same order as names.txt
//   data/facts.json       the fun facts of fun-facts.txt, placed on the map (by build-facts.mjs, after every era)

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import sharp from 'sharp';
import { writeTaxonIds } from './lib/taxon-ids.mjs';
import { loadLife, treeAt } from './lib/time.mjs';
import { ERAS, eraDataDir, encodeAge } from '../src/atlas/shared/eras.js';
import { indexTree, resolveCurated } from './lib/curated.mjs';
import { buildSpeciesResolver } from './lib/species-resolver.mjs';
import { splitSpecies } from './lib/common-names.mjs';
import { KIND_WORDS } from './lib/visual-words.mjs';
import { ANCHORS, mulberry32, oklch } from './lib/color.mjs';
import { ARRANGEMENT_VERSION, arrangeContinents } from './lib/continents.mjs';
import { layoutCells, SQRT3_2 } from '../src/atlas/shared/gosper.js';
import { CONTEXT_SHARE, MIN_RADIUS, clearFrom, discCap } from '../src/atlas/shared/discs.js';
import { FILLER_WORDS, NAMES_PER_WORD, nameWords, shardOf } from '../src/atlas/shared/names.js';
import {
	categoryIndexOf,
	encodeRelationsBinary,
	SOURCE_BITS,
	TYPE_CODE_BY_NAME,
} from '../src/atlas/shared/relations.js';

// The Gosper curve the cells are laid along: its 7^8 cells leave every
// continent a wide choice of stretch.
const CURVE_ORDER = 8;
// Narrowest water between two large continents, in cells (about 13 CSS pixels
// at a laptop's opening view). Islands keep less: about their own width.
const STRAIT = 28;
// Open water between two regions of the map (Bacteria, Archaea, and the
// continents of complex-celled life), in cells: several straits wide (about
// 45 CSS pixels at a laptop's opening view), so that the regions read as
// apart at a glance.
const OCEAN = 100;
// Water between the two sections of complex-celled life, in cells: wider than
// a strait, narrower than the ocean.
const SOUND = 60;
// (all three are for today's map; a map of the past, with far fewer species,
// scales them down with its width, see `water` below)
// How complex-celled life is set out. Its three great kingdoms make a tight
// cluster in the east: plants above fungi, both strictly west of the animals,
// and animals oriented so more complex lineages sit on the eastern edge.
// Everything else, its many small lineages, lies across a sound to the west,
// so that the map runs from the simplest life in the west to the most complex
// in the east. Named as in curated.txt; `west`, `above`, and `eastwards` say
// how each kingdom lies.
const KINGDOMS = {
	Metazoa: { eastwards: true },
	Fungi: { west: 'Metazoa' },
	Chloroplastida: { west: 'Metazoa', above: 'Fungi' },
};
const SPECIES_CHUNK = 16384;
const MIN_COLOR_TIPS = 14;

// Which era to bake. Without one, every era is baked in turn, each in a process of its own.
const eraArg = process.argv.find((a) => a.startsWith('--era='))?.slice(6);
if (eraArg === 'elsewhere') {
	// (just the cross-era search lists and the fun facts, after baking one era on its own)
	writeElsewhere();
	writeFacts();
	process.exit(0);
}
if (!eraArg || eraArg === 'all') {
	for (const e of ERAS) {
		const run = spawnSync(process.execPath, [...process.execArgv, process.argv[1], `--era=${e.id}`], { stdio: 'inherit' });
		if (run.status !== 0) process.exit(run.status ?? 1);
	}
	writeElsewhere();
	writeFacts();
	process.exit(0);
}

/** data/…/facts.json for every era: the fun facts under the search, placed on each map (build-facts.mjs). */
function writeFacts() {
	const run = spawnSync(process.execPath, [new URL('./build-facts.mjs', import.meta.url).pathname], { stdio: 'inherit' });
	if (run.status !== 0) process.exit(run.status ?? 1);
}

/**
 * For each era, data/…/elsewhere.json.gz: the pictured groups and species of
 * the other eras that this one lacks, so that searching today's map for the
 * dodo can say where in time to find it. Each is [label, scientific name, era,
 * first species, species count, photo]: photo is a URL, "t:<ott id>" for a
 * long-tail tile, or null.
 */
function writeElsewhere() {
	const root = new URL('../', import.meta.url).pathname;
	const medalsOf = (e) => {
		const dir = join(root, 'public/tol', eraDataDir(e.id));
		const major = JSON.parse(readFileSync(join(dir, 'medallions.json'), 'utf8')).items;
		const minor = JSON.parse(gunzipSync(readFileSync(join(dir, 'more.json.gz'))).toString('utf8'));
		return [...major, ...minor];
	};
	const all = new Map(ERAS.map((e) => [e.id, medalsOf(e)]));
	for (const e of ERAS) {
		const here = new Set(all.get(e.id).map((m) => m.key));
		const names = new Set(all.get(e.id).map((m) => m.sci).filter(Boolean));
		const out = [];
		for (const other of ERAS) {
			if (other.id === e.id) continue;
			for (const m of all.get(other.id)) {
				if (here.has(m.key) || (m.sci && names.has(m.sci)) || (!m.label && !m.sci)) continue;
				const photo = m.img?.u ?? (m.img?.t && m.key.startsWith('ott') ? `t:${m.key.slice(3)}` : null);
				out.push([m.label ?? null, m.sci ?? null, other.id, m.s, m.n, photo]);
			}
		}
		writeFileSync(join(root, 'public/tol', eraDataDir(e.id), 'elsewhere.json.gz'), gzipSync(Buffer.from(JSON.stringify(out)), { level: 9 }));
		console.log(`[${e.id}] elsewhere.json.gz: ${out.length} groups and species found only at other times`);
	}
}
const ERA = ERAS.find((e) => e.id === eraArg);
if (!ERA) throw new Error(`Unknown era "${eraArg}": expected one of ${ERAS.map((e) => e.id).join(', ')}`);
/** A map of the past lacks many of today's groups: those are left out rather than being an error. */
const PAST = ERA.at > 0;

const ROOT = new URL('../', import.meta.url).pathname;
const OUT = join(ROOT, 'public/tol', eraDataDir(ERA.id));
const IMG_MANIFEST = join(ROOT, 'scripts/images.json');
const PREVIEW = process.env.TOL_PREVIEW || join(ROOT, `scripts/.cache/preview${PAST ? '-' + ERA.id : ''}.png`);
mkdirSync(join(OUT, 'species'), { recursive: true });
mkdirSync(join(ROOT, 'scripts/.cache'), { recursive: true });

const t0 = Date.now();
const log = (msg) => console.log(`[${ERA.id} ${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);
const gz = (name, data) => {
	const buf = gzipSync(data, { level: 9 });
	writeFileSync(join(OUT, name), buf);
	return `${name} ${(buf.length / 1024).toFixed(0)} KB`;
};

// ───────────────────────── tree ─────────────────────────
// All of life, with the fossils added and every species dated (lib/time.mjs),
// cut down to what was alive at this era's moment.
const life = loadLife({ log });
const { tree, oldOf } = treeAt(life, ERA.at);
const N = tree.nLeaves;
const index = indexTree(tree);
const curated = resolveCurated(tree, index, undefined, { optional: PAST });
// Water scales with the map's width (the square root of its species count),
// so that a small map of the past reads like a smaller copy of today's.
const water = PAST ? Math.min(1, Math.max(0.12, Math.sqrt(N / 2.4e6))) : 1;
const strait = Math.max(4, Math.round(STRAIT * water));
const sound = Math.max(6, Math.round(SOUND * water));
const ocean = Math.max(8, Math.round(OCEAN * water));
log(
	`tree: ${tree.n} nodes, ${N} species, ${curated.length} curated groups (all of life: ${life.stats.fossils} fossil species added in ${life.stats.groups} groups; ${life.stats.extinctOnMap} of the tree's own species extinct, ${life.stats.undated} extinct species undated; ${life.stats.calibrated} groups dated by hand)`,
);

// ───────────────────────── continents + layout ─────────────────────────
// The map is several landmasses. A curated group with no curated group around
// it is a continent, unless curated.txt marks it "continents": then the groups
// listed directly inside it are continents instead (Complex-celled life is the
// one so marked, which makes continents of animals, plants, fungi and the
// rest, beside Bacteria and Archaea). What lies between two continents in tree
// order, belonging to neither, is an island.
//
// Those outermost groups are also the regions of the map. They stand in a row,
// west to east in the order curated.txt lists them, with open ocean between:
// Bacteria, then Archaea, then every continent of complex-celled life. That
// last falls into two sections, the kingdoms (see KINGDOMS) east of the rest.
// All of them stand on one line, their southernmost shores level.
const landmasses = []; // { start, count, name, spec, region, section, west, above } in map order, covering every species
const regions = []; // the outermost groups, west to east
{
	const byPlace = [...curated].sort((a, b) => tree.start[a.id] - tree.start[b.id] || b.tips - a.tips);
	const inside = new Map(); // curated group -> the curated groups directly inside it
	const outermost = [];
	const around = [];
	for (const c of byPlace) {
		while (around.length && tree.start[around.at(-1).id] + around.at(-1).tips <= tree.start[c.id]) around.pop();
		(around.length ? inside.get(around.at(-1)) : outermost).push(c);
		inside.set(c, []);
		around.push(c);
	}
	regions.push(...curated.filter((c) => outermost.includes(c))); // (`curated` is in the order of the file)
	/** Which region holds a species (-1: none of them). */
	const regionAt = (s) => regions.findIndex((g) => tree.start[g.id] <= s && s < tree.start[g.id] + g.tips);
	const continents = [];
	const take = (c) => {
		if (!c.continents || (PAST && !inside.get(c).length)) return void continents.push(c);
		if (!inside.get(c).length) throw new Error(`"${c.spec}" is marked "continents" in curated.txt, but no group is listed inside it`);
		inside.get(c).forEach(take);
	};
	outermost.forEach(take);
	// (species between two continents make an island; where they lie across the
	// edge of a region, one island on each side of it)
	const edges = [...new Set(regions.flatMap((g) => [tree.start[g.id], tree.start[g.id] + g.tips]))].sort((a, b) => a - b);
	const islands = (from, to) => {
		for (const end of [...edges.filter((e) => e > from && e < to), to]) {
			landmasses.push({ start: from, count: end - from, name: null, spec: null, spanned: false, region: regionAt(from) });
			from = end;
		}
	};
	let at = 0;
	for (const c of continents) {
		const s = tree.start[c.id];
		if (s > at) islands(at, s);
		landmasses.push({ start: s, count: c.tips, name: c.label, spec: c.spec, spanned: c.span, region: regionAt(s) });
		at = s + c.tips;
	}
	if (at < N) islands(at, N);
	// (an island that no region holds goes with its neighbour in the tree)
	landmasses.forEach((l, k) => {
		if (l.region < 0) l.region = (landmasses[k - 1] ?? landmasses.find((o) => o.region >= 0)).region;
	});
	// The kingdoms are the eastern section of their region, each on its side of the others.
	const place = (spec) => {
		const k = landmasses.findIndex((l) => l.spec === spec);
		if (k < 0 && !PAST) throw new Error(`KINGDOMS names "${spec}", which is not one of the map's continents`);
		return k;
	};
	for (const l of landmasses) l.section = 0;
	for (const [spec, beside] of Object.entries(KINGDOMS)) {
		const k = place(spec);
		if (k < 0) continue; // (a kingdom that had no known species yet)
		const l = landmasses[k];
		l.section = 1;
		if (beside.west && place(beside.west) >= 0) l.west = place(beside.west);
		if (beside.above && place(beside.above) >= 0) l.above = place(beside.above);
		if (beside.eastwards) l.eastwards = true;
	}
}
// Choosing each continent's stretch of the curve and its place takes a while,
// and gives the same answer until the continents themselves change: keep it.
const arrangement = (() => {
	const file = join(ROOT, `scripts/.cache/continents${PAST ? '-' + ERA.id : ''}.json`);
	const asked = JSON.stringify({
		version: ARRANGEMENT_VERSION,
		order: CURVE_ORDER,
		strait,
		sound,
		ocean,
		landmasses: landmasses.map((l) => [l.start, l.count, l.region, l.section, l.west ?? -1, l.above ?? -1, l.spanned ? 1 : 0, l.eastwards ? 1 : 0]),
	});
	if (existsSync(file)) {
		const kept = JSON.parse(readFileSync(file, 'utf8'));
		if (kept.asked === asked) return kept.arrangement;
	}
	const found = arrangeContinents(landmasses, { order: CURVE_ORDER, strait, sound, ocean, log });
	writeFileSync(file, JSON.stringify({ asked, arrangement: found }));
	return found;
})();

const { col, row, width: W, height: H } = layoutCells(CURVE_ORDER, N, arrangement);
const grid = new Int32Array(W * H).fill(-1);
for (let i = 0; i < N; i++) {
	const t = row[i] * W + col[i];
	if (grid[t] >= 0) throw new Error(`Species ${grid[t]} and ${i} share a cell: two landmasses overlap`);
	grid[t] = i;
}
log(
	`layout: ${W} x ${H} cells; west to east: ${regions
		.map((g, k) => {
			const here = landmasses.filter((l) => l.region === k);
			if (here.length === 1 && here[0].name === g.label) return g.label;
			const sections = [...new Set(here.map((l) => l.section))].sort((a, b) => a - b).map((section) => {
				const lands = here.filter((l) => l.section === section);
				const names = lands.filter((l) => l.name).map((l) => l.name);
				const islands = lands.length - names.length;
				return `${names.join(', ')}${islands ? `, and ${islands} islands` : ''}`;
			});
			return `${g.label} (${sections.join(' / ')})`;
		})
		.join(' | ')}`,
);

// Offset-grid neighbours, [row parity][direction]; directions run counter-clockwise from east.
const NBC = [
	[1, 0, -1, -1, -1, 0],
	[1, 1, 0, -1, 0, 1],
];
const NBR = [0, 1, 1, 0, -1, -1];
const rankAt = (c, r) => (c < 0 || c >= W || r < 0 || r >= H ? -1 : grid[r * W + c]);

// ───────────────────────── borders ─────────────────────────
// An edge between two cells matters as much as the largest clade it bounds:
// the biggest clade that contains one cell but not the other. Stored as
// 12 * log2(size) so the shader can turn it back into an on-screen size and
// decide, per zoom level, which outlines to draw.
const { parent, start, tips, leafAt } = tree;
const sideSize = (i, j) => {
	let a = leafAt[i];
	for (;;) {
		const p = parent[a];
		const s = start[p];
		if (j >= s && j < s + tips[p]) return tips[a];
		a = p;
	}
};
const encodeSize = (n) => (n <= 1 ? 0 : Math.min(254, Math.round(12 * Math.log2(n))));

const border = new Uint8Array(W * H * 4);
for (let r = 0; r < H; r++) {
	const par = r & 1;
	for (let c = 0; c < W; c++) {
		const i = grid[r * W + c];
		const o = (r * W + c) * 4;
		let mx = 0;
		for (let k = 0; k < 3; k++) {
			const j = rankAt(c + NBC[par][k], r + NBR[k]);
			let s = 0;
			if (i < 0 || j < 0) s = i < 0 && j < 0 ? 0 : 255;
			else s = encodeSize(Math.max(sideSize(i, j), sideSize(j, i)));
			border[o + k] = s;
			if (s > mx) mx = s;
		}
		border[o + 3] = mx;
	}
}
log('borders computed');

// ───────────────────────── colours ─────────────────────────
const anchorByNode = new Map();
for (const [spec, hcl] of Object.entries(ANCHORS)) {
	const id = index.find(spec);
	if (id === undefined && PAST) continue;
	if (id === undefined) throw new Error(`Colour anchor "${spec}" is not in the tree`);
	anchorByNode.set(id, hcl);
}
const colors = new Uint8Array(W * H * 4);
const paint = (a, b, rgb) => {
	for (let i = a; i < b; i++) {
		const o = (row[i] * W + col[i]) * 4;
		colors[o] = rgb[0];
		colors[o + 1] = rgb[1];
		colors[o + 2] = rgb[2];
		colors[o + 3] = 255;
	}
};
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const round4 = (v) => Math.round(v * 1e4) / 1e4;
// h/c/l is this node's colour; (ah, ac, al) the anchor it descends from; amp
// shrinks as we go deeper so small clades differ from their parent only subtly.
function tint(id, h, c, l, ah, ac, al, amp) {
	const rgb = oklch(l, c, h);
	let k = 0;
	for (let x = tree.childStart[id]; x < tree.childStart[id + 1]; x++) {
		const ch = tree.children[x];
		const t = tips[ch];
		const anchor = anchorByNode.get(ch);
		if (anchor) {
			tint(ch, anchor[0], anchor[1], anchor[2], anchor[0], anchor[1], anchor[2], 1);
		} else if (t < MIN_COLOR_TIPS) {
			paint(start[ch], start[ch] + t, rgb);
		} else if (t > 0.7 * tips[id]) {
			tint(ch, h, c, l, ah, ac, al, amp);
		} else {
			const rnd = mulberry32(start[ch] * 31 + t);
			const sign = k++ & 1 ? -1 : 1;
			const nh = clamp(h + amp * (rnd() * 2 - 1) * 15, ah - 26, ah + 26);
			const nl = clamp(l + amp * sign * (0.016 + rnd() * 0.034), al - 0.085, al + 0.085);
			const nc = clamp(c + amp * (rnd() * 2 - 1) * 0.018, ac - 0.03, ac + 0.03);
			tint(ch, nh, nc, nl, ah, ac, al, amp * 0.85);
		}
	}
}
{
	const [h, c, l] = anchorByNode.get(0);
	tint(0, h, c, l, h, c, l, 1);
}
log('colours assigned');

// ───────────────────────── where each photo goes ─────────────────────────
// Every photo group gets a disc inside its own territory, and a zoom level at
// which the disc appears. Once it has appeared it stays for good as you zoom
// in, so a disc must never collide with the discs of the groups that contain
// it (discs of unrelated groups cannot collide: each sits inside its own
// territory). The roomiest circle in a territory is often already taken by a
// parent group's photo; the child then either waits beside it until the parent,
// which stops growing at its cap, has made room, or moves to another part of
// its territory. Each position is scored by how much the photo would be seen
// across all zoom levels, and the best one wins.
const ZOOM_MAX = 72; // deepest zoom the page allows, in CSS pixels per cell
const INSET = 0.9; // a disc keeps a little clear of its territory's border

/** A disc's on-screen radius summed over zoom levels (log scale), from the zoom it appears at. */
function presence(R, born, cap) {
	if (born >= ZOOM_MAX) return 0;
	const capped = cap / R; // zoom at which it stops growing
	if (born >= capped) return cap * Math.log(ZOOM_MAX / born);
	if (capped >= ZOOM_MAX) return R * (ZOOM_MAX - born);
	return R * (capped - born) + cap * Math.log(ZOOM_MAX / capped);
}

/** The zoom at which a disc of world radius R at (x, y) can appear, given the discs above it. */
function bornAt(x, y, R, cap, above) {
	let z = MIN_RADIUS / R;
	for (const A of above) {
		const clear = clearFrom(Math.hypot(x - A.x, y - A.y), A.r, A.cap, R, cap);
		// (if the parent itself only appears after that point, it is no obstacle)
		if (A.b < clear && clear > z) z = clear;
	}
	return z;
}

const dist = new Int32Array(N);
const queue = new Int32Array(N);
const scores = new Float32Array(N);

/**
 * @param {number} a      first species of the territory
 * @param {number} b      one past its last species
 * @param {number} cap    largest on-screen radius of this group's disc
 * @param {{x: number, y: number, r: number, cap: number, b: number}[]} above  discs of the groups containing it
 */
function geometry(a, b, cap, above) {
	let qh = 0;
	let qt = 0;
	let sx = 0;
	let sy = 0;
	let x0 = Infinity;
	let x1 = -Infinity;
	let y0 = Infinity;
	let y1 = -Infinity;
	for (let i = a; i < b; i++) {
		const c = col[i];
		const r = row[i];
		const par = r & 1;
		const x = c + 0.5 * par;
		const y = r * SQRT3_2;
		sx += x;
		sy += y;
		if (x < x0) x0 = x;
		if (x > x1) x1 = x;
		if (y < y0) y0 = y;
		if (y > y1) y1 = y;
		let edge = false;
		for (let k = 0; k < 6; k++) {
			const j = rankAt(c + NBC[par][k], r + NBR[k]);
			if (j < a || j >= b) {
				edge = true;
				break;
			}
		}
		dist[i] = edge ? 1 : 0;
		if (edge) queue[qt++] = i;
	}
	const cx = sx / (b - a);
	const cy = sy / (b - a);
	while (qh < qt) {
		const i = queue[qh++];
		const d = dist[i];
		const c = col[i];
		const r = row[i];
		const par = r & 1;
		for (let k = 0; k < 6; k++) {
			const j = rankAt(c + NBC[par][k], r + NBR[k]);
			if (j >= a && j < b && dist[j] === 0) {
				dist[j] = d + 1;
				queue[qt++] = j;
			}
		}
	}

	// Score every cell as a possible centre. `dist` counts steps to the border,
	// which overstates the straight-line clearance a little; 0.93 splits the difference.
	const tolerance = 0.12 * cap;
	let best = -1;
	for (let i = a; i < b; i++) {
		const R = INSET * Math.max(0.5, 0.93 * dist[i] - 0.5);
		scores[i] = -1;
		// Without anything in its way it would score this much: not worth a closer look otherwise.
		if (presence(R, MIN_RADIUS / R, cap) < best - tolerance) continue;
		const x = col[i] + 0.5 * (row[i] & 1);
		const y = row[i] * SQRT3_2;
		const sc = above.length ? presence(R, bornAt(x, y, R, cap, above), cap) : presence(R, MIN_RADIUS / R, cap);
		scores[i] = sc;
		if (sc > best) best = sc;
	}
	// Among the positions that are nearly as good as the best, sit nearest the
	// middle of the territory.
	let pick = -1;
	let pickD2 = Infinity;
	for (let i = a; i < b; i++) {
		if (scores[i] < best - tolerance) continue;
		const dx = col[i] + 0.5 * (row[i] & 1) - cx;
		const dy = row[i] * SQRT3_2 - cy;
		const d2 = dx * dx + dy * dy;
		if (d2 < pickD2) {
			pickD2 = d2;
			pick = i;
		}
	}
	// Exact clearance: distance from that cell to the nearest cell outside.
	const bx = col[pick] + 0.5 * (row[pick] & 1);
	const by = row[pick] * SQRT3_2;
	const reach = dist[pick] + 2;
	let clear = Infinity;
	for (let r = row[pick] - reach; r <= row[pick] + reach; r++) {
		for (let c = col[pick] - reach; c <= col[pick] + reach; c++) {
			const j = rankAt(c, r);
			if (j >= a && j < b) continue;
			const dx = c + 0.5 * (r & 1) - bx;
			const dy = r * SQRT3_2 - by;
			const d2 = dx * dx + dy * dy;
			if (d2 < clear) clear = d2;
		}
	}
	const round = (v) => Math.round(v * 100) / 100;
	const R = round(INSET * Math.max(0.5, Math.sqrt(clear) - 0.5));
	const x = round(bx);
	const y = round(by);
	return {
		x,
		y,
		r: R,
		// (rounded up, so the page never shows it a moment too early)
		b: Math.ceil(bornAt(x, y, R, cap, above) * 1e4) / 1e4,
		box: [round(x0 - 0.5), round(y0 - 0.58), round(x1 + 0.5), round(y1 + 0.58)],
	};
}

// ───────────────────────── photo medallions ─────────────────────────
// images.json is written by fetch-images.mjs; without it the page shows plain discs.
const manifest = existsSync(IMG_MANIFEST) ? JSON.parse(readFileSync(IMG_MANIFEST, 'utf8')) : { images: {} };
const curatedIds = new Map(curated.map((c) => [c.id, c]));
const medallionNodes = new Map(); // node id -> record
// A landmass whose name is written on the map is not pictured there as well:
// a region is named beneath its land, and a continent marked "outside" beside
// its coast. (Its photo still heads its card and its step of the trail.)
const regionIds = new Set(regions.map((g) => g.id));
const continentSpecs = new Set(landmasses.map((l) => l.spec).filter(Boolean));
for (const c of curated) {
	const region = regionIds.has(c.id);
	const span = region ? 1 : c.span ? 2 : 0;
	medallionNodes.set(c.id, {
		key: c.spec,
		label: c.label,
		sci: c.name,
		tier: 1,
		span,
		outside: c.outside && !span,
		named: !!span || (c.outside && continentSpecs.has(c.spec)),
	});
}
for (const [key, im] of Object.entries(manifest.images)) {
	const id = index.find(key);
	if (id === undefined) continue;
	if (!medallionNodes.has(id)) medallionNodes.set(id, { key, label: im.label || null, sci: tree.label(id).name, tier: 2 });
}
// On a map of the past, fossil groups and species are pictured by the lead
// image of their Wikipedia article (fetch-fossil-photos.mjs), served from
// Wikimedia: every group or species whose species are all extinct, unless it
// would show the same image as the group around it (a genus and its only
// species often share one article).
const FOSSIL_PHOTOS = join(ROOT, 'scripts/fossil-photos.json');
if (PAST && existsSync(FOSSIL_PHOTOS)) {
	const { photos } = JSON.parse(readFileSync(FOSSIL_PHOTOS, 'utf8'));
	const allExtinct = new Uint8Array(tree.n).fill(1);
	for (let id = tree.n - 1; id >= 0; id--) {
		if (tree.isLeaf(id) && !life.extinct[oldOf[id]]) allExtinct[id] = 0;
		if (id > 0 && !allExtinct[id]) allExtinct[tree.parent[id]] = 0;
	}
	const shows = new Map(); // node -> the image its nearest pictured group (itself included) shows
	let added = 0;
	for (const id of tree.order) {
		const above = id > 0 ? shows.get(tree.parent[id]) : undefined;
		if (above !== undefined) shows.set(id, above);
		if (medallionNodes.has(id)) {
			shows.set(id, medallionNodes.get(id).key);
			continue;
		}
		if (tree.mrca[id] || !allExtinct[id]) continue;
		const name = tree.label(id).name;
		const ph = name ? photos[name] : null;
		const key = `fossil:${name}`;
		if (!ph || ph.file === above || manifest.images[key]) continue;
		// the middle square (a little above the middle of a tall image, where a standing creature's head is)
		const c = ph.w >= ph.h ? [round4((1 - ph.h / ph.w) / 2), 0, round4(ph.h / ph.w), 1] : [0, round4((1 - ph.w / ph.h) * 0.4), 1, round4(ph.w / ph.h)];
		// (Wikipedia files many under an everyday name: the dodo, the woolly mammoth; not its genus, though)
		const t = ph.title?.toLowerCase();
		const label = t && t !== name.toLowerCase() && !name.toLowerCase().startsWith(t + ' ') ? ph.title : null;
		manifest.images[key] = {
			label,
			fossil: { u: ph.thumb, c },
			credit: { artist: ph.artist, license: ph.license, licenseUrl: ph.licenseUrl, page: ph.page, thumb: ph.thumb },
		};
		medallionNodes.set(id, { key, label, sci: name, tier: 2 });
		shows.set(id, ph.file);
		added++;
	}
	log(`fossil photos: ${added} groups and species pictured from Wikipedia`);
}
// Parents before children, so each group knows the discs already placed above it.
const placing = [...medallionNodes]
	.filter(([, m]) => manifest.images[m.key] || m.tier === 1) // a curated group still appears before its photo has been fetched
	.sort(([p], [q]) => start[p] - start[q] || tips[q] - tips[p]);
const medallions = [];
const above = []; // discs of the groups containing the current one
for (const [id, m] of placing) {
	const s = start[id];
	const n = tips[id];
	while (above.length && above[above.length - 1].end <= s) above.pop();
	const im = manifest.images[m.key];
	const cap = discCap(n, m.tier);
	// The very largest groups get no disc (the opening view is already inside
	// them), and nor does a landmass that is named on the map instead.
	const context = n > CONTEXT_SHARE * N || !!m.named;
	const g = geometry(s, s + n, cap, context ? [] : above);
	if (context) delete g.b;
	else above.push({ x: g.x, y: g.y, r: g.r, cap, b: g.b, end: s + n });
	const photoCount = im ? 1 + (im.more?.length || 0) : 0;
	medallions.push({
		key: m.key,
		label: m.label,
		sci: m.sci,
		tier: m.tier,
		s,
		n,
		...g,
		// in the shared thumbnail atlas, or (the long tail) a tile of its own at img/t/<ott id>.webp
		img: !im ? null : im.fossil ? { t: 1, u: im.fossil.u, c: im.fossil.c } : im.atlas === undefined ? { t: 1 } : { a: im.atlas, i: im.slot, hero: !!im.hero },
		...(photoCount > 1 ? { p: photoCount } : {}),
		out: m.outside ? 1 : undefined,
		// a bottom spanning label: 1 for a region in the bottom row, 2 for a continent above it
		span: m.span || undefined,
	});
}
medallions.sort((a, b) => b.n - a.n);
const atlas = manifest.cell ? { cell: manifest.cell, gutter: manifest.gutter, pageSize: manifest.pageSize } : null;
const major = medallions.filter((m) => m.tier === 1);
const minor = medallions.filter((m) => m.tier !== 1);
writeFileSync(join(OUT, 'medallions.json'), JSON.stringify({ atlas, items: major }));
// A group pictured by a collage (lib/collage.mjs) is credited through the
// groups whose photos the collage is made of. Its own photo is credited only
// if it is shown somewhere: as a piece of another group's collage.
const credits = {};
const shownAsPiece = new Set(medallions.flatMap((m) => manifest.images[m.key]?.collage ?? []));
for (const m of medallions) {
	const im = manifest.images[m.key];
	const c = im?.credit;
	if (!c) continue;
	const own = { artist: c.artist, license: c.license, licenseUrl: c.licenseUrl || undefined, page: c.page, thumb: c.thumb };
	const more = im.more?.length
		? im.more.map((sub) => ({
				artist: sub.credit?.artist,
				license: sub.credit?.license,
				licenseUrl: sub.credit?.licenseUrl || undefined,
				page: sub.credit?.page,
				thumb: sub.credit?.thumb,
				local: sub.local,
		  }))
		: undefined;
	credits[m.key] = im.collage
		? { ...(shownAsPiece.has(m.key) ? own : {}), parts: im.collage, ...(more ? { more } : {}) }
		: { ...own, ...(more ? { more } : {}) };
}
log(`medallions: ${major.length} major (${major.filter((m) => m.img).length} with photos, ${major.filter((m) => manifest.images[m.key]?.collage).length} of them collages), ${minor.length} minor`);
{
	// Self-check of the promise above: from the zoom at which a disc appears, it
	// stays clear of every other disc, at every zoom level.
	const discs = medallions.filter((m) => m.b !== undefined).map((m) => ({ ...m, cap: discCap(m.n, m.tier) }));
	const widest = Math.max(...discs.map((d) => d.cap));
	let worst = 0;
	let pair = '';
	for (let z = 0.08; z <= ZOOM_MAX; z *= 1.06) {
		const live = discs.filter((d) => d.b <= z).sort((p, q) => p.x - q.x);
		for (let i = 0; i < live.length; i++) {
			const A = live[i];
			const ra = Math.min(A.r * z, A.cap);
			for (let j = i + 1; j < live.length; j++) {
				const B = live[j];
				if ((B.x - A.x) * z > ra + widest) break;
				const over = ra + Math.min(B.r * z, B.cap) - Math.hypot(B.x - A.x, B.y - A.y) * z;
				if (over > worst) {
					worst = over;
					pair = `${A.key} and ${B.key} at zoom ${z.toFixed(2)}`;
				}
			}
		}
	}
	if (worst > 0.5) throw new Error(`Photo discs overlap by ${worst.toFixed(1)} px: ${pair}`);
	log(`discs checked: none overlap at any zoom (${discs.length} discs)`);
}
{
	// How the opening view fills up: discs present at a typical laptop's opening
	// zoom (the whole map in the 1416 x 786 CSS pixels such a screen leaves it,
	// with a little to spare all round), and soon after.
	const z0 = 0.92 * Math.min(1416 / (W + 0.5), 786 / ((H - 1) * SQRT3_2));
	const born = (z) => medallions.filter((m) => m.b !== undefined && m.b <= z).length;
	log(`discs showing at the opening view (zoom ${z0.toFixed(2)}): ${born(z0)}; at 2x: ${born(z0 * 2)}; 4x: ${born(z0 * 4)}; 16x: ${born(z0 * 16)}; ever: ${born(ZOOM_MAX)}`);
}

// ───────────────────────── named clades ─────────────────────────
const varints = [];
const pushVarint = (v) => {
	while (v >= 0x80) {
		varints.push((v & 0x7f) | 0x80);
		v >>>= 7;
	}
	varints.push(v);
};
const names = [];
const cladeAges = [];
let prevStart = 0;
let nodeCount = 0;
for (const id of tree.order) {
	if (tree.isLeaf(id)) continue;
	const cur = curatedIds.get(id);
	if (tree.mrca[id] && !cur) continue;
	pushVarint(start[id] - prevStart);
	pushVarint(tips[id]);
	prevStart = start[id];
	// "=" marks a curated group that is not a named taxon (the page needs to tell them apart)
	names.push(tree.mrca[id] ? '=' + cur.label : tree.label(id).name);
	cladeAges.push(encodeAge(life.nodeAge[oldOf[id]]));
	nodeCount++;
}
const header = Buffer.alloc(4);
header.writeUInt32LE(nodeCount);
const sizes = [];
sizes.push(gz('more.json.gz', Buffer.from(JSON.stringify(minor))));
sizes.push(gz('credits.json.gz', Buffer.from(JSON.stringify(credits))));
sizes.push(gz('nodes.bin.gz', Buffer.concat([header, Buffer.from(varints)])));
sizes.push(gz('names.txt.gz', Buffer.from(names.join('\n'), 'utf8')));
sizes.push(gz('clade-ages.bin.gz', Buffer.from(new Uint16Array(cladeAges).buffer)));

// ───────────────────────── everyday names ─────────────────────────
// The names people use for a species or a group (scripts/common-names.json.gz,
// gathered by fetch-common-names.mjs), filed for the search under their words:
// common/<two letters>.json.gz holds every name with a word that begins with
// those letters, each species or group as [first species, count, scientific
// name, how well known, name, ...]. Its usual name is as written; any other has
// a leading "~", or "=" if it is a scientific name it used to go by. A name is
// filed under its first word always, and under each later word only among the
// best known names that have it (the search shows a few dozen results, and
// "moth" is in four thousand names). See "Everyday names" in scripts/README.md.
rmSync(join(OUT, 'common'), { recursive: true, force: true });
/** the two-letter beginnings there is a file for */
let commonShards = [];
const COMMON_NAMES = join(ROOT, 'scripts/common-names.json.gz');
if (existsSync(COMMON_NAMES)) {
	const { taxa } = JSON.parse(gunzipSync(readFileSync(COMMON_NAMES)).toString('utf8'));
	// Where each is on this map: a node of the tree by its id, or (a species the
	// tree splits into subspecies or strains) wherever the most of those lie together.
	const split = new Set(taxa.filter((t) => typeof t[0] === 'string').map((t) => t[0]));
	const runs = split.size ? splitSpecies(N, (rank) => tree.label(leafAt[rank]).name, split) : new Map();
	const entries = []; // [first species, count, scientific name, how well known, name, ...]
	for (const [key, known, ...names] of taxa) {
		const marked = names.map((name, k) => (k === 0 || name.startsWith('=') ? name : `~${name}`));
		if (typeof key === 'number') {
			const id = index.byOtt.get(key);
			if (id !== undefined) entries.push([start[id], tips[id], tree.label(id).name, known, ...marked]);
		} else if (runs.has(key)) entries.push([...runs.get(key), key, known, ...marked]);
	}
	entries.sort((a, b) => a[0] - b[0] || b[1] - a[1]);

	const filed = new Map(); // two letters -> entry -> its names filed there
	const put = (word, k, name) => {
		const key = shardOf(word);
		if (!key) return;
		let shard = filed.get(key);
		if (!shard) filed.set(key, (shard = new Map()));
		const names = shard.get(k);
		if (!names) shard.set(k, [name]);
		else if (!names.includes(name)) names.push(name);
	};
	const later = new Map(); // word -> the names that have it after their first word
	let nameCount = 0;
	entries.forEach((e, k) => {
		for (const name of e.slice(4)) {
			nameCount++;
			const words = nameWords(name.replace(/^[=~]/, ''));
			if (!words.length) continue;
			put(words[0], k, name);
			for (const word of new Set(words.slice(1))) {
				if (word.length < 3 || word === words[0] || FILLER_WORDS.has(word)) continue;
				const list = later.get(word);
				if (list) list.push([k, name]);
				else later.set(word, [[k, name]]);
			}
		}
	});
	for (const [word, list] of later) {
		list.sort((p, q) => entries[q[0]][3] - entries[p[0]][3] || p[1].length - q[1].length || (p[1] < q[1] ? -1 : p[1] > q[1] ? 1 : 0) || p[0] - q[0]);
		for (const [k, name] of list.slice(0, NAMES_PER_WORD)) put(word, k, name);
	}
	if (filed.size) mkdirSync(join(OUT, 'common'), { recursive: true });
	let commonBytes = 0;
	let largest = 0;
	for (const [key, shard] of filed) {
		const rows = [...shard].sort((p, q) => p[0] - q[0]).map(([k, names]) => [...entries[k].slice(0, 4), ...names]);
		const buf = gzipSync(Buffer.from(JSON.stringify(rows)), { level: 9 });
		writeFileSync(join(OUT, 'common', `${key}.json.gz`), buf);
		commonBytes += buf.length;
		largest = Math.max(largest, buf.length);
	}
	commonShards = [...filed.keys()].sort();
	log(
		`everyday names: ${nameCount} names of ${entries.length} species and groups on this map, in ${commonShards.length} files ` +
			`(${(commonBytes / 1048576).toFixed(1)} MB, the largest ${(largest / 1024).toFixed(0)} KB)`,
	);
}

// ───────────────────────── search index & embeddings ─────────────────────────
{
	const M = medallions.length;
	if (M > 65535) throw new Error(`Too many medallions for uint16 index: ${M}`);
	const medalIdxByKey = new Map(medallions.map((m, i) => [m.key, i]));
	const searchMedals = medallions.map((m) => [m.key, m.s, m.n, m.label || null, m.sci || null, m.p || (m.img ? 1 : 0)]);

	// Additional Wikidata English common names for unpictured clades
	const common = [];
	const wdPath = join(ROOT, 'scripts/.cache/wikidata.json');
	if (existsSync(wdPath)) {
		const wd = JSON.parse(readFileSync(wdPath, 'utf8'));
		for (const id of tree.order) {
			if (tree.isLeaf(id) || tree.mrca[id] || medallionNodes.has(id)) continue;
			const l = tree.label(id);
			const rec = l.ott ? wd[l.ott] : null;
			if (!rec) continue;
			const wdLabel = rec.label && !/^Q\d+$/.test(rec.label) && rec.label.toLowerCase() !== l.name.toLowerCase() ? rec.label : null;
			const label = rec.common || wdLabel;
			if (!label) continue;
			common.push([start[id], tips[id], label[0].toUpperCase() + label.slice(1), l.name]);
		}
	}

	const embMetaPath = join(ROOT, 'scripts/.cache/search-embeddings.json');
	const embBinPath = join(ROOT, 'scripts/.cache/search-embeddings.bin');
	let words = [];
	let synonyms = {};
	let postings = [];
	let medalWords = Array.from({ length: M }, () => []);
	let featuredWords = [];
	let thresholds = { cos: 0.275, margin: 0.020, z: 2.35 };

	if (existsSync(embMetaPath) && existsSync(embBinPath)) {
		const embMeta = JSON.parse(readFileSync(embMetaPath, 'utf8'));
		const embBin = readFileSync(embBinPath);
		const dim = embMeta.dim || 512;
		words = embMeta.words || [];
		synonyms = embMeta.synonyms || {};
		thresholds = embMeta.thresholds || thresholds;
		const W_WORDS = words.length;

		const rawPostings = Array.from({ length: W_WORDS }, () => []);
		for (const [key, entry] of Object.entries(embMeta.entries || {})) {
			const mIdx = medalIdxByKey.get(key);
			if (mIdx === undefined) continue;
			const top = [];
			for (const [wIdx, scoreU8, photoIdx] of entry.tags || []) {
				if (wIdx < 0 || wIdx >= W_WORDS) continue;
				rawPostings[wIdx].push([mIdx, scoreU8, photoIdx]);
				if (top.length < 10) top.push(wIdx);
			}
			medalWords[mIdx] = top;
		}
		postings = rawPostings.map((list) => {
			list.sort((a, b) => b[1] - a[1] || a[0] - b[0]);
			const flat = [];
			for (const [mIdx, scoreU8, photoIdx] of list) flat.push(mIdx, scoreU8, photoIdx);
			return flat;
		});

		const PREFERRED_CHIPS = [
			'claw', 'eyeball', 'beak', 'tentacle', 'shell', 'horns', 'wing', 'feather',
			'petal', 'mushroom', 'coral', 'stripes', 'spots', 'iridescent', 'spines',
			'scales', 'fur', 'antenna', 'fin', 'spiral', 'translucent', 'bioluminescent',
			'camouflage', 'compound eye', 'talon', 'pincer',
		];
		const usedChip = new Set();
		for (const w of PREFERRED_CHIPS) {
			const idx = words.indexOf(w);
			if (idx >= 0 && postings[idx].length > 0) {
				featuredWords.push(idx);
				usedChip.add(idx);
			}
		}
		for (let i = 0; i < W_WORDS && featuredWords.length < 24; i++) {
			if (!usedChip.has(i) && postings[i].length >= 12) featuredWords.push(i);
		}

		// Pack binary embeddings.bin.gz
		const keptImgs = [];
		for (let i = 0; i < (embMeta.imageOrder?.length || 0); i++) {
			const [key, subIdx] = embMeta.imageOrder[i];
			const mIdx = medalIdxByKey.get(key);
			if (mIdx !== undefined) keptImgs.push([i, mIdx, subIdx]);
		}
		const N_IMG = keptImgs.length;
		const offMedalIdx = 28;
		const offSubIdx = offMedalIdx + N_IMG * 2;
		const offWordQ = (offSubIdx + N_IMG + 3) & ~3;
		const offWordN = offWordQ + W_WORDS * dim;
		const offImgVecs = offWordN + W_WORDS * dim;
		const binOut = Buffer.alloc(offImgVecs + N_IMG * dim);
		const hdr = new Uint32Array(binOut.buffer, binOut.byteOffset, 7);
		hdr[0] = 0x454c4f54; // "TOLE"
		hdr[1] = 1;
		hdr[2] = dim;
		hdr[3] = M;
		hdr[4] = N_IMG;
		hdr[5] = W_WORDS;
		hdr[6] = 0;
		const mIdxArr = new Uint16Array(binOut.buffer, binOut.byteOffset + offMedalIdx, N_IMG);
		const sIdxArr = new Uint8Array(binOut.buffer, binOut.byteOffset + offSubIdx, N_IMG);
		for (let i = 0; i < N_IMG; i++) {
			mIdxArr[i] = keptImgs[i][1];
			sIdxArr[i] = keptImgs[i][2];
		}
		// Copy wordQueryVecs and wordNegVecs
		embBin.copy(binOut, offWordQ, 0, W_WORDS * dim * 2);
		// Copy kept image vectors
		const srcImgBase = W_WORDS * dim * 2;
		for (let i = 0; i < N_IMG; i++) {
			const srcOff = srcImgBase + keptImgs[i][0] * dim;
			embBin.copy(binOut, offImgVecs + i * dim, srcOff, srcOff + dim);
		}
		sizes.push(gz('embeddings.bin.gz', binOut));
	}

	sizes.push(
		gz(
			'search.json.gz',
			Buffer.from(
				JSON.stringify({
					medals: searchMedals,
					common,
					// the files of everyday names there are (common/<two letters>.json.gz), run together
					shards: commonShards.join(''),
					words,
					// which of the words are a kind of living thing ("lion"), not a part or a pattern ("claw")
					kinds: words.flatMap((w, i) => (KIND_WORDS.has(w) ? [i] : [])),
					synonyms,
					postings,
					medalWords,
					featuredWords,
					thresholds,
				}),
			),
		),
	);
}

// ───────────────────────── species names ─────────────────────────
// "Genus epithet" under a clade called "Genus" is stored as "~epithet".
rmSync(join(OUT, 'species'), { recursive: true, force: true });
mkdirSync(join(OUT, 'species'), { recursive: true });
let speciesBytes = 0;
const nameOf = new Map();
const cladeName = (id) => {
	let v = nameOf.get(id);
	if (v === undefined) {
		v = tree.label(id).name;
		nameOf.set(id, v);
	}
	return v;
};
// A species whose genus is not one branch of the tree (the oaks, the maples, a
// fifth of all species) lies under some larger group, with its name in full.
// The page finds a species by its genus, so genera.json.gz says, chunk by
// chunk, which such genera have species there: nothing else leads from
// "Plinia cauliflora" to the chunk that holds it.
const GENUS = /^(?:Candidatus )?[A-Z][a-z-]+$/;
const strayGenera = [];
for (let c0 = 0, chunk = 0; c0 < N; c0 += SPECIES_CHUNK, chunk++) {
	const lines = [];
	const genera = new Set();
	for (let i = c0; i < Math.min(N, c0 + SPECIES_CHUNK); i++) {
		const leaf = leafAt[i];
		const nm = tree.label(leaf).name;
		const pn = cladeName(tree.namedParent[leaf]);
		if (nm.startsWith(pn + ' ')) {
			lines.push('~' + nm.slice(pn.length + 1));
			continue;
		}
		lines.push(nm);
		const words = nm.split(' ');
		const genus = words[0] === 'Candidatus' && words.length >= 3 ? `${words[0]} ${words[1]}` : words[0];
		if (words.length >= 2 && GENUS.test(genus)) genera.add(genus);
	}
	strayGenera.push([...genera].sort().join('\n'));
	const buf = gzipSync(Buffer.from(lines.join('\n'), 'utf8'), { level: 9 });
	writeFileSync(join(OUT, 'species', `${chunk}.txt.gz`), buf);
	speciesBytes += buf.length;
}
sizes.push(`species/* ${(speciesBytes / 1048576).toFixed(1)} MB in ${Math.ceil(N / SPECIES_CHUNK)} chunks`);
sizes.push(gz('genera.json.gz', Buffer.from(JSON.stringify(strayGenera))));

// ───────────────────────── when each species lived ─────────────────────────
// In the same chunks as the names: the beginning and end of each species (log
// scale, see encodeAge in src/atlas/shared/eras.js; an end of 0 is a species
// still alive) as two runs of uint16, then a byte saying what they rest on.
rmSync(join(OUT, 'ages'), { recursive: true, force: true });
mkdirSync(join(OUT, 'ages'), { recursive: true });
let agesBytes = 0;
for (let c0 = 0, chunk = 0; c0 < N; c0 += SPECIES_CHUNK, chunk++) {
	const count = Math.min(N, c0 + SPECIES_CHUNK) - c0;
	const out = Buffer.alloc(count * 5);
	const starts = new Uint16Array(out.buffer, out.byteOffset, count);
	const ends = new Uint16Array(out.buffer, out.byteOffset + count * 2, count);
	for (let k = 0; k < count; k++) {
		const i = oldOf[leafAt[c0 + k]];
		starts[k] = encodeAge(life.start[i]);
		ends[k] = life.extinct[i] ? Math.max(1, encodeAge(life.end[i])) : 0;
		out[count * 4 + k] = life.kind[i];
	}
	const buf = gzipSync(out, { level: 9 });
	writeFileSync(join(OUT, 'ages', `${chunk}.bin.gz`), buf);
	agesBytes += buf.length;
}
sizes.push(`ages/* ${(agesBytes / 1048576).toFixed(1)} MB`);

// ───────────────────────── species relationships ─────────────────────────
let relationsMeta = undefined;
const relationsPath = join(ROOT, 'scripts/relations.json.gz');
if (existsSync(relationsPath)) {
	const relJson = JSON.parse(gunzipSync(readFileSync(relationsPath)).toString('utf8'));
	const speciesRes = buildSpeciesResolver(tree);
	const dedup = new Map();
	for (const rec of relJson.records || []) {
		const typeCode = TYPE_CODE_BY_NAME[rec.type];
		if (typeCode === undefined) continue;
		const a = speciesRes.byOtt.get(rec.sourceOtt) || speciesRes.resolve(rec.sourceName);
		const b = speciesRes.byOtt.get(rec.targetOtt) || speciesRes.resolve(rec.targetName);
		if (!a || !b || a.rank === b.rank) continue;
		let srcRank = a.rank;
		let dstRank = b.rank;
		if (!rec.directed && srcRank > dstRank) {
			srcRank = b.rank;
			dstRank = a.rank;
		}
		const r0 = Math.min(srcRank, dstRank);
		const r1 = Math.max(srcRank, dstRank);
		const catKey = `${categoryIndexOf(typeCode)}:${r0}:${r1}`;
		let mask = 0;
		for (const s of rec.sources || []) mask |= SOURCE_BITS[s] || 0;
		const weight = Math.min(255, Math.max(1, Number(rec.evidenceCount) || 1));
		const prev = dedup.get(catKey);
		if (!prev) {
			dedup.set(catKey, {
				sourceRank: srcRank,
				targetRank: dstRank,
				typeCode,
				directed: !!rec.directed,
				sourcesMask: mask,
				weight,
			});
		} else {
			prev.sourcesMask |= mask;
			prev.weight = Math.min(255, prev.weight + weight);
		}
	}
	const edges = [...dedup.values()];
	edges.sort(
		(x, y) =>
			categoryIndexOf(x.typeCode) - categoryIndexOf(y.typeCode) ||
			x.sourceRank - y.sourceRank ||
			x.targetRank - y.targetRank,
	);
	const counts = [0, 0, 0];
	for (const e of edges) counts[categoryIndexOf(e.typeCode)]++;
	sizes.push(gz('relations.bin.gz', encodeRelationsBinary(edges)));
	relationsMeta = { symbiosis: counts[0], parasitism: counts[1], diet: counts[2] };
	log(`relations: ${counts[0]} symbiosis, ${counts[1]} parasitism, ${counts[2]} diet edges baked`);
}

// ───────────────────────── textures + meta ─────────────────────────
// Stored per species in curve order rather than as images: neighbours along
// the curve are relatives, so this compresses several times better, and the
// page already knows where each species sits.
const colorLin = new Uint8Array(N * 3);
const borderLin = new Uint8Array(N * 3);
for (let i = 0; i < N; i++) {
	const o = (row[i] * W + col[i]) * 4;
	colorLin.set(colors.subarray(o, o + 3), i * 3);
	borderLin.set(border.subarray(o, o + 3), i * 3);
}
sizes.push(gz('colors.bin.gz', colorLin));
sizes.push(gz('borders.bin.gz', borderLin));
writeFileSync(
	join(OUT, 'meta.json'),
	JSON.stringify({
		source: PAST
			? 'Open Tree of Life synthetic tree v16.1, with fossil species from the Paleobiology Database'
			: 'Open Tree of Life synthetic tree v16.1',
		era: { id: ERA.id, at: ERA.at },
		species: N,
		clades: nodeCount,
		layout: { order: CURVE_ORDER, landmasses: arrangement },
		width: W,
		height: H,
		speciesChunk: SPECIES_CHUNK,
		...(relationsMeta ? { relations: relationsMeta } : {}),
		taxonIds: writeTaxonIds(tree, curatedIds, OUT, SPECIES_CHUNK),
	}),
);
log('wrote ' + sizes.join(', '));

// ───────────────────────── preview (for eyeballing the build) ─────────────────────────
{
	const px = Buffer.alloc(W * H * 3);
	for (let t = 0; t < W * H; t++) {
		const land = colors[t * 4 + 3] > 0;
		const s = border[t * 4 + 3];
		let r = land ? colors[t * 4] : 10;
		let g = land ? colors[t * 4 + 1] : 13;
		let b = land ? colors[t * 4 + 2] : 20;
		if (land && s >= 138) {
			const k = s >= 190 ? 0.25 : 0.6;
			r *= k;
			g *= k;
			b *= k;
		}
		px[t * 3] = r;
		px[t * 3 + 1] = g;
		px[t * 3 + 2] = b;
	}
	const circles = medallions
		.filter((m) => m.tier === 1 && m.b !== undefined && m.r >= 6)
		.map((m) => `<circle cx="${m.x}" cy="${m.y / SQRT3_2}" r="${m.r}" fill="none" stroke="#fff" stroke-opacity="0.85" stroke-width="2"/>`)
		.join('');
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">${circles}</svg>`;
	await sharp(px, { raw: { width: W, height: H, channels: 3 } })
		.composite([{ input: Buffer.from(svg) }])
		.png()
		.toFile(PREVIEW);
	log(`preview: ${PREVIEW}`);
}
