// The chosen photos for each curated group live in picks.txt:
//
//   node spec | File:Title on Commons.jpg | fx,fy,zoom
//   node spec | File:Cover.jpg@fx,fy,zoom ; File:Second.jpg ; File:Third.jpg@0.5,0.5,0.8
//
// The first photo is always the cover photo (used on the map disc, trail, and
// initial card view). Optional crops specify the focal point as fractions of
// the image width/height, and how much of the shorter side to keep (1 = all of it).
// Without a crop, it is chosen automatically around the most salient area.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import sharp from 'sharp';

export const PICKS_PATH = new URL('../picks.txt', import.meta.url).pathname;

function parseCrop(s) {
	const nums = (s || '').split(',').map(Number);
	return nums.length === 3 && nums.every(Number.isFinite) ? nums : null;
}

function parsePhotoItem(item) {
	const at = item.lastIndexOf('@');
	if (at >= 0 && /^[\d.,]+$/.test(item.slice(at + 1))) {
		const crop = parseCrop(item.slice(at + 1));
		if (crop) return { file: item.slice(0, at).trim(), crop };
	}
	return { file: item.trim(), crop: null };
}

/** @returns {Map<string, { file: string, crop: [number, number, number] | null, photos: { file: string, crop: [number, number, number] | null }[] }>} */
export function loadPicks() {
	const out = new Map();
	if (!existsSync(PICKS_PATH)) return out;
	for (const line of readFileSync(PICKS_PATH, 'utf8').split('\n')) {
		const t = line.trim();
		if (!t || t.startsWith('#')) continue;
		const [spec, fileCol, cropCol] = t.split('|').map((s) => s.trim());
		if (!spec || !fileCol) continue;
		const photos = fileCol.split(/\s*;\s*(?=File:)/).map(parsePhotoItem).filter((p) => p.file);
		if (!photos.length) continue;
		const colCrop = parseCrop(cropCol);
		if (colCrop && !photos[0].crop) photos[0].crop = colCrop;
		out.set(spec, { file: photos[0].file, crop: photos[0].crop, photos });
	}
	return out;
}

export function savePicks(picks, order) {
	const lines = [
		'# Chosen photo(s) for each curated group. First photo is the cover. See lib/picks.mjs for the format.',
		'# node | Commons file | fx,fy,zoom (optional crop)',
		'',
	];
	for (const spec of order) {
		const p = picks.get(spec);
		if (!p) continue;
		const photos = p.photos?.length ? p.photos : [{ file: p.file, crop: p.crop ?? null }];
		if (photos.length === 1) {
			const c = photos[0].crop ?? p.crop;
			lines.push(`${spec} | ${photos[0].file}${c ? ` | ${c.join(',')}` : ''}`);
		} else {
			const formatted = photos.map((x) => `${x.file}${x.crop ? `@${x.crop.join(',')}` : ''}`).join(' ; ');
			lines.push(`${spec} | ${formatted}`);
		}
	}
	writeFileSync(PICKS_PATH, lines.join('\n') + '\n');
}

/** First candidate, in the order the search ranked them (featured pictures come first). */
export function autoPick(entry) {
	return entry?.list?.[0]?.title ?? null;
}

/**
 * Square crop of an image file.
 * @param {string} path
 * @param {number} size  output edge in pixels
 * @param {[number, number, number] | null} crop  fx, fy, zoom
 */
export async function squareCrop(path, size, crop) {
	const img = sharp(path, { failOn: 'none' }).rotate();
	if (!crop) return img.resize(size, size, { fit: 'cover', position: sharp.strategy.attention });
	const meta = await sharp(path, { failOn: 'none' }).metadata();
	const swap = (meta.orientation || 1) >= 5;
	const w = swap ? meta.height : meta.width;
	const h = swap ? meta.width : meta.height;
	const [fx, fy, zoom] = crop;
	const side = Math.max(16, Math.round(Math.min(w, h) * Math.min(1, Math.max(0.05, zoom))));
	const left = Math.max(0, Math.min(w - side, Math.round(fx * w - side / 2)));
	const top = Math.max(0, Math.min(h - side, Math.round(fy * h - side / 2)));
	return img.extract({ left, top, width: side, height: side }).resize(size, size);
}
