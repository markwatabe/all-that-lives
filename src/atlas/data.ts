// Loading and decoding of the baked atlas data (see scripts/build-atlas.mjs).

import { eraById, eraDataDir } from './shared/eras.js';

export const BASE = '/tol/';
/** The moment the map shows, from the address (`?era=66ma`); today's map without one. */
export const ERA = eraById(typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('era'));
/** Where that era's map data lives, under BASE. */
export const DATA = eraDataDir(ERA.id);

export interface Meta {
	source: string;
	species: number;
	clades: number;
	/**
	 * How the cells are laid out: the order of the Gosper curve, and the map's
	 * landmasses (the continents, and the few small islands of lineages that
	 * belong to none). Each is [first species, where its stretch of the curve
	 * starts, sixths of a turn, shift in q, shift in r] and runs up to the first
	 * species of the next. They are listed in the order of the tree, which is
	 * not how they lie: Bacteria are in the west of the map, then Archaea, then
	 * complex-celled life, its small lineages west of its three kingdoms. All
	 * stand on one line.
	 */
	layout: { order: number; landmasses: [number, number, number, number, number][] };
	width: number;
	height: number;
	speciesChunk: number;
	relations?: { symbiosis: number; parasitism: number; diet?: number };
	/** the moment this map shows (millions of years ago) */
	era?: { id: string; at: number };
}

export interface Medallion {
	key: string;
	label: string | null;
	sci: string | null;
	/** 1: hand-picked group with a large photo; 2: one of the long tail, with a small tile */
	tier: 1 | 2;
	/** first species (map order) and species count */
	s: number;
	n: number;
	/** centre and radius of its photo disc, in cells */
	x: number;
	y: number;
	r: number;
	/**
	 * Zoom (CSS pixels per cell) at which the disc appears. From there on it is
	 * clear of every other disc, so it never has to go away again. Absent for a
	 * group with no disc on the map: the few so large that the opening view is
	 * already inside them, and the landmasses that are named there instead (the
	 * regions, and the continents among the areas marked `out`).
	 */
	b?: number;
	/** bounding box of the territory, in cells */
	box: [number, number, number, number];
	/**
	 * Curated photo: atlas page `a`, slot `i`, plus a large crop when `hero`.
	 * Long-tail photo: a tile of its own at img/t/<ott id>.webp; or, for a fossil
	 * on a map of the past, a rendition served by Wikimedia at `u`, of which the
	 * square [u0, v0, width, height] (in its own 0-1 coordinates) is shown.
	 */
	img: { a: number; i: number; hero: boolean } | { t: 1; u?: string; c?: [number, number, number, number] } | null;
	/** total photo count when this entry has secondary photos beyond its cover photo */
	p?: number;
	/** one of the major areas, whose name is written on the map in the water beside it */
	out?: 1;
	/**
	 * Bottom spanning label tier: 1 for a region (Bacteria, Archaea,
	 * complex-celled life) in the bottom row, 2 for a continent (Animals)
	 * written on its own rule above its region.
	 */
	span?: 1 | 2;
}

export interface PhotoCredit {
	artist?: string;
	license?: string;
	licenseUrl?: string;
	/** the file's page on Wikimedia Commons */
	page?: string;
	/** a mid-size rendition served by Wikimedia */
	thumb?: string;
	/** relative path inside img/ for secondary photos */
	local?: string;
}

/** Author and licence of a photo, keyed by its group in credits.json.gz. */
export interface Credit extends PhotoCredit {
	/**
	 * Set for a group pictured by a collage: the groups whose photos it is made
	 * of, the middle one first. Its own photo is then described above only if it
	 * is shown somewhere, as a piece of another group's collage.
	 */
	parts?: string[];
	/** Additional photos beyond the cover photo (for collages, index 0 is its own single organism photo). */
	more?: PhotoCredit[];
}

export interface SearchIndex {
	/** [key, s, n, label, sci, photoCount] */
	medals: [string, number, number, string | null, string | null, number][];
	/** [s, n, commonLabel, sci] for unpictured clades with English Wikidata labels */
	common: [number, number, string, string][];
	/**
	 * Which files of everyday names there are (common/<two letters>.json.gz, see
	 * CommonEntry): their two-letter names, run together.
	 */
	shards?: string;
	words: string[];
	/** Which of `words` are a kind of living thing ("lion", "orchid") rather than a part, a pattern or a colour: their indices. */
	kinds?: number[];
	synonyms: Record<string, number>;
	/** Per word index: flat triples [medalIdx, scoreU8, photoIdx, ...] */
	postings: number[][];
	/** Per medal index: top visual word indices from its photo superset */
	medalWords: number[][];
	featuredWords: number[];
	thresholds: { cos: number; margin: number; z?: number };
}

/**
 * A species or group and its everyday names, in a file of common/: [first
 * species, count, scientific name, how well known (the sitelinks of its
 * Wikidata item), name, ...]. A file holds the names with a word that begins
 * with its two letters (see shared/names.js). The usual name of the species is
 * as written; another of its names has a leading "~", or "=" if it is a
 * scientific name the species used to go by.
 */
export type CommonEntry = [number, number, string, number, ...string[]];

export interface EmbeddingPack {
	dim: number;
	numMedals: number;
	numImages: number;
	numWords: number;
	photoMedalIdx: Uint16Array;
	photoSubIdx: Uint8Array;
	wordQueryVecs: Int8Array;
	wordNegVecs: Int8Array;
	imageVecs: Int8Array;
}

export function decodeEmbeddings(bytes: Uint8Array): EmbeddingPack {
	const aligned = bytes.byteOffset % 4 === 0 ? bytes : new Uint8Array(bytes);
	const buf = aligned.buffer;
	const base = aligned.byteOffset;
	const hdr = new Uint32Array(buf, base, 7);
	if (hdr[0] !== 0x454c4f54) throw new Error('Invalid embeddings binary');
	const dim = hdr[2];
	const numMedals = hdr[3];
	const numImages = hdr[4];
	const numWords = hdr[5];
	const offMedalIdx = 28;
	const offSubIdx = offMedalIdx + numImages * 2;
	const offWordQ = (offSubIdx + numImages + 3) & ~3;
	const offWordN = offWordQ + numWords * dim;
	const offImgVecs = offWordN + numWords * dim;
	return {
		dim,
		numMedals,
		numImages,
		numWords,
		photoMedalIdx: new Uint16Array(buf, base + offMedalIdx, numImages),
		photoSubIdx: new Uint8Array(buf, base + offSubIdx, numImages),
		wordQueryVecs: new Int8Array(buf, base + offWordQ, numWords * dim),
		wordNegVecs: new Int8Array(buf, base + offWordN, numWords * dim),
		imageVecs: new Int8Array(buf, base + offImgVecs, numImages * dim),
	};
}

export async function fetchBytes(path: string): Promise<Uint8Array> {
	const res = await fetch(BASE + path);
	if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
	const buf = new Uint8Array(await res.arrayBuffer());
	// Files are stored gzipped. Some hosts send them with Content-Encoding (the
	// browser then hands us plain bytes), others as opaque files; handle both.
	if (buf[0] === 0x1f && buf[1] === 0x8b) {
		const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
		return new Uint8Array(await new Response(stream).arrayBuffer());
	}
	return buf;
}

export async function fetchText(path: string): Promise<string> {
	return new TextDecoder().decode(await fetchBytes(path));
}

export async function fetchJson<T>(path: string): Promise<T> {
	const res = await fetch(BASE + path);
	if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
	return res.json() as Promise<T>;
}

/**
 * Rebuilds the two map textures from their per-species form.
 *
 * Colours become RGBA (alpha marks land). Borders become RGBA too: the
 * importance of each cell's east, north-east and north-west edge, with their
 * maximum in alpha. An ocean cell owns the coastline edges on those three
 * sides, which are implied rather than stored.
 */
export function unpackMap(
	W: number,
	H: number,
	col: Int16Array,
	row: Int16Array,
	grid: Uint32Array,
	colorLin: Uint8Array,
	borderLin: Uint8Array,
) {
	const N = col.length;
	const colors = new Uint8Array(W * H * 4);
	const borders = new Uint8Array(W * H * 4);
	for (let i = 0, s = 0; i < N; i++, s += 3) {
		const o = (row[i] * W + col[i]) * 4;
		colors[o] = colorLin[s];
		colors[o + 1] = colorLin[s + 1];
		colors[o + 2] = colorLin[s + 2];
		colors[o + 3] = 255;
		const e = borderLin[s];
		const ne = borderLin[s + 1];
		const nw = borderLin[s + 2];
		borders[o] = e;
		borders[o + 1] = ne;
		borders[o + 2] = nw;
		borders[o + 3] = Math.max(e, ne, nw);
	}
	for (let r = 0; r < H; r++) {
		const odd = r & 1;
		for (let c = 0; c < W; c++) {
			const t = r * W + c;
			if (grid[t]) continue;
			let coast = false;
			if (c + 1 < W && grid[t + 1]) {
				borders[t * 4] = 255;
				coast = true;
			}
			if (r + 1 < H) {
				const ne = c + odd;
				const nw = c + odd - 1;
				if (ne < W && grid[t + W + odd]) {
					borders[t * 4 + 1] = 255;
					coast = true;
				}
				if (nw >= 0 && grid[t + W + odd - 1]) {
					borders[t * 4 + 2] = 255;
					coast = true;
				}
			}
			if (coast) borders[t * 4 + 3] = 255;
		}
	}
	return { colors, borders };
}

/** Every named clade as a half-open interval of species, in tree order. */
export interface Clades {
	count: number;
	start: Uint32Array;
	tips: Uint32Array;
	parent: Int32Array;
	names: string[];
}

export function decodeClades(bytes: Uint8Array, namesText: string): Clades {
	const count = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true);
	const start = new Uint32Array(count);
	const tips = new Uint32Array(count);
	const parent = new Int32Array(count);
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
	// Intervals arrive parent-before-child, so a stack recovers the hierarchy.
	const stack: number[] = [];
	let prev = 0;
	for (let i = 0; i < count; i++) {
		prev += varint();
		start[i] = prev;
		tips[i] = varint();
		while (stack.length && start[stack[stack.length - 1]] + tips[stack[stack.length - 1]] <= prev) stack.pop();
		parent[i] = stack.length ? stack[stack.length - 1] : -1;
		stack.push(i);
	}
	return { count, start, tips, parent, names: namesText.split('\n') };
}

/** Deepest named clade containing the species at `rank`. */
export function cladeAt(c: Clades, rank: number): number {
	let lo = 0;
	let hi = c.count;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (c.start[mid] <= rank) lo = mid + 1;
		else hi = mid;
	}
	let i = lo - 1;
	while (i >= 0 && c.start[i] + c.tips[i] <= rank) i = c.parent[i];
	return i;
}
