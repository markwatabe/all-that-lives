// Collages: how the largest groups are pictured.
//
// No one creature can stand for a group as broad as the animals or the
// insects. A group that high in the tree is pictured by a collage instead:
// close-ups of pattern (the veins of a wing, the sheen of a shell, the facets
// of an eye) cut from the photos of the groups inside it and set in a rosette,
// one in the middle and the rest round it. Every other group keeps one photo
// of one creature, so the kind of picture also says which kind of group it is.
//
//   Which groups     Those of COLLAGE_MIN_SPECIES species or more, when
//                    enough groups inside them have photos (planCollages).
//   What shape       The shape in the middle says how deeply the collage's
//                    group is nested: how many groups lie around it, the very
//                    largest aside (planCollages). One with none around it is
//                    seven photos: one in a hexagon and six round it. Each
//                    level in has one photo fewer and a middle with one side
//                    fewer: a pentagon inside one group, a square inside two,
//                    a triangle inside three (collagePieces).
//                    Deeper than that there is no shape left, and a group
//                    keeps its single photo.
//   Made of what     The largest curated groups inside it, as many as its
//                    shape takes. When there are too few, the largest of them
//                    that holds several groups gives way to those, and so on.
//                    The largest piece goes in the middle; the rest follow
//                    clockwise from the top, in order of size.
//   Which part of    details.txt says where the pattern is in a photo. For a
//   each photo       photo it does not mention, findDetail looks for it.
//   How they are set rosette().
//
// A group pictured by a collage still has a photo of its own in picks.txt: it
// is that group's piece of the collage of the group around it.

import { existsSync, readFileSync } from 'node:fs';
import sharp from 'sharp';
import { CONTEXT_SHARE } from '../../src/atlas/shared/discs.js';
import { squareCrop } from './picks.mjs';

/** Groups with at least this many species are pictured by a collage. */
export const COLLAGE_MIN_SPECIES = 50000;

/**
 * How many photos the collage of a group at this level is made of: one in the
 * middle, and as many round it as the middle has sides. A group's level is one
 * more than the number of groups it lies inside, the very largest aside.
 *
 *   level 1  no group around it (Insects, Plants, Fungi)   7: a hexagon and six
 *   level 2  inside one (Beetles, Flowering plants)        6: a pentagon and five
 *   level 3  inside two (the daisies' group)               5: a square and four
 *   level 4  inside three                                  4: a triangle and three
 *
 * Deeper than that there is no collage (0): a rosette cannot be made of fewer
 * than four photos.
 */
export function collagePieces(level) {
	return level >= 1 && level <= 4 ? 8 - level : 0;
}

export const DETAILS_PATH = new URL('../details.txt', import.meta.url).pathname;

// ───────────────────────── which groups, made of what ─────────────────────────

/**
 * Decides which curated groups are pictured by a collage, and what of.
 *
 * @param {{ spec: string, id: number, tips: number }[]} curated  the curated groups, pinned to the tree
 * @param {{ start: ArrayLike<number>, nLeaves: number }} tree
 * @param {(spec: string) => boolean} hasPhoto  whether a group has a photo to give
 * @returns {Map<string, string[]>}  per group pictured by a collage: its pieces, the middle one first
 */
export function planCollages(curated, tree, hasPhoto) {
	// how the curated groups nest: each one's place is a run of species, so a
	// group lies inside another when its run does
	const byPlace = [...curated].sort((a, b) => tree.start[a.id] - tree.start[b.id] || b.tips - a.tips);
	const inside = new Map(curated.map((c) => [c, []]));
	// Levels count the groups that a group lies inside. The few so large that
	// the opening view is already inside them (shared/discs.js) are not levels:
	// Insects stands at the top like Plants, though Animals and Arthropods are
	// around it. (A level need not be pictured on the map. The continents that
	// are named there instead of pictured, Plants and Fungi and Bacteria among
	// them, count like any other.)
	const counts = (c) => c.tips <= CONTEXT_SHARE * tree.nLeaves;
	const level = new Map();
	const around = [];
	for (const c of byPlace) {
		while (around.length && tree.start[around.at(-1).id] + around.at(-1).tips <= tree.start[c.id]) around.pop();
		if (around.length) inside.get(around.at(-1)).push(c);
		level.set(c, 1 + around.filter(counts).length);
		around.push(c);
	}
	const bySize = (a, b) => b.tips - a.tips || a.spec.localeCompare(b.spec);
	const piecesOf = (group, want) => {
		let list = [...inside.get(group)];
		const opened = [];
		for (;;) {
			// A group with no photo can only be shown through the groups inside it.
			// Otherwise, while there are too few, the largest group that holds
			// several gives way to them. (One that holds a single group stays: to
			// swap it for that group would show less and gain no piece.)
			const open = list.find((c) => !hasPhoto(c.spec)) ?? (list.length < want ? list.filter((c) => inside.get(c).length > 1).sort(bySize)[0] : undefined);
			if (!open) break;
			if (hasPhoto(open.spec)) opened.push(open);
			list = list.filter((c) => c !== open).concat(inside.get(open));
		}
		// Still too few (Mollusks has six groups to show and a hexagon to fill):
		// the groups that gave way come back beside the ones found inside them.
		for (const c of opened.sort(bySize)) {
			if (list.length >= want) break;
			list.push(c);
		}
		return list.sort(bySize).slice(0, want);
	};
	const plan = new Map();
	for (const c of [...curated].sort(bySize)) {
		if (c.tips < COLLAGE_MIN_SPECIES) continue;
		const want = collagePieces(level.get(c));
		if (!want) continue;
		// (a group with too few to fill its shape keeps its single photo: a
		// smaller shape would say that it stands lower than it does)
		const pieces = piecesOf(c, want);
		if (pieces.length === want) plan.set(c.spec, pieces.map((p) => p.spec));
	}
	return plan;
}

// ───────────────────────── which part of each photo ─────────────────────────

/**
 * The close-ups chosen by hand, from details.txt:
 *
 *   node spec | File:Title on Commons.jpg | fx,fy,zoom
 *
 * The crop is written as in picks.txt: the point to centre on, as fractions of
 * the photo's width and height, and how much of its shorter side to keep. The
 * file is named so that a close-up chosen for one photo is never applied to
 * another: when a group's photo changes, its line here simply stops counting.
 *
 * @returns {Map<string, { file: string, crop: [number, number, number] }>}
 */
export function loadDetails() {
	const out = new Map();
	if (!existsSync(DETAILS_PATH)) return out;
	for (const line of readFileSync(DETAILS_PATH, 'utf8').split('\n')) {
		const t = line.trim();
		if (!t || t.startsWith('#')) continue;
		const [spec, file, crop] = t.split('|').map((s) => s.trim());
		const nums = (crop || '').split(',').map(Number);
		if (!spec || !file || nums.length !== 3 || !nums.every(Number.isFinite)) throw new Error(`Bad line in details.txt: ${line}`);
		out.set(spec, { file, crop: nums });
	}
	return out;
}

/** The close-up chosen by hand for a group's photo, if one was chosen for the photo it has now. */
export function chosenDetail(details, spec, file) {
	const d = details.get(spec);
	return d && d.file === file ? d.crop : null;
}

/** How much of a photo's shorter side a close-up found by findDetail keeps. */
const DETAIL_ZOOM = 0.34;

/**
 * Looks for the pattern in a photo: the square window that holds fine, sharp
 * texture from edge to edge, and belongs to the subject, not its surroundings.
 * What counts as surroundings is judged from the colours along the photo's
 * edge, where the subject seldom is.
 *
 * It is a guess. Of the 127 photos it was first tried on, its choice was kept
 * for 85, about two in three; the rest it placed on bark, sand or grass,
 * wherever the surroundings were busier than the creature, or over a
 * micrograph's caption. That is why details.txt exists, and why `sheets.mjs
 * collage` marks every close-up found this way.
 *
 * @param {string} file  a photo on disk
 * @returns {Promise<[number, number, number]>}  the crop, as fx, fy, zoom
 */
export async function findDetail(file) {
	const { data, info } = await sharp(file, { failOn: 'none' })
		.rotate()
		.resize(256, 256, { fit: 'inside' })
		.flatten({ background: '#ffffff' })
		.removeAlpha()
		.raw()
		.toBuffer({ resolveWithObject: true });
	const { width: w, height: h, channels: ch } = info;
	const n = w * h;
	const STEPS = 6; // tones per channel when telling colours apart
	const lum = new Float32Array(n);
	const sat = new Float32Array(n);
	const tone = new Uint16Array(n);
	for (let p = 0, i = 0; p < n; p++, i += ch) {
		const r = data[i];
		const g = data[i + 1];
		const b = data[i + 2];
		lum[p] = 0.299 * r + 0.587 * g + 0.114 * b;
		sat[p] = (Math.max(r, g, b) - Math.min(r, g, b)) / 255;
		tone[p] = ((r * STEPS) >> 8) * STEPS * STEPS + ((g * STEPS) >> 8) * STEPS + ((b * STEPS) >> 8);
	}
	// the colours of the surroundings: those along the photo's edge
	const edge = new Float32Array(STEPS ** 3);
	const frame = Math.max(2, Math.round(Math.min(w, h) * 0.05));
	let edgeCount = 0;
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) {
			if (x >= frame && x < w - frame && y >= frame && y < h - frame) continue;
			edge[tone[y * w + x]]++;
			edgeCount++;
		}
	}
	// (a colour next to a common one counts for half as much)
	const common = new Float32Array(STEPS ** 3);
	for (let r = 0; r < STEPS; r++) {
		for (let g = 0; g < STEPS; g++) {
			for (let b = 0; b < STEPS; b++) {
				let sum = 0;
				for (let dr = -1; dr <= 1; dr++) {
					for (let dg = -1; dg <= 1; dg++) {
						for (let db = -1; db <= 1; db++) {
							const rr = r + dr;
							const gg = g + dg;
							const bb = b + db;
							if (rr < 0 || gg < 0 || bb < 0 || rr >= STEPS || gg >= STEPS || bb >= STEPS) continue;
							sum += edge[rr * STEPS * STEPS + gg * STEPS + bb] * (dr || dg || db ? 0.5 : 1);
						}
					}
				}
				common[r * STEPS * STEPS + g * STEPS + b] = sum / edgeCount;
			}
		}
	}
	// what each pixel is worth: sharp detail, on the subject, with some colour to it
	const worth = new Float32Array(n);
	for (let y = 1; y < h - 1; y++) {
		for (let x = 1; x < w - 1; x++) {
			const p = y * w + x;
			const sharpness = Math.min(1, Math.hypot(lum[p + 1] - lum[p - 1], lum[p + w] - lum[p - w]) / 28);
			const subject = 1 - Math.min(1, common[tone[p]] / 0.12);
			worth[p] = sharpness * (0.25 + 0.75 * subject) * (0.8 + 0.6 * sat[p]);
		}
	}
	// (running totals, so that the worth of any block is four look-ups)
	const total = new Float64Array((w + 1) * (h + 1));
	for (let y = 0; y < h; y++) {
		let row = 0;
		for (let x = 0; x < w; x++) {
			row += worth[y * w + x];
			total[(y + 1) * (w + 1) + x + 1] = total[y * (w + 1) + x + 1] + row;
		}
	}
	const block = (x0, y0, x1, y1) => (total[y1 * (w + 1) + x1] - total[y0 * (w + 1) + x1] - total[y1 * (w + 1) + x0] + total[y0 * (w + 1) + x0]) / ((x1 - x0) * (y1 - y0));
	const side = Math.max(12, Math.round(Math.min(w, h) * DETAIL_ZOOM));
	const third = side / 3;
	let best = { score: -1, x: 0, y: 0 };
	for (let y = 0; y + side <= h; y += 2) {
		for (let x = 0; x + side <= w; x += 2) {
			// A window is as good as its emptiest ninths: the pattern has to run right across it.
			const ninths = [];
			for (let j = 0; j < 3; j++) {
				for (let i = 0; i < 3; i++) {
					ninths.push(block(Math.round(x + i * third), Math.round(y + j * third), Math.round(x + (i + 1) * third), Math.round(y + (j + 1) * third)));
				}
			}
			ninths.sort((a, b) => a - b);
			const score = ninths[0] + ninths[1] + ninths[2] + ninths[3];
			if (score > best.score) best = { score, x, y };
		}
	}
	const round = (v) => Math.round(v * 100) / 100;
	return [round((best.x + side / 2) / w), round((best.y + side / 2) / h), DETAIL_ZOOM];
}

/**
 * A group's piece of a collage: the close-up of its photo, as a square.
 *
 * @param {string} file  the photo on disk, as large as it comes
 * @param {[number, number, number] | null} crop  the close-up chosen by hand, if any
 * @returns {Promise<(side: number) => Promise<Buffer>>}  makes the piece at the size asked for
 */
export async function closeUp(file, crop) {
	const use = crop ?? (await findDetail(file));
	return async (side) => (await squareCrop(file, side, use)).png().toBuffer();
}

// ───────────────────────── how they are set ─────────────────────────

/** The colour of the lines between the pieces: that of the pale rim the page draws round every photo. */
const SEAM = '#f5f0e6';

/**
 * The cells of a rosette of `n` pieces in a square of side `size`.
 *
 * The middle cell is a regular polygon with one side fewer than there are
 * pieces: a hexagon for seven, then a pentagon, a square and a triangle. Each
 * stands the way it is usually drawn: the hexagon (like the cells of the map
 * itself), the pentagon and the triangle with a corner at the top, the square
 * upright. The other cells are the sectors between rays through its corners,
 * clockwise from the top. The page shows a photo as a disc; within that disc
 * every cell has the same area, so a middle with fewer sides is larger.
 * Beyond the disc the sectors run on to the corners of the picture, which is
 * how the card that describes a group shows it.
 *
 * @returns {{ outline: [number, number][], cx: number, cy: number, side: number }[]}
 *   per cell: its outline, and the centre and side of the square its photo fills
 */
export function rosetteCells(n, size) {
	if (n < 4) throw new Error(`A rosette needs at least four pieces, not ${n}`);
	const R = size / 2;
	const c = size / 2;
	const k = n - 1;
	// (k / 2) r² sin(2π / k), the middle polygon's area, is to be one nth of the disc's
	const r = R * Math.sqrt((2 * Math.PI) / (n * k * Math.sin((2 * Math.PI) / k)));
	// (a corner at the top; for the square, a side)
	const first = k === 4 ? -0.75 * Math.PI : -0.5 * Math.PI;
	const angle = (i) => first + (i * 2 * Math.PI) / k;
	const corner = (i) => [c + r * Math.cos(angle(i)), c + r * Math.sin(angle(i))];
	const far = (i) => [c + 4 * R * Math.cos(angle(i)), c + 4 * R * Math.sin(angle(i))];
	const middle = Array.from({ length: k }, (_, i) => corner(i));
	const cells = [{ outline: middle, cx: c, cy: c, side: 2 * Math.max(...middle.map(([x, y]) => Math.max(Math.abs(x - c), Math.abs(y - c)))) }];
	const apothem = r * Math.cos(Math.PI / k);
	for (let i = 0; i < k; i++) {
		const outline = [corner(i), far(i), far(i + 1), corner(i + 1)];
		// Its photo is centred on the middle of the part of the sector inside the
		// disc, and is large enough to cover all of the sector inside the square.
		const at = (apothem + R) / 2;
		const cx = c + at * Math.cos(angle(i + 0.5));
		const cy = c + at * Math.sin(angle(i + 0.5));
		const reach = Math.max(...withinSquare(outline, size).map(([x, y]) => Math.max(Math.abs(x - cx), Math.abs(y - cy))));
		cells.push({ outline, cx, cy, side: 2 * reach });
	}
	return cells;
}

/** A convex outline cut down to the square from 0 to `size`. */
function withinSquare(outline, size) {
	// each side of the square as a x + b y >= c
	for (const [a, b, c] of [[1, 0, 0], [-1, 0, -size], [0, 1, 0], [0, -1, -size]]) {
		const kept = [];
		for (let i = 0; i < outline.length; i++) {
			const p = outline[i];
			const q = outline[(i + 1) % outline.length];
			const dp = a * p[0] + b * p[1] - c;
			const dq = a * q[0] + b * q[1] - c;
			if (dp >= 0) kept.push(p);
			if (dp >= 0 !== dq >= 0) kept.push([p[0] + (dp / (dp - dq)) * (q[0] - p[0]), p[1] + (dp / (dp - dq)) * (q[1] - p[1])]);
		}
		outline = kept;
	}
	return outline;
}

/**
 * Sets pieces in a rosette, with a fine pale line between them.
 *
 * @param {((side: number) => Promise<Buffer>)[]} pieces  each makes its photo as a square of the side asked for; the first goes in the middle
 * @param {number} size  side of the picture, in pixels
 * @returns {Promise<Buffer>}  the picture, as a PNG
 */
export async function rosette(pieces, size) {
	const cells = rosetteCells(pieces.length, size);
	const points = (outline, dx = 0, dy = 0) => outline.map(([x, y]) => `${(x - dx).toFixed(2)},${(y - dy).toFixed(2)}`).join(' ');
	const layers = [];
	for (const [i, cell] of cells.entries()) {
		const side = Math.ceil(cell.side) + 2;
		const left = Math.round(cell.cx - side / 2);
		const top = Math.round(cell.cy - side / 2);
		// the photo, cut to the shape of its cell...
		const shape = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${side}" height="${side}"><polygon points="${points(cell.outline, left, top)}" fill="#fff"/></svg>`);
		const cut = await sharp(await pieces[i](side))
			.ensureAlpha()
			.composite([{ input: shape, blend: 'dest-in' }])
			.png()
			.toBuffer();
		// ...and trimmed to what falls inside the picture
		const x0 = Math.max(0, left);
		const y0 = Math.max(0, top);
		const x1 = Math.min(size, left + side);
		const y1 = Math.min(size, top + side);
		layers.push({ input: await sharp(cut).extract({ left: x0 - left, top: y0 - top, width: x1 - x0, height: y1 - y0 }).png().toBuffer(), left: x0, top: y0 });
	}
	const seams = cells.map((cell) => `<polygon points="${points(cell.outline)}"/>`).join('');
	layers.push({
		input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"><g fill="none" stroke="${SEAM}" stroke-width="${(size / 150).toFixed(2)}" stroke-linejoin="round">${seams}</g></svg>`),
		left: 0,
		top: 0,
	});
	return sharp({ create: { width: size, height: size, channels: 3, background: '#10141d' } })
		.composite(layers)
		.png()
		.toBuffer();
}
