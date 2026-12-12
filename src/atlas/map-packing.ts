import type { Meta } from './data';
import { layoutCells } from './shared/gosper.js';

/** Interactive base map: tint and picking need no border data. */
export function packCells(meta: Meta, bytes: Uint8Array) {
	const { layout, species } = meta;
	if (bytes.length !== species * 3) throw new Error('Invalid colour data');
	const { col, row, width, height } = layoutCells(layout.order, species, layout.landmasses);
	if (width !== meta.width || height !== meta.height) throw new Error('Layout mismatch between build and page');
	const grid = new Uint32Array(width * height); // species index + 1; 0 = ocean
	const colors = new Uint8Array(width * height * 4);
	for (let i = 0, s = 0; i < species; i++, s += 3) {
		const t = row[i] * width + col[i];
		grid[t] = i + 1;
		const o = t * 4;
		colors[o] = bytes[s];
		colors[o + 1] = bytes[s + 1];
		colors[o + 2] = bytes[s + 2];
		colors[o + 3] = 255;
	}
	return { col, row, grid, colors };
}

/** East, north-east and north-west importance in RGB; their maximum in alpha. */
export function packBorders(meta: Meta, grid: Uint32Array, bytes: Uint8Array) {
	const { width: W, height: H } = meta;
	if (bytes.length !== meta.species * 3) throw new Error('Invalid border data');
	const borders = new Uint8Array(W * H * 4);
	for (let r = 0; r < H; r++) {
		const odd = r & 1;
		for (let c = 0; c < W; c++) {
			const t = r * W + c;
			if (grid[t]) {
				const s = (grid[t] - 1) * 3;
				const e = bytes[s], ne = bytes[s + 1], nw = bytes[s + 2];
				const o = t * 4;
				borders[o] = e;
				borders[o + 1] = ne;
				borders[o + 2] = nw;
				borders[o + 3] = Math.max(e, ne, nw);
				continue;
			}
			// Ocean cells own coastline edges to the E, NE and NW.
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
	return { borders, mips: alphaMaxMips(borders, W, H) };
}

/** Mip chain where each texel is the maximum of the alpha it covers (borders must survive zooming out). */
function alphaMaxMips(base: Uint8Array, w: number, h: number) {
	const levels: { data: Uint8Array; w: number; h: number }[] = [];
	let src = base;
	let sw = w;
	let sh = h;
	while (sw > 1 || sh > 1) {
		const nw = Math.max(1, sw >> 1);
		const nh = Math.max(1, sh >> 1);
		const out = new Uint8Array(nw * nh * 4);
		for (let y = 0; y < nh; y++) {
			const y0 = Math.min(sh - 1, y * 2);
			const y1 = Math.min(sh - 1, y * 2 + 1);
			const y2 = y === nh - 1 ? sh - 1 : y1; // odd sizes: fold the stray last row in
			for (let x = 0; x < nw; x++) {
				const x0 = Math.min(sw - 1, x * 2);
				const x1 = Math.min(sw - 1, x * 2 + 1);
				const x2 = x === nw - 1 ? sw - 1 : x1;
				let m = 0;
				for (const yy of [y0, y1, y2]) {
					const rowOff = yy * sw;
					const a = src[(rowOff + x0) * 4 + 3];
					const b = src[(rowOff + x1) * 4 + 3];
					const c = src[(rowOff + x2) * 4 + 3];
					if (a > m) m = a;
					if (b > m) m = b;
					if (c > m) m = c;
				}
				out[(y * nw + x) * 4 + 3] = m;
			}
		}
		levels.push({ data: out, w: nw, h: nh });
		src = out;
		sw = nw;
		sh = nh;
	}
	return levels;
}
