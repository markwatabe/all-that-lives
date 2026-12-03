// What a source image looks like, judged from its pixels. Three questions:
//
//   Is it a line drawing?   Left out without anyone looking (isDrawing).
//   Might it be one?        Put first on the review sheets (isSuspect).
//   Is its subject on a plain backdrop?  Then the tile shows all of the
//                           subject instead of cropping into it (isPlain, tileOf).
//
// Scored against the 3,220 lead images judged by eye in the first two reviews:
// isDrawing caught 38% of the drawings and wrongly took 6 good photos (0.2%,
// all pale micrographs; such files can be listed in longtail-skip.txt under
// "keep"). isSuspect covered 92% of the drawings along with a fifth of the
// good photos, which is why it only decides the order they are reviewed in.

import sharp from 'sharp';

/** How far a pixel may be from the backdrop's tone and still count as backdrop (per channel, of 255). */
const NEAR = 28;

/**
 * @param {string} file  an image on disk
 * @returns {Promise<{ paper: number, light: number, colour: number, solid: number, ring: number, tone: number[] }>}
 *   paper:  share of the picture taken by its most common tone (the backdrop, if it has one)
 *   light:  how light that tone is, 0 to 1
 *   colour: share of the picture that is clearly coloured, and not just a darker shade of the backdrop
 *   solid:  share of everything that is not backdrop lying well inside a shape (thin strokes have no inside)
 *   ring:   share of the picture's outer edge that is backdrop
 *   tone:   the backdrop's colour, [r, g, b]
 */
export async function looksLike(file) {
	const { data, info } = await sharp(file, { failOn: 'none' })
		.rotate()
		.resize(160, 160, { fit: 'inside' })
		.flatten({ background: '#ffffff' })
		.removeAlpha()
		.raw()
		.toBuffer({ resolveWithObject: true });
	const { width: w, height: h, channels: ch } = info;
	const n = w * h;
	// the most common tone, in 16 steps per channel
	const bins = new Uint32Array(4096);
	for (let i = 0; i < data.length; i += ch) bins[((data[i] >> 4) << 8) | ((data[i + 1] >> 4) << 4) | (data[i + 2] >> 4)]++;
	let top = 0;
	for (let b = 1; b < 4096; b++) if (bins[b] > bins[top]) top = b;
	const pr = ((top >> 8) & 15) * 16 + 8;
	const pg = ((top >> 4) & 15) * 16 + 8;
	const pb = (top & 15) * 16 + 8;
	const hueOf = (r, g, b) => Math.atan2(Math.sqrt(3) * (g - b), 2 * r - g - b);
	const paperChroma = (Math.max(pr, pg, pb) - Math.min(pr, pg, pb)) / 255;
	const paperHue = hueOf(pr, pg, pb);

	const isPaper = new Uint8Array(n);
	let paper = 0;
	let colour = 0;
	let sr = 0;
	let sg = 0;
	let sb = 0;
	for (let p = 0, i = 0; p < n; p++, i += ch) {
		const r = data[i];
		const g = data[i + 1];
		const b = data[i + 2];
		if (Math.abs(r - pr) < NEAR && Math.abs(g - pg) < NEAR && Math.abs(b - pb) < NEAR) {
			isPaper[p] = 1;
			paper++;
			sr += r;
			sg += g;
			sb += b;
			continue;
		}
		if ((Math.max(r, g, b) - Math.min(r, g, b)) / 255 < 0.2) continue;
		// on a tinted page, ink and foxing share the page's hue: only another hue counts as colour
		let d = Math.abs(hueOf(r, g, b) - paperHue);
		if (d > Math.PI) d = 2 * Math.PI - d;
		if (paperChroma < 0.08 || d > 0.6) colour++;
	}

	// of what is not backdrop, how much has no backdrop within two pixels?
	let marks = 0;
	let inside = 0;
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) {
			if (isPaper[y * w + x]) continue;
			marks++;
			let clear = 1;
			for (let dy = -2; dy <= 2 && clear; dy++) {
				const yy = y + dy;
				if (yy < 0 || yy >= h) continue;
				for (let dx = -2; dx <= 2; dx++) {
					const xx = x + dx;
					if (xx >= 0 && xx < w && isPaper[yy * w + xx]) {
						clear = 0;
						break;
					}
				}
			}
			inside += clear;
		}
	}

	// the outer two pixels all round
	let edge = 0;
	let edgePaper = 0;
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) {
			if (x > 1 && x < w - 2 && y > 1 && y < h - 2) continue;
			edge++;
			edgePaper += isPaper[y * w + x];
		}
	}

	const round = (v) => Math.round(v * 1000) / 1000;
	const tone = paper ? [sr / paper, sg / paper, sb / paper].map(Math.round) : [pr, pg, pb];
	return {
		paper: round(paper / n),
		light: round((0.299 * pr + 0.587 * pg + 0.114 * pb) / 255),
		colour: round(colour / n),
		solid: round(marks ? inside / marks : 0),
		ring: round(edgePaper / edge),
		tone,
	};
}

/** Thin, colourless marks on white paper that runs to the edges: a line drawing or a page of text. */
export const isDrawing = (f) => f.paper > 0.38 && f.light > 0.8 && f.colour < 0.02 && f.solid < 0.1 && f.ring > 0.8;

/** Largely one light tone with next to nothing of any other colour on it: worth a look. */
export const isSuspect = (f) => f.paper > 0.38 && f.light > 0.55 && f.colour < 0.06;

/** A subject set on a plain backdrop that reaches the edges of the picture. */
export const isPlain = (f) => f.ring > 0.8 && f.paper > 0.3;

/**
 * The square picture a tile is made from.
 *
 * Most photos are cropped to their most eye-catching square. A subject on a
 * plain backdrop (a pinned beetle, a shell on black, a fish on white) is shown
 * whole instead: the backdrop is trimmed away and put back evenly all round,
 * so that the crop does not leave half a fish.
 *
 * @param {string} file
 * @param {number} size   output edge in pixels
 * @param {Awaited<ReturnType<typeof looksLike>>} looks
 * @returns {Promise<import('sharp').Sharp>}
 */
export async function tileOf(file, size, looks) {
	if (!isPlain(looks)) {
		return sharp(file, { failOn: 'none' })
			.rotate()
			.flatten({ background: '#10141d' })
			.resize(size, size, { fit: 'cover', position: sharp.strategy.attention });
	}
	const [r, g, b] = looks.tone;
	const background = { r, g, b };
	const flat = await sharp(file, { failOn: 'none' }).rotate().flatten({ background }).removeAlpha().png().toBuffer();
	let cut;
	try {
		cut = await sharp(flat).trim({ background, threshold: 34 }).png().toBuffer({ resolveWithObject: true });
	} catch {
		cut = { data: flat, info: await sharp(flat).metadata() }; // nothing but backdrop
	}
	let { width, height } = cut.info;
	let img = sharp(cut.data);
	// something more than three times as long as it is wide is shown by its middle
	const LONGEST = 3;
	if (width > height * LONGEST) {
		const keep = Math.round(height * LONGEST);
		img = img.extract({ left: Math.round((width - keep) / 2), top: 0, width: keep, height });
		width = keep;
	} else if (height > width * LONGEST) {
		const keep = Math.round(width * LONGEST);
		img = img.extract({ left: 0, top: Math.round((height - keep) / 2), width, height: keep });
		height = keep;
	}
	// room all round: the tile is shown as a disc, which has no corners
	const side = Math.round(Math.max(width, height) * 1.16);
	const padded = await img
		.extend({
			top: Math.floor((side - height) / 2),
			bottom: Math.ceil((side - height) / 2),
			left: Math.floor((side - width) / 2),
			right: Math.ceil((side - width) / 2),
			background,
		})
		.png()
		.toBuffer();
	return sharp(padded).resize(size, size, { fit: 'fill' });
}
