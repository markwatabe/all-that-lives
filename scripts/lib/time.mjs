// When each species lived: which are extinct, when each began and ended, and
// the tree as it stood at a moment in the past. Reads scripts/time.json.gz
// (written by fetch-time.mjs) and the hand-kept scripts/time-curated.txt and
// scripts/clade-ages.txt. See "Time" in scripts/README.md.
//
// Ages are in millions of years ago (Ma) throughout.

import { existsSync, readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { parseNewick } from './newick.mjs';
import { TREE_PATH, buildTree, newickSource } from './tree.mjs';
import { indexTree } from './curated.mjs';
import { AGE_KIND, PRESENT_YEAR } from '../../src/atlas/shared/eras.js';

/** What time.json.gz records of a species already on the map (bit flags). */
export const FLAG = {
	/** the Open Tree Taxonomy flags it extinct (or its group) */
	ottExtinct: 1,
	/** PBDB lists it as extinct */
	pbdbExtinct: 2,
	/** PBDB lists it as living */
	pbdbExtant: 4,
	/** Wikidata gives it the IUCN status Extinct, or a date of extinction */
	wikidataExtinct: 8,
	/** Wikidata gives it an IUCN status other than Extinct */
	wikidataAlive: 16,
	/** Extinct in the Wild: alive, in captivity */
	wikidataWild: 32,
};

const ROOT = new URL('../../', import.meta.url).pathname;
const TIME_PATH = `${ROOT}scripts/time.json.gz`;
const CURATED_PATH = `${ROOT}scripts/time-curated.txt`;
const CLADE_AGES_PATH = `${ROOT}scripts/clade-ages.txt`;

// ── the dating model (see "Time" in scripts/README.md)
/** The last universal common ancestor of all cellular life. */
const ROOT_AGE = 4200;
/**
 * How old a species typically is, where the tree resolves nothing finer. For
 * complex cells, a couple of million years (sister species of mammals, birds
 * and insects mostly split one to a few million years ago). For bacteria and
 * archaea, whose named species differ by about 5% of their genomes, about ten
 * times that, at the rates that put Escherichia and Salmonella apart some
 * 100-140 million years ago.
 */
const SPECIES_AGE = { eukaryote: 2, prokaryote: 10 };
/** No estimate goes further back than this; a fossil can. */
const SPECIES_CAP = { eukaryote: 20, prokaryote: 50 };
/** An extinct species known only from fossils near its end lived at least this long. */
const MIN_SPAN = 1;
const BACTERIA_OTT = 844192;
const ARCHAEA_OTT = 996421;

const toMa = (year) => (PRESENT_YEAR - year) / 1e6;

/** Reads "1662", "1662 CE", "40,000 years ago", "66 million years ago" as Ma. */
function parseWhen(text, line) {
	const t = text.trim().replace(/,/g, '');
	let m = /^(-?\d+)( CE| AD)?$/.exec(t);
	if (m) return { ma: toMa(Number(m[1])), year: Number(m[1]) };
	m = /^(-?\d+) BCE$/.exec(t);
	if (m) return { ma: toMa(-Number(m[1])), year: null };
	m = /^([\d.]+) (thousand |million |billion )?years? ago$/.exec(t);
	if (m) {
		const scale = { 'thousand ': 1e3, 'million ': 1e6, 'billion ': 1e9 }[m[2] ?? ''] ?? 1;
		return { ma: (Number(m[1]) * scale) / 1e6, year: null };
	}
	throw new Error(`time-curated.txt: cannot read "${text}" in: ${line}`);
}

/**
 * scripts/time-curated.txt: `species | extinct <when>`, `species | began <when>`
 * or `species | lived <when> to <when>`, then a note.
 * @returns {Map<string, { start?: number, end?: number, year?: number | null }>}
 */
export function parseTimeCurated(path = CURATED_PATH) {
	const out = new Map();
	if (!existsSync(path)) return out;
	for (const line of readFileSync(path, 'utf8').split('\n')) {
		const t = line.trim();
		if (!t || t.startsWith('#')) continue;
		const [name, what] = t.split('|').map((s) => s.trim());
		if (!name || !what) throw new Error(`Bad time-curated line: ${line}`);
		const rec = out.get(name) ?? {};
		let m;
		if ((m = /^extinct (.+)$/.exec(what))) {
			const w = parseWhen(m[1], line);
			rec.end = w.ma;
			rec.year = w.year;
		} else if ((m = /^began (.+)$/.exec(what))) rec.start = parseWhen(m[1], line).ma;
		else if ((m = /^lived (.+) to (.+)$/.exec(what))) {
			rec.start = parseWhen(m[1], line).ma;
			const w = parseWhen(m[2], line);
			rec.end = w.ma;
			rec.year = w.year;
		} else throw new Error(`time-curated.txt: expected "extinct", "began" or "lived" in: ${line}`);
		out.set(name, rec);
	}
	return out;
}

/** scripts/clade-ages.txt: `group | crown age in Ma | note`, the group named as in curated.txt. */
export function parseCladeAges(path = CLADE_AGES_PATH) {
	const out = [];
	if (!existsSync(path)) return out;
	for (const line of readFileSync(path, 'utf8').split('\n')) {
		const t = line.trim();
		if (!t || t.startsWith('#')) continue;
		const [spec, age] = t.split('|').map((s) => s.trim());
		if (!spec || !(Number(age) > 0)) throw new Error(`Bad clade-ages line: ${line}`);
		out.push({ spec, age: Number(age) });
	}
	return out;
}

export function loadTimeData(path = TIME_PATH) {
	return existsSync(path) ? JSON.parse(gunzipSync(readFileSync(path)).toString('utf8')) : null;
}

/**
 * The Newick tree with the fossils that time.json.gz adds: its groups, then its
 * species, numbered after the tree's own nodes (each still after its parent).
 */
function augment(raw, data) {
	const base = newickSource(raw);
	if (!data) return { src: base, groups: 0, fossils: 0 };
	const byOtt = new Map();
	for (let i = 0; i < raw.n; i++) {
		if (raw.childCount[i] === 0 || base.isMrca(i)) continue;
		const ott = base.label(i).ott;
		if (ott) byOtt.set(ott, i);
	}
	const G = data.groups.length;
	const F = data.fossils.length;
	const n = raw.n + G + F;
	const parent = new Int32Array(n);
	parent.set(raw.parent);
	const childCount = new Uint32Array(n);
	childCount.set(raw.childCount);
	const names = new Array(G + F);
	const resolve = (ref) => (ref < 0 ? (byOtt.get(-ref) ?? 0) : raw.n + ref);
	const attach = (id, ref, name) => {
		const p = resolve(ref);
		parent[id] = p;
		childCount[p]++;
		names[id - raw.n] = name;
	};
	data.groups.forEach(([name, ref], k) => attach(raw.n + k, ref, name));
	data.fossils.forEach((f, k) => attach(raw.n + G + k, f[1], f[0]));
	return {
		groups: G,
		fossils: F,
		src: {
			n,
			parent,
			childCount,
			label: (i) => (i < raw.n ? base.label(i) : { name: names[i - raw.n], ott: 0, raw: names[i - raw.n] }),
			isMrca: (i) => (i < raw.n ? base.isMrca(i) : false),
		},
	};
}

/**
 * All of life, living and extinct: the tree with the fossils added, and for
 * every species whether it is extinct and when it began and ended.
 *
 * @returns {{
 *   tree: ReturnType<typeof buildTree>,
 *   src: { n: number, parent: Int32Array, childCount: Uint32Array, label: Function, isMrca: Function },
 *   extinct: Uint8Array, start: Float64Array, end: Float64Array, endLow: Float64Array,
 *   kind: Uint8Array, nodeAge: Float32Array, stats: Record<string, number>,
 * }}
 */
export function loadLife({ log = () => {} } = {}) {
	const raw = parseNewick(TREE_PATH);
	const data = loadTimeData();
	const { src, groups, fossils } = augment(raw, data);
	const tree = buildTree(src);
	const { n } = src;
	const { parent, childCount } = src;
	const index = indexTree(tree);
	const curated = parseTimeCurated();
	const stats = { groups, fossils };

	// ── what is known of each species
	const extinct = new Uint8Array(n);
	const start = new Float64Array(n); // filled in below
	const end = new Float64Array(n); // 0: still alive; NaN: extinct, when unknown
	const endLow = new Float64Array(n); // the latest it can have died out (for "alive at")
	const fea = new Float64Array(n).fill(NaN); // its oldest fossil
	const kind = new Uint8Array(n);
	const setEnd = (i, rec) => {
		// rec: [fea, fla, lea, lla, year] as in time.json.gz
		const [, , lea, lla, year] = rec;
		if (year !== null && year !== undefined) {
			if (year === 0) {
				end[i] = toMa(1750);
				endLow[i] = 0;
				kind[i] |= AGE_KIND.endSince1500;
			} else {
				end[i] = toMa(year);
				endLow[i] = Math.max(0, toMa(year));
				kind[i] |= AGE_KIND.endYear;
			}
		} else if (lla !== null && lla !== undefined) {
			end[i] = lla > 0 ? lla : (lea ?? 0.0117) / 2;
			endLow[i] = lla;
			kind[i] |= AGE_KIND.endFossil;
		} else {
			end[i] = NaN;
			endLow[i] = NaN;
		}
	};
	if (data) {
		const tipByOtt = new Map();
		for (let i = 0; i < raw.n; i++) if (childCount[i] === 0) tipByOtt.set(tree.label(i).ott, i);
		for (const [ott, flags, f0, f1, l0, l1, year] of data.tips) {
			const i = tipByOtt.get(ott);
			if (i === undefined) continue;
			if (f0 !== null) fea[i] = f0;
			const alive = flags & (FLAG.pbdbExtant | FLAG.wikidataAlive | FLAG.wikidataWild);
			const fossilsEnd = (flags & FLAG.pbdbExtinct) && l1 !== null && l1 > 0;
			if ((flags & FLAG.wikidataExtinct) || (!alive && ((flags & FLAG.ottExtinct) || fossilsEnd))) {
				extinct[i] = 1;
				setEnd(i, [f0, f1, l0, l1, flags & FLAG.wikidataExtinct ? year : null]);
			}
		}
		const first = raw.n + groups;
		data.fossils.forEach((f, k) => {
			const i = first + k;
			extinct[i] = 1;
			if (f[2] !== null) fea[i] = f[2];
			setEnd(i, [f[2], f[3], f[4], f[5], f[6]]);
		});
	}
	// Dated by hand: these win over everything above. A species the tree splits
	// into subspecies gives its dates to each of them.
	/** The leaves a hand-kept name stands for. */
	const curatedLeaves = (name) => {
		const id = index.byName.get(name);
		if (id === undefined) return [];
		if (childCount[id] === 0) return [id];
		if (tree.tips[id] > 50) return []; // (a genus or larger: not a species)
		const out = [];
		for (let r = tree.start[id]; r < tree.start[id] + tree.tips[id]; r++) out.push(tree.leafAt[r]);
		return out;
	};
	for (const [name, rec] of curated) {
		const leaves = curatedLeaves(name);
		if (!leaves.length) log(`time-curated.txt: "${name}" is not a species on the tree`);
		for (const i of leaves) {
			kind[i] |= AGE_KIND.curated;
			if (rec.end === undefined) continue;
			extinct[i] = 1;
			kind[i] &= ~(AGE_KIND.endFossil | AGE_KIND.endSince1500 | AGE_KIND.endYear);
			end[i] = rec.end;
			endLow[i] = rec.end;
			if (rec.year !== null && rec.year !== undefined) kind[i] |= AGE_KIND.endYear;
		}
	}

	// ── the age of every group
	// Height: how many branchings lie below a group, a polytomy of k counting
	// as the log2(k) levels it would take to resolve it.
	const H = new Float32Array(n);
	const step = (k) => (k >= 2 ? Math.log2(k) : 0);
	for (let i = n - 1; i > 0; i--) {
		const p = parent[i];
		const h = H[i] + step(childCount[p]);
		if (h > H[p]) H[p] = h;
	}
	// The oldest each group can be: its oldest fossil, and no younger than anything in it.
	const minAge = new Float32Array(n);
	for (let i = 0; i < n; i++) {
		if (childCount[i] === 0) {
			if (!Number.isNaN(fea[i])) minAge[i] = fea[i];
			else if (extinct[i] && end[i] > 0) minAge[i] = end[i];
		}
	}
	if (data) {
		const byOtt = new Map();
		for (let i = 0; i < raw.n; i++) if (childCount[i] > 0 && !tree.mrca[i]) byOtt.set(tree.label(i).ott, i);
		for (const [ott, age] of data.clades) {
			const i = byOtt.get(ott);
			if (i !== undefined && age > minAge[i]) minAge[i] = age;
		}
	}
	for (let i = n - 1; i > 0; i--) if (minAge[i] > minAge[parent[i]]) minAge[parent[i]] = minAge[i];
	// Ages fixed by hand (crown ages from the literature).
	const calib = new Float32Array(n);
	let calibrated = 0;
	for (const { spec, age } of parseCladeAges()) {
		const id = index.find(spec);
		if (id === undefined || childCount[id] === 0) {
			log(`clade-ages.txt: "${spec}" is not a group on the tree`);
			continue;
		}
		calib[id] = age;
		calibrated++;
	}
	stats.calibrated = calibrated;
	// Bacteria and archaea get their own typical species age.
	const prok = new Uint8Array(n);
	{
		const bac = index.find(`ott${BACTERIA_OTT}`);
		const arc = index.find(`ott${ARCHAEA_OTT}`);
		for (let i = 1; i < n; i++) prok[i] = prok[parent[i]] || i === bac || i === arc ? 1 : 0;
	}
	// Top down: a calibrated group takes its age (if the fossils and its parent
	// allow); any other is placed between the nearest calibrated group above it
	// and a typical species, by its height, on a log scale.
	const nodeAge = new Float32Array(n);
	const anchorAge = new Float32Array(n);
	const anchorH = new Float32Array(n);
	nodeAge[0] = Math.max(calib[0] || ROOT_AGE, minAge[0]);
	anchorAge[0] = nodeAge[0];
	anchorH[0] = H[0];
	for (let i = 1; i < n; i++) {
		const p = parent[i];
		const up = nodeAge[p];
		if (childCount[i] === 0) {
			anchorAge[i] = anchorAge[p];
			anchorH[i] = anchorH[p];
			continue;
		}
		if (calib[i]) {
			nodeAge[i] = Math.min(up, Math.max(calib[i], minAge[i]));
			anchorAge[i] = nodeAge[i];
			anchorH[i] = H[i];
			continue;
		}
		anchorAge[i] = anchorAge[p];
		anchorH[i] = anchorH[p];
		const s = prok[i] ? SPECIES_AGE.prokaryote : SPECIES_AGE.eukaryote;
		const a = anchorAge[i];
		const guess = a > s && anchorH[i] > 0 ? s * (a / s) ** Math.min(1, H[i] / anchorH[i]) : a;
		nodeAge[i] = Math.min(up, Math.max(guess, minAge[i]));
	}

	// ── when each species began
	// Its split from its nearest relatives: the age of the first group above it
	// that branches. In a polytomy of k, the split is taken as it would be once
	// resolved. Then capped (no species is that old without a fossil to say so),
	// and never later than its oldest fossil.
	let estimated = 0;
	for (let i = 0; i < n; i++) {
		if (childCount[i] !== 0) continue;
		let q = parent[i];
		while (q > 0 && childCount[q] < 2) q = parent[q];
		const s = prok[i] ? SPECIES_AGE.prokaryote : SPECIES_AGE.eukaryote;
		const a = anchorAge[q];
		const ratio = a > s && anchorH[q] > 0 ? (a / s) ** (1 / anchorH[q]) : 1;
		const k = childCount[q];
		let model = k <= 2 ? nodeAge[q] : Math.max(s * ratio, nodeAge[q] / ratio ** (Math.log2(k) - 1));
		model = Math.min(model, prok[i] ? SPECIES_CAP.prokaryote : SPECIES_CAP.eukaryote, nodeAge[q]);
		const hasFossil = !Number.isNaN(fea[i]);
		if (extinct[i] && hasFossil) {
			// an extinct species: its own fossil record says when
			start[i] = fea[i];
			kind[i] |= AGE_KIND.startFossil;
		} else if (hasFossil && fea[i] >= model) {
			start[i] = fea[i];
			kind[i] |= AGE_KIND.startFossil;
		} else {
			start[i] = model;
			kind[i] |= AGE_KIND.startEstimate;
			estimated++;
		}
		// One known only from fossils near its end (or from history) lived a while
		// before them: then the tree's estimate, or at least MIN_SPAN before its end.
		if (extinct[i] && end[i] > 0 && start[i] < end[i] + MIN_SPAN) {
			start[i] = Math.max(model, end[i] + MIN_SPAN);
			if (kind[i] & AGE_KIND.startFossil) {
				kind[i] &= ~AGE_KIND.startFossil;
				kind[i] |= AGE_KIND.startEstimate;
				estimated++;
			}
		}
	}
	for (const [name, rec] of curated) {
		if (rec.start === undefined) continue;
		for (const i of curatedLeaves(name)) {
			start[i] = rec.start;
			kind[i] &= ~(AGE_KIND.startEstimate | AGE_KIND.startFossil);
		}
	}
	for (let i = 0; i < n; i++) if (extinct[i]) kind[i] |= AGE_KIND.extinct;

	let extinctOnMap = 0;
	let undated = 0;
	for (let i = 0; i < raw.n; i++) if (extinct[i]) extinctOnMap++;
	for (let i = 0; i < n; i++) if (extinct[i] && childCount[i] === 0 && Number.isNaN(end[i])) undated++;
	Object.assign(stats, { extinctOnMap, undated, estimated });
	return { tree, src, extinct, start, end, endLow, kind, nodeAge, stats };
}

/** Whether species `i` was alive `at` Ma (0: now). */
export function aliveAt(life, i, at) {
	if (at === 0) return !life.extinct[i];
	if (Number.isNaN(life.endLow[i])) return false;
	return life.start[i] >= at && (life.extinct[i] ? life.endLow[i] <= at : true);
}

/**
 * The tree as it stood `at` Ma: only the species alive then, and the groups
 * that hold them. Nodes keep their order (each after its parent).
 *
 * @returns {{ tree: ReturnType<typeof buildTree>, oldOf: Int32Array }}
 */
export function treeAt(life, at) {
	const { src } = life;
	const { n, parent, childCount } = src;
	const keep = new Uint8Array(n);
	for (let i = 0; i < n; i++) if (childCount[i] === 0 && aliveAt(life, i, at)) keep[i] = 1;
	for (let i = n - 1; i > 0; i--) if (keep[i]) keep[parent[i]] = 1;
	let m = 0;
	const newOf = new Int32Array(n).fill(-1);
	for (let i = 0; i < n; i++) if (keep[i]) newOf[i] = m++;
	const oldOf = new Int32Array(m);
	const newParent = new Int32Array(m);
	const newCount = new Uint32Array(m);
	for (let i = 0; i < n; i++) {
		if (!keep[i]) continue;
		const j = newOf[i];
		oldOf[j] = i;
		newParent[j] = i === 0 ? -1 : newOf[parent[i]];
		if (i !== 0) newCount[newOf[parent[i]]]++;
	}
	const tree = buildTree({
		n: m,
		parent: newParent,
		childCount: newCount,
		label: (j) => src.label(oldOf[j]),
		isMrca: (j) => src.isMrca(oldOf[j]),
	});
	return { tree, oldOf };
}
