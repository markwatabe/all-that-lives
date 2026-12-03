// Arranges the map's continents.
//
// The largest divisions of life are continents: landmasses of their own, with
// water between them. Each is laid along a stretch of the Gosper curve that it
// has to itself, so inside a continent everything is as it would be on a single
// landmass: every clade one contiguous territory.
//
// The continents stand in a row across the map, simplest life in the west. They
// come in regions, with open ocean between them, far wider than any strait:
// Bacteria, then Archaea, then all of complex-celled life. A region may itself
// fall into sections, set apart by a sound that is narrower than the ocean:
// complex-celled life has its many small lineages in the west and its three
// great kingdoms in the east. Within a section the continents lie close, a
// strait apart. Everything stands on one line: the southernmost shores of all
// the sections are level, so that their names can be written in a row beneath.
//
// This module chooses each continent's stretch of the curve and where it goes:
//
//   1. For every continent, the stretch of the curve that makes the best
//      landmass of its size: compact, and without spurs or inlets (a stretch
//      that begins or ends in the middle of one of the curve's units trails a
//      thin tail). Both are measured for every possible stretch.
//   2. The continents of a section are then set down, the largest first, each
//      where it keeps the section most compact while staying beside its
//      nearest relatives, and never closer to another than the strait allows.
//      Small islands need less water around them than large continents do. A
//      continent may be told which side of another to lie on (plants above
//      fungi, both west of the animals): it then keeps to that side.
//   3. That is tried with the section's largest continent lying each way it
//      can, and the arrangement that lets the whole map show largest on a
//      screen is kept.
//   4. The sections are set in a row, west to east in the order given, on the
//      line they share: nothing of one lies as far east as the westernmost
//      shore of the next, less the water between them.
//
// The result is one line per continent: which stretch of the curve, turned how
// far, moved where. src/atlas/shared/gosper.js lays the cells out from
// that, for the build and for the page alike.

import { DQ, DR, SQRT3_2, walkGosper } from '../../src/atlas/shared/gosper.js';

/** Bump when the method changes, so that arrangements worked out earlier are not reused. */
export const ARRANGEMENT_VERSION = 5;

// A sixth of a turn takes (q, r) to (-r, q + r); these are the six turns.
const TQ = [[1, 0], [0, -1], [-1, -1], [-1, 0], [0, 1], [1, 1]];
const TR = [[0, 1], [1, 1], [1, 0], [0, -1], [-1, -1], [-1, 0]];

/** Narrowest water round a landmass of n cells: about as wide as the landmass, within limits. */
const straitFor = (n, strait) => Math.max(6, Math.min(strait, Math.round(Math.sqrt(n))));

// How an arrangement is judged, and every place a continent might take in it:
// by how large the whole map can then be shown on a wide screen (counted
// twice) and on an upright phone, in CSS pixels (the room each leaves once the
// page's controls, and the names written under the map, have theirs).
const WIDE = [1416, 786];
const UPRIGHT = [366, 634];
/**
 * The room a map of w by h cells asks of those screens, as a length in cells:
 * the smaller, the larger the map shows. Where the map's width is what limits
 * it on both (it is a row of sections, so that is the usual case), this is the
 * width itself; a map so tall that its height limits it counts as wider.
 */
const span = (w, h) => Math.cbrt(WIDE[0] ** 2 * UPRIGHT[0] * Math.max(w / WIDE[0], h / WIDE[1]) ** 2 * Math.max(w / UPRIGHT[0], h / UPRIGHT[1]));
/** How strongly a continent is drawn toward its relatives, against keeping the map small. */
const KINSHIP = 0.15;
/** How strongly a continent told to lie west of another is drawn to stand level with it (see `west` below). */
const LEVEL = 0.15;

/**
 * @param {{ start: number, count: number, region: number, section?: number, west?: number, above?: number, spanned?: boolean, eastwards?: boolean }[]} pieces
 *   the continents, in map order, covering every species;
 *   region: which of the map's regions each belongs to, counted from the west;
 *   section: which section of that region, counted from the west (0 where the region is all one);
 *   west: the place in this list of a continent of the same section that this one lies to the west of
 *     (its easternmost shore keeps clear west of that one's westernmost shore); unless it is also
 *     `above` something, it stands as level with that one as it can, their southernmost shores in line;
 *   above: likewise, a continent this one lies to the north of (its middle is north of that one's
 *     northernmost shore);
 *   spanned: true when its name sits beneath it on a fixed-width spanning rule (prefers broad southern footing);
 *   eastwards: true to choose a stretch and orientation where later species sit on the far eastern edge
 * @param {{ order: number, strait: number, sound: number, ocean: number, log?: (msg: string) => void }} options
 *   order: of the Gosper curve; strait: narrowest water between two large continents of a section, in cells;
 *   sound: width of the water between two sections of a region; ocean: of the open water between two regions
 * @returns {[number, number, number, number, number][]}  per continent: first species, where its stretch of the curve starts, turns, shift in q and in r
 */
export function arrangeContinents(pieces, { order, strait, sound, ocean, log = () => {} }) {
	const total = 7 ** order;

	// ───────────── the curve, and running sums along it ─────────────
	const Q = new Int16Array(total);
	const R = new Int16Array(total);
	let q0 = Infinity;
	let q1 = -Infinity;
	let r0 = Infinity;
	let r1 = -Infinity;
	walkGosper(order, total, 0, (i, q, r) => {
		Q[i] = q;
		R[i] = r;
		if (q < q0) q0 = q;
		if (q > q1) q1 = q;
		if (r < r0) r0 = r;
		if (r > r1) r1 = r;
	});
	// (any stretch's centre and spread then come out of three subtractions)
	const SX = new Float64Array(total + 1);
	const SY = new Float64Array(total + 1);
	const SS = new Float64Array(total + 1);
	for (let i = 0; i < total; i++) {
		const x = Q[i] + R[i] / 2;
		const y = R[i] * SQRT3_2;
		SX[i + 1] = SX[i] + x;
		SY[i + 1] = SY[i] + y;
		SS[i + 1] = SS[i] + x * x + y * y;
	}
	/** How spread out a stretch is, against a disc of the same area (1 = a disc). */
	const spread = (skip, n) => {
		const sx = SX[skip + n] - SX[skip];
		const sy = SY[skip + n] - SY[skip];
		return (SS[skip + n] - SS[skip] - (sx * sx + sy * sy) / n) / ((n * n * Math.sqrt(3)) / (4 * Math.PI));
	};

	// the whole curve as a grid, to tell which cells of a stretch lie on its coast
	const GW = q1 - q0 + 3;
	const GH = r1 - r0 + 3;
	const POS = new Int32Array(total);
	for (let i = 0; i < total; i++) POS[i] = (R[i] - r0 + 1) * GW + (Q[i] - q0 + 1);
	const GSTEP = DQ.map((dq, d) => DR[d] * GW + dq);
	const inSet = new Uint8Array(GW * GH);
	const around = (o) => inSet[o + GSTEP[0]] + inSet[o + GSTEP[1]] + inSet[o + GSTEP[2]] + inSet[o + GSTEP[3]] + inSet[o + GSTEP[4]] + inSet[o + GSTEP[5]];

	// ───────────── 1. the best stretches for a landmass of n cells ─────────────
	const stretchesBySize = new Map();
	function stretches(n, keep) {
		const known = stretchesBySize.get(n);
		if (known) return known;
		// (the curve repeats itself: a short length of it holds every shape a small landmass can take)
		const starts = Math.min(total, Math.max(7 ** 5, n * 60)) - n + 1;
		// Coast length of every stretch, sliding along the curve a cell at a time:
		// the cell dropped and the cell gained each change it by what they touch.
		const coast = new Int32Array(starts);
		let sides = 0;
		for (let i = 0; i < n; i++) {
			sides += 6 - 2 * around(POS[i]);
			inSet[POS[i]] = 1;
		}
		coast[0] = sides;
		for (let s = 0; s < starts - 1; s++) {
			inSet[POS[s]] = 0;
			sides += 2 * around(POS[s]) - 6;
			sides += 6 - 2 * around(POS[s + n]);
			inSet[POS[s + n]] = 1;
			coast[s + 1] = sides;
		}
		for (let i = starts - 1; i < starts - 1 + n; i++) inSet[POS[i]] = 0;
		let least = Infinity;
		for (let s = 0; s < starts; s++) if (coast[s] < least) least = coast[s];
		const score = new Float32Array(starts);
		for (let s = 0; s < starts; s++) score[s] = spread(s, n) * (coast[s] / least);
		// The best, then the best that is somewhere else on the curve and a different shape, ...
		const apart = Math.max(1, Math.floor(n / 5));
		const out = [];
		for (let tries = 0; out.length < keep && tries < keep * 4; tries++) {
			let where = -1;
			let low = Infinity;
			for (let s = 0; s < starts; s++) {
				if (score[s] < low) {
					low = score[s];
					where = s;
				}
			}
			if (where < 0) break;
			const found = { skip: where, spread: spread(where, n), coast: coast[where] };
			if (!out.some((o) => o.coast === found.coast && Math.abs(o.spread - found.spread) < 2e-4)) out.push(found);
			for (let s = Math.max(0, where - apart); s <= Math.min(starts - 1, where + apart); s++) score[s] = Infinity;
		}
		stretchesBySize.set(n, out);
		return out;
	}

	// ───────────── 1b. oriented stretches for continents that progress west-to-east ─────────────
	let eastwardIndex = null;
	function ensureEastwardIndex() {
		if (eastwardIndex) return eastwardIndex;
		const B = 512;
		const NB = Math.ceil(total / B);
		const SB = 64;
		const NSB = Math.ceil(NB / SB);
		const bMinX = [0, 1, 2].map(() => new Float32Array(NB));
		const bMaxX = [0, 1, 2].map(() => new Float32Array(NB));
		const bMinY = [0, 1, 2].map(() => new Float32Array(NB));
		const bMaxY = [0, 1, 2].map(() => new Float32Array(NB));
		const sbMinX = [0, 1, 2].map(() => new Float32Array(NSB).fill(Infinity));
		const sbMaxX = [0, 1, 2].map(() => new Float32Array(NSB).fill(-Infinity));
		for (let t = 0; t < 3; t++) {
			const [a, b] = TQ[t];
			const [c, d] = TR[t];
			for (let bi = 0; bi < NB; bi++) {
				let x0 = Infinity;
				let x1 = -Infinity;
				let y0 = Infinity;
				let y1 = -Infinity;
				const hi = Math.min(total, (bi + 1) * B);
				for (let i = bi * B; i < hi; i++) {
					const q = a * Q[i] + b * R[i];
					const r = c * Q[i] + d * R[i];
					const x = q + r / 2;
					const y = r * SQRT3_2;
					if (x < x0) x0 = x;
					if (x > x1) x1 = x;
					if (y < y0) y0 = y;
					if (y > y1) y1 = y;
				}
				bMinX[t][bi] = x0;
				bMaxX[t][bi] = x1;
				bMinY[t][bi] = y0;
				bMaxY[t][bi] = y1;
				const sbi = (bi / SB) | 0;
				if (x0 < sbMinX[t][sbi]) sbMinX[t][sbi] = x0;
				if (x1 > sbMaxX[t][sbi]) sbMaxX[t][sbi] = x1;
			}
		}
		eastwardIndex = { B, SB, bMinX, bMaxX, bMinY, bMaxY, sbMinX, sbMaxX };
		return eastwardIndex;
	}

	function eastwardVariants(n, spanned, keep = 6) {
		const starts = total - n + 1;
		const coast = new Int32Array(starts);
		let sides = 0;
		for (let i = 0; i < n; i++) {
			sides += 6 - 2 * around(POS[i]);
			inSet[POS[i]] = 1;
		}
		coast[0] = sides;
		for (let s = 0; s < starts - 1; s++) {
			inSet[POS[s]] = 0;
			sides += 2 * around(POS[s]) - 6;
			sides += 6 - 2 * around(POS[s + n]);
			inSet[POS[s + n]] = 1;
			coast[s + 1] = sides;
		}
		for (let i = starts - 1; i < starts - 1 + n; i++) inSet[POS[i]] = 0;
		let least = Infinity;
		for (let s = 0; s < starts; s++) if (coast[s] < least) least = coast[s];

		const { B, SB, bMinX, bMaxX, bMinY, bMaxY, sbMinX, sbMaxX } = ensureEastwardIndex();
		const maxXQuick = (turn, lo, hi, limit) => {
			const t = turn % 3;
			const neg = turn >= 3;
			const sb0 = Math.ceil(lo / (B * SB));
			const sb1 = Math.floor(hi / (B * SB));
			for (let sbi = sb0; sbi < sb1; sbi++) {
				const mx = neg ? -sbMinX[t][sbi] : sbMaxX[t][sbi];
				if (mx > limit) return false;
			}
			return true;
		};
		const boxOf = (turn, lo, hi) => {
			const t = turn % 3;
			const neg = turn >= 3;
			const [a, b] = TQ[t];
			const [c, d] = TR[t];
			let x0 = Infinity;
			let x1 = -Infinity;
			let y0 = Infinity;
			let y1 = -Infinity;
			const b0 = Math.ceil(lo / B);
			const b1 = Math.floor(hi / B);
			const step = (i) => {
				const q = a * Q[i] + b * R[i];
				const r = c * Q[i] + d * R[i];
				const x = q + r / 2;
				const y = r * SQRT3_2;
				if (x < x0) x0 = x;
				if (x > x1) x1 = x;
				if (y < y0) y0 = y;
				if (y > y1) y1 = y;
			};
			if (b0 >= b1) {
				for (let i = lo; i < hi; i++) step(i);
			} else {
				for (let i = lo; i < b0 * B; i++) step(i);
				for (let bi = b0; bi < b1; bi++) {
					if (bMinX[t][bi] < x0) x0 = bMinX[t][bi];
					if (bMaxX[t][bi] > x1) x1 = bMaxX[t][bi];
					if (bMinY[t][bi] < y0) y0 = bMinY[t][bi];
					if (bMaxY[t][bi] > y1) y1 = bMaxY[t][bi];
				}
				for (let i = b1 * B; i < hi; i++) step(i);
			}
			return neg ? [-x1, -y1, -x0, -y0] : [x0, y0, x1, y1];
		};
		const meanX = (turn, lo, hi) => {
			const [a, b] = TQ[turn];
			const [c, d] = TR[turn];
			const mx0 = (SX[hi] - SX[lo]) / (hi - lo);
			const my0 = (SY[hi] - SY[lo]) / (hi - lo);
			const mr = my0 / SQRT3_2;
			const mq = mx0 - mr / 2;
			return a * mq + b * mr + (c * mq + d * mr) / 2;
		};

		const headN = Math.max(1, Math.round(n * 0.02));
		const tailN = Math.max(1, Math.round(n * 0.065));
		const area = n * SQRT3_2;
		const minFill = spanned ? 0.58 : 0.54;
		const hits = [];
		for (let s = 0; s < starts; s++) {
			if (coast[s] > least * 1.12) continue;
			for (let turn = 0; turn < 6; turn++) {
				const [a, b] = TQ[turn];
				const [c, d] = TR[turn];
				const qEnd = a * Q[s + n - 1] + b * R[s + n - 1];
				const rEnd = c * Q[s + n - 1] + d * R[s + n - 1];
				const xEnd = qEnd + rEnd / 2;
				if (!maxXQuick(turn, s, s + n, xEnd + 2)) continue;
				const [x0, y0, x1, y1] = boxOf(turn, s, s + n);
				const endGap = x1 - xEnd;
				if (endGap > 2) continue;
				const w = x1 - x0 + 1;
				const h = y1 - y0 + 1;
				const fill = area / (w * h);
				if (fill < minFill) continue;
				const headRel = (meanX(turn, s, s + headN) - x0) / w;
				const tailRel = (meanX(turn, s + n - tailN, s + n) - x0) / w;
				if (headRel > 0.45 || tailRel < 0.80) continue;
				hits.push({
					skip: s,
					turn,
					w,
					h,
					y1,
					score: (coast[s] / least) / fill + 0.01 * endGap,
				});
			}
		}
		hits.sort((a, b) => a.score - b.score);
		const apart = Math.max(1, Math.floor(n / 12));
		const picked = [];
		for (const f of hits) {
			if (picked.some((p) => p.turn === f.turn && Math.abs(p.skip - f.skip) < apart)) continue;
			if (spanned) {
				const [a, b] = TQ[f.turn];
				const [c, d] = TR[f.turn];
				let bx0 = Infinity;
				let bx1 = -Infinity;
				const yCut = f.y1 - 0.25 * f.h;
				for (let i = f.skip; i < f.skip + n; i++) {
					const q = a * Q[i] + b * R[i];
					const r = c * Q[i] + d * R[i];
					const y = r * SQRT3_2;
					if (y < yCut) continue;
					const x = q + r / 2;
					if (x < bx0) bx0 = x;
					if (x > bx1) bx1 = x;
				}
				if ((bx1 - bx0) / f.w < 0.85) continue;
			}
			picked.push({ skip: f.skip, turn: f.turn });
			if (picked.length >= keep) break;
		}
		return picked;
	}

	// ───────────── every way each continent could lie ─────────────
	// The sea a section is laid out in: axial grid with the middle of the
	// section's first continent at its centre.
	const QW = 7200;
	const RH = 5600;
	const at = (q, r) => (r + (RH >> 1)) * QW + q + (QW >> 1);
	const STEP = DQ.map((dq, d) => DR[d] * QW + dq);

	const lands = pieces.map((piece, index) => ({
		index,
		start: piece.start,
		n: piece.count,
		gap: straitFor(piece.count, strait),
		radius: Math.sqrt((piece.count * SQRT3_2) / Math.PI),
		spanned: !!piece.spanned,
		eastwards: !!piece.eastwards,
		variants: [],
		v: null,
		q: 0,
		r: 0,
		// the section it belongs to, and the continents it was told to lie west of, and north of
		home: null,
		west: null,
		above: null,
	}));
	// The sections, west to east across the whole map.
	const sections = [];
	pieces.forEach((piece, index) => {
		const { region, section = 0 } = piece;
		if (!Number.isInteger(region) || region < 0 || !Number.isInteger(section) || section < 0) {
			throw new Error(`The landmass that starts at species ${piece.start} has no place among the regions and sections of the map`);
		}
		let home = sections.find((s) => s.region === region && s.section === section);
		if (!home) sections.push((home = { region, section, lands: [] }));
		home.lands.push(lands[index]);
		lands[index].home = home;
	});
	sections.sort((a, b) => a.region - b.region || a.section - b.section);
	pieces.forEach((piece, index) => {
		for (const side of ['west', 'above']) {
			if (piece[side] === undefined) continue;
			const other = lands[piece[side]];
			if (!other || other === lands[index] || other.home !== lands[index].home) {
				throw new Error(`The landmass that starts at species ${piece.start} is told to lie beside one that is not in its section`);
			}
			lands[index][side] = other;
		}
	});
	for (const section of sections) {
		// The order its continents are set down in: largest first, but none before
		// one it is told to lie beside.
		const bySize = [...section.lands].sort((a, b) => b.n - a.n || a.index - b.index);
		section.order = [];
		while (bySize.length) {
			const next = bySize.findIndex((l) => [l.west, l.above].every((o) => !o || section.order.includes(o)));
			if (next < 0) throw new Error('Continents of one section are each told to lie beside another: none can be set down first');
			section.order.push(...bySize.splice(next, 1));
		}
		// (until it has been laid out, it is reckoned a disc of its size)
		section.w = section.h = 2 * Math.sqrt((section.lands.reduce((sum, l) => sum + l.n, 0) * SQRT3_2) / Math.PI);
	}
	/** Each section's first continent: the rest of the section is set down around it. */
	const anchors = new Set(sections.map((section) => section.order[0]));

	for (const land of lands) {
		const n = land.n;
		const big = n >= 5000;
		const oriented = land.eastwards ? eastwardVariants(n, land.spanned, 6) : [];
		const pairs = oriented.length
			? oriented.map((o) => [o.skip, [o.turn]])
			: stretches(n, big ? 5 : 1).map((s) => [s.skip, n >= 1500 ? [0, 1, 2, 3, 4, 5] : [0]]);
		for (const [skip, turns] of pairs) {
			// its coast, as places along the stretch
			for (let i = skip; i < skip + n; i++) inSet[POS[i]] = 1;
			const shore = [];
			for (let i = skip; i < skip + n; i++) if (around(POS[i]) < 6) shore.push(i);
			for (let i = skip; i < skip + n; i++) inSet[POS[i]] = 0;
			// (a small island looks the same whichever way it is turned)
			for (const turn of turns) {
				const [a, b] = TQ[turn];
				const [c, d] = TR[turn];
				let sq = 0;
				let sr = 0;
				for (let i = skip; i < skip + n; i++) {
					sq += a * Q[i] + b * R[i];
					sr += c * Q[i] + d * R[i];
				}
				// held by its middle
				const aq = Math.round(sq / n);
				const ar = Math.round(sr / n);
				let x0 = Infinity;
				let x1 = -Infinity;
				let y0 = Infinity;
				let y1 = -Infinity;
				let lq0 = Infinity;
				let lq1 = -Infinity;
				let lr0 = Infinity;
				let lr1 = -Infinity;
				const coast = new Int32Array(shore.length);
				// (one of its cells, for asking whether the whole of it lies inside a larger landmass)
				const cellQ = a * Q[skip] + b * R[skip] - aq;
				const cellR = c * Q[skip] + d * R[skip] - ar;
				shore.forEach((i, k) => {
					const lq = a * Q[i] + b * R[i] - aq;
					const lr = c * Q[i] + d * R[i] - ar;
					coast[k] = lr * QW + lq;
					const x = lq + lr / 2;
					const y = lr * SQRT3_2;
					if (x < x0) x0 = x;
					if (x > x1) x1 = x;
					if (y < y0) y0 = y;
					if (y > y1) y1 = y;
					if (lq < lq0) lq0 = lq;
					if (lq > lq1) lq1 = lq;
					if (lr < lr0) lr0 = lr;
					if (lr > lr1) lr1 = lr;
				});
				const variant = { skip, turn, aq, ar, coast, cellQ, cellR, box: [x0, y0, x1, y1], mask: null, mq: lq0, mr: lr0, mw: lq1 - lq0 + 1, mh: lr1 - lr0 + 1 };
				// Its own shape as a grid, to tell whether a smaller island lies wholly
				// inside it. (A section's first never moves, so is never asked.)
				if (!anchors.has(land)) {
					variant.mask = new Uint8Array(variant.mw * variant.mh);
					for (let i = skip; i < skip + n; i++) {
						variant.mask[(c * Q[i] + d * R[i] - ar - lr0) * variant.mw + (a * Q[i] + b * R[i] - aq - lq0)] = 1;
					}
				}
				land.variants.push(variant);
			}
		}
	}
	log(`continents: ${lands.length} landmasses in ${sections.length} sections, ${lands.reduce((sum, l) => sum + l.variants.length, 0)} ways to lay them`);

	// ───────────── 2. setting a section's continents down ─────────────
	const ground = new Uint8Array(QW * RH); // 1 where a continent lies
	const shut = new Uint8Array(QW * RH); // > 0 where the one being placed may not have land: too near another
	let touched = new Int32Array(1 << 22);
	let touchedCount = 0;
	let queue = new Int32Array(1 << 22);
	let placed = [];
	const grown = (list) => {
		const more = new Int32Array(list.length * 2);
		more.set(list);
		return more;
	};

	const paint = (p, value) => {
		const [a, b] = TQ[p.v.turn];
		const [c, d] = TR[p.v.turn];
		const base = at(p.q - p.v.aq, p.r - p.v.ar);
		for (let i = p.v.skip; i < p.v.skip + p.n; i++) ground[base + (c * Q[i] + d * R[i]) * QW + a * Q[i] + b * R[i]] = value;
	};

	/** Marks the water that `p` must keep clear of: within the strait of every other continent. */
	function close(p) {
		for (let i = 0; i < touchedCount; i++) shut[touched[i]] = 0;
		touchedCount = 0;
		for (const o of placed) {
			if (o === p) continue;
			// (between two landmasses, the smaller one's strait is enough)
			const reach = Math.min(p.gap, o.gap) + 1;
			const base = at(o.q, o.r);
			let tail = 0;
			const reached = (t, left) => {
				if (shut[t] >= left) return;
				if (!shut[t]) {
					if (touchedCount === touched.length) touched = grown(touched);
					touched[touchedCount++] = t;
				}
				shut[t] = left;
				if (tail === queue.length) queue = grown(queue);
				queue[tail++] = t;
			};
			for (const cell of o.v.coast) reached(base + cell, reach);
			for (let head = 0; head < tail; head++) {
				const t = queue[head];
				const left = shut[t] - 1;
				if (left < 1) continue;
				for (let k = 0; k < 6; k++) reached(t + STEP[k], left);
			}
		}
	}

	/** Whether `p`, lying as `v` with its middle at (q, r), is clear of every other continent. */
	function fits(p, v, q, r, hint) {
		const base = at(q, r);
		const coast = v.coast;
		let t = base + coast[hint.i];
		if (shut[t] || ground[t]) return false;
		for (let i = 0; i < coast.length; i++) {
			t = base + coast[i];
			if (shut[t] || ground[t]) {
				hint.i = i; // (the cell that ruled this place out will likely rule out the next)
				return false;
			}
		}
		// and no smaller island caught inside it, out of reach of its coast
		for (const o of placed) {
			if (o === p || o.n >= p.n) continue;
			// (any one cell of the island will do: were it only partly inside, the coasts would have met)
			const mq = o.q + o.v.cellQ - q - v.mq;
			const mr = o.r + o.v.cellR - r - v.mr;
			if (mq >= 0 && mr >= 0 && mq < v.mw && mr < v.mh && v.mask[mr * v.mw + mq]) return false;
		}
		return true;
	}

	function extent(except) {
		let x0 = Infinity;
		let x1 = -Infinity;
		let y0 = Infinity;
		let y1 = -Infinity;
		let sx = 0;
		let sy = 0;
		let mass = 0;
		for (const p of placed) {
			if (p === except) continue;
			const cx = p.q + p.r / 2;
			const cy = p.r * SQRT3_2;
			x0 = Math.min(x0, cx + p.v.box[0]);
			x1 = Math.max(x1, cx + p.v.box[2]);
			y0 = Math.min(y0, cy + p.v.box[1]);
			y1 = Math.max(y1, cy + p.v.box[3]);
			sx += cx * p.n;
			sy += cy * p.n;
			mass += p.n;
		}
		return { x0, x1, y0, y1, cx: sx / mass, cy: sy / mass };
	}

	// The room the other sections take, while one is being laid out: their
	// widths and the water between, and the height of the tallest.
	let restW = 0;
	let restH = 0;

	/** Finds `p` its best place among the continents already down (or a better one than it has). */
	function settle(p) {
		const isDown = placed.includes(p);
		// (lifted while it looks: the ground it lies on now is not in its own way)
		if (isDown) paint(p, 0);
		close(p);
		const e = extent(p);
		// its nearest relatives on the map: the continents next before and after it in tree order
		const kin = [];
		for (let i = p.index - 1; i >= 0; i--) {
			if (placed.includes(lands[i])) {
				kin.push(lands[i]);
				break;
			}
		}
		for (let i = p.index + 1; i < lands.length; i++) {
			if (placed.includes(lands[i])) {
				kin.push(lands[i]);
				break;
			}
		}
		const cost = (v, q, r) => {
			const cx = q + r / 2;
			const cy = r * SQRT3_2;
			const w = Math.max(e.x1, cx + v.box[2]) - Math.min(e.x0, cx + v.box[0]);
			const h = Math.max(e.y1, cy + v.box[3]) - Math.min(e.y0, cy + v.box[1]);
			let c = span(restW + w, Math.max(restH, h)) + 0.002 * Math.hypot(cx - e.cx, cy - e.cy);
			for (const k of kin) c += KINSHIP * Math.max(0, Math.hypot(cx - (k.q + k.r / 2), cy - k.r * SQRT3_2) - p.radius - k.radius);
			// (told to lie west of another, and not what to stand on: it stands level with that one)
			if (p.west && !p.above) c += LEVEL * Math.abs(cy + v.box[3] - (p.west.r * SQRT3_2 + p.west.v.box[3]));
			return c;
		};
		/** Whether `p`, lying as `v` with its middle at (q, r), keeps to the side of its neighbours it was told to. */
		const keeps = (v, q, r) => {
			if (p.west && q + r / 2 + v.box[2] + p.gap > p.west.q + p.west.r / 2 + p.west.v.box[0]) return false;
			if (p.above && r * SQRT3_2 + (v.box[1] + v.box[3]) / 2 > p.above.r * SQRT3_2 + p.above.v.box[1]) return false;
			return true;
		};
		let best = isDown ? cost(p.v, p.q, p.r) : Infinity;
		let found = null;
		const stride = Math.max(2, Math.min(10, Math.round(p.radius / 10)));
		const room = p.radius * 2 + strait + 40;
		const scan = (x0, y0, x1, y1) => {
			const rLo = Math.max(Math.ceil(y0 / SQRT3_2), -(RH >> 1) + 700);
			const rHi = Math.min(Math.floor(y1 / SQRT3_2), (RH >> 1) - 700);
			for (const v of p.variants) {
				const hint = { i: 0 };
				for (let r = rLo; r <= rHi; r += stride) {
					const qLo = Math.max(Math.ceil(x0 - r / 2), -(QW >> 1) + 700);
					const qHi = Math.min(Math.floor(x1 - r / 2), (QW >> 1) - 700);
					for (let q = qLo; q <= qHi; q += stride) {
						const c = cost(v, q, r);
						if (c < best && keeps(v, q, r) && fits(p, v, q, r, hint)) {
							best = c;
							found = [v, q, r];
						}
					}
				}
			}
		};
		if (p.radius < 60) {
			// an island: look first round the smaller of its relatives (if they lie
			// side by side, a place beside it is beside them both)
			const k = [...kin].sort((a, b) => a.n - b.n)[0];
			const cx = k.q + k.r / 2;
			const cy = k.r * SQRT3_2;
			scan(cx + k.v.box[0] - room, cy + k.v.box[1] - room, cx + k.v.box[2] + room, cy + k.v.box[3] + room);
		}
		if (!found && !(isDown && p.radius < 60)) scan(e.x0 - room, e.y0 - room, e.x1 + room, e.y1 + room);
		if (!found) {
			if (!isDown) throw new Error(`No room on the map for the landmass that starts at species ${p.start}`);
			paint(p, 1); // nowhere better: it stays where it is
			return;
		}
		// then nudge it into the best spot nearby
		let [v, q, r] = found;
		const hint = { i: 0 };
		for (let s = stride; s >= 1; s = s > 1 ? Math.ceil(s / 2) : 0) {
			for (let moved = true; moved; ) {
				moved = false;
				for (let d = 0; d < 6; d++) {
					const nq = q + DQ[d] * s;
					const nr = r + DR[d] * s;
					const c = cost(v, nq, nr);
					if (c < best && keeps(v, nq, nr) && fits(p, v, nq, nr, hint)) {
						best = c;
						q = nq;
						r = nr;
						moved = true;
					}
				}
			}
		}
		p.v = v;
		p.q = q;
		p.r = r;
		paint(p, 1);
	}

	/** The water between a section and the next one east of it: a sound within a region, the ocean between two regions. */
	const waterAfter = (k) => (k + 1 >= sections.length ? 0 : sections[k].region === sections[k + 1].region ? sound : ocean);

	/** Lays a section out with its first continent lying as `first`; returns the room it takes, and where each of its continents lies. */
	function pack(section, first, rounds) {
		for (const p of placed) paint(p, 0);
		placed = [];
		restW = 0;
		restH = 0;
		sections.forEach((other, k) => {
			restW += waterAfter(k);
			if (other === section) return;
			restW += other.w;
			restH = Math.max(restH, other.h);
		});
		const [anchor, ...rest] = section.order;
		anchor.v = first;
		anchor.q = 0;
		anchor.r = 0;
		paint(anchor, 1);
		placed.push(anchor);
		for (const p of rest) {
			settle(p);
			placed.push(p);
		}
		// then let each have another look, now that the rest are down
		for (let round = 0; round < rounds; round++) for (const p of rest) settle(p);
		const e = extent(null);
		const w = e.x1 - e.x0 + 1;
		const h = e.y1 - e.y0 + 1;
		return {
			w,
			h,
			x0: e.x0,
			// (its southernmost row of cells)
			south: Math.round(e.y1 / SQRT3_2),
			// (the room the whole map would then ask of a screen)
			span: span(restW + w, Math.max(restH, h)),
			places: section.order.map((p) => ({ p, v: p.v, q: p.q, r: p.r })),
		};
	}

	// ───────────── 3. each section, its first continent lying each way; keep what shows best ─────────────
	// (the smallest sections first: by the time the largest has its continents
	// to arrange, the room the others take is known)
	for (const section of [...sections].sort((a, b) => a.w - b.w)) {
		const tries = section.order[0].variants.map((first) => ({ first, ...pack(section, first, 0) }));
		tries.sort((a, b) => a.span - b.span);
		// the most promising few, each given the time to settle
		let chosen = tries[0];
		if (section.order.length > 1) {
			for (const t of tries.slice(0, 3)) {
				const result = pack(section, t.first, 2);
				if (result.span < chosen.span) chosen = result;
			}
		}
		Object.assign(section, { w: chosen.w, h: chosen.h, x0: chosen.x0, south: chosen.south, places: chosen.places });
		log(`continents: section ${sections.indexOf(section) + 1} of ${sections.length}: ${section.order.length} landmasses, ${tries.length} arrangements tried, ${Math.round(section.w)} x ${Math.round(section.h)} cells`);
	}

	// ───────────── 4. the sections in a row, west to east, on one line ─────────────
	const lines = [];
	let west = 0;
	let tall = 0;
	sections.forEach((section, k) => {
		// (moved by whole cells: its western shore to where the water east of the
		// last section ends, its southernmost row to the line they all stand on)
		const dr = -section.south;
		const dq = Math.round(west - section.x0 - dr / 2);
		for (const { p, v, q, r } of section.places) lines[p.index] = [p.start, v.skip, v.turn, q + dq - v.aq, r + dr - v.ar];
		west += section.w + waterAfter(k);
		tall = Math.max(tall, section.h);
	});
	log(`continents: settled on ${Math.round(west)} x ${Math.round(tall)} cells (${(west / tall).toFixed(2)} to 1)`);
	return lines;
}
