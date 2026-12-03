// Gosper curve ("flowsnake") walker, shared by the build scripts and the browser.
//
// The curve visits every point of a triangular lattice exactly once, and any
// contiguous stretch of it covers a compact, roughly round patch. Laying the
// species out along it in tree order therefore turns every clade into one
// contiguous territory whose area is exactly its species count.
//
// The map is not one landmass but several: the largest divisions of life are
// continents, each laid along a stretch of the curve of its own and set apart
// from the others by water (scripts/lib/continents.mjs chooses the
// stretches and the places). Inside a continent everything is as above.
//
// Lattice points are hexagon centres in axial coordinates (q, r):
//   x = q + r / 2,  y = r * sqrt(3) / 2

/** Axial steps for the six lattice directions, counter-clockwise from +q. */
export const DQ = [1, 0, -1, -1, 0, 1];
export const DR = [0, 1, 1, 0, -1, -1];

export const SQRT3_2 = Math.sqrt(3) / 2;

// L-system: A -> A-B--B+A++AA+B-   B -> +A-BB--B-A++A+B   (60 degree turns)
// Encoded as: 0 = A, 1 = B, otherwise (turn + 10) where turn is in sixths.
const L = (t) => t + 10;
const RULE_A = [0, L(-1), 1, L(-2), 1, L(1), 0, L(2), 0, 0, L(1), 1, L(-1)];
const RULE_B = [L(1), 0, L(-1), 1, 1, L(-2), 1, L(-1), 0, L(2), 0, L(1), 1];

// A stretch of the curve that is not wanted can be stepped over whole: an A or
// a B of level n is 7^n steps long, ends facing the way it set out, and always
// carries the walker the same distance. SPAN[symbol][level][direction] is that
// distance, as [dq, dr], for each direction it might set out in.
const POW7 = [];
const SPAN = [[], []];
function spansTo(order) {
	for (let level = POW7.length; level <= order; level++) {
		POW7[level] = 7 ** level;
		for (let sym = 0; sym < 2; sym++) {
			let q = level === 0 ? 1 : 0;
			let r = 0;
			if (level > 0) {
				let dir = 0;
				for (const op of sym === 0 ? RULE_A : RULE_B) {
					if (op < 2) {
						q += SPAN[op][level - 1][dir][0];
						r += SPAN[op][level - 1][dir][1];
					} else {
						dir = (dir + op - 10 + 12) % 6;
					}
				}
			}
			// (a sixth of a turn takes (q, r) to (-r, q + r))
			const turned = [];
			for (let d = 0; d < 6; d++) {
				turned.push([q, r]);
				[q, r] = [-r, q + r];
			}
			SPAN[sym][level] = turned;
		}
	}
}

/**
 * Walks `count` consecutive vertices of an order-`order` Gosper curve, starting
 * at vertex `skip`, calling visit(i, q, r) with i in [0, count). `rot` turns the
 * whole curve by that many sixths of a turn.
 *
 * @param {number} order
 * @param {number} count
 * @param {number} skip
 * @param {(i: number, q: number, r: number) => void} visit
 * @param {number} [rot]
 */
export function walkGosper(order, count, skip, visit, rot = 0) {
	spansTo(order);
	const last = skip + count; // exclusive
	let q = 0;
	let r = 0;
	let dir = rot % 6;
	let v = 0; // index of the vertex we are standing on
	if (skip === 0) visit(0, 0, 0);

	const expand = (sym, level) => {
		if (v >= last - 1) return;
		if (v + POW7[level] < skip) {
			// none of this stretch is wanted: step to its far end
			const span = SPAN[sym][level][dir];
			q += span[0];
			r += span[1];
			v += POW7[level];
			return;
		}
		if (level === 0) {
			q += DQ[dir];
			r += DR[dir];
			v++;
			if (v >= skip) visit(v - skip, q, r);
			return;
		}
		const rule = sym === 0 ? RULE_A : RULE_B;
		for (let k = 0; k < rule.length; k++) {
			const op = rule[k];
			if (op < 2) {
				expand(op, level - 1);
				if (v >= last - 1) return;
			} else {
				dir = (dir + op - 10 + 12) % 6;
			}
		}
	};
	expand(0, order);
}

/**
 * Lays `count` cells out and returns their offset-grid coordinates ("odd-r":
 * odd rows sit half a cell to the right).
 *
 * The cells come as landmasses, each a stretch of the curve of its own. A
 * landmass is given as [first cell, where its stretch of the curve starts,
 * sixths of a turn, shift in q, shift in r], and runs up to the first cell of
 * the next. They are listed in order, the first starting at cell 0.
 *
 * @param {number} order
 * @param {number} count
 * @param {[number, number, number, number, number][]} landmasses
 * @returns {{ col: Int16Array, row: Int16Array, width: number, height: number }}
 */
export function layoutCells(order, count, landmasses) {
	const qs = new Int32Array(count);
	const rs = new Int32Array(count);
	let minRow = Infinity;
	let maxRow = -Infinity;
	landmasses.forEach(([first, skip, rot, dq, dr], k) => {
		const end = k + 1 < landmasses.length ? landmasses[k + 1][0] : count;
		walkGosper(
			order,
			end - first,
			skip,
			(i, q, r) => {
				qs[first + i] = q + dq;
				rs[first + i] = r + dr;
				if (r + dr < minRow) minRow = r + dr;
				if (r + dr > maxRow) maxRow = r + dr;
			},
			rot,
		);
	});
	// Keep row parity stable by snapping the origin to an even row.
	if (minRow & 1) minRow -= 1;
	const col = new Int16Array(count);
	const row = new Int16Array(count);
	let minCol = Infinity;
	let maxCol = -Infinity;
	for (let i = 0; i < count; i++) {
		const r = rs[i] - minRow;
		const c = qs[i] + ((rs[i] - (rs[i] & 1)) >> 1);
		qs[i] = c;
		rs[i] = r;
		if (c < minCol) minCol = c;
		if (c > maxCol) maxCol = c;
	}
	for (let i = 0; i < count; i++) {
		col[i] = qs[i] - minCol;
		row[i] = rs[i];
	}
	return { col, row, width: maxCol - minCol + 1, height: maxRow - minRow + 1 };
}
