// Which uncurated taxa get an automatic thumbnail (their Wikidata lead image).

import { existsSync, readFileSync } from 'node:fs';

/**
 * The smallest and largest groups that get an automatic photo. The floor is a
 * matter of taste and of how many photos one wants to host: Wikidata has a
 * usable lead image for roughly 46% of named groups of 30 to 119 tips, 34% of
 * those of 10 to 29 and 22% of those of 2 to 9 (sampled December 2026).
 */
export const LONG_TAIL_MIN = 30;
export const LONG_TAIL_MAX = 20000;

/**
 * File names that are almost never a good portrait of the organism: maps,
 * diagrams, museum specimens, and plates or figures lifted from old monographs
 * and journal articles.
 */
export const JUNK = new RegExp(
	[
		'\\b(map|range|distribution|diagram|logo|icon|phylogen\\w*|cladogram|chart|drawing|sketch|illustration)\\b',
		'\\b(fossil|skeleton|skull|specimen|holotype|lectotype|syntype|paratype|herbarium|mhnt|naturalis)\\b',
		'\\b(plate|planche|tafel|taf|lithograph|engraving|woodcut|haeckel|ergebnisse|expedition|naturgeschichte|monograph\\w*)\\b',
		'\\b(pl|fig|figs|figure|figures|abb|tab)[. -]*[0-9ivxlc]+\\b',
		// numbered plates run into the title ("…BritishIslandsPlate29"), and scans from particular old works
		'(plate|tafel)\\s*\\d+',
		'\\bPZSL|\\bPSM V\\d+|\\bFMIB\\b|\\bPTRS\\s*\\d+|zweifl[uü]gel|iconographia',
	].join('|'),
	'i',
);

export const usableFileName = (title) => /\.(jpe?g|png|tiff?)$/i.test(title) && !JUNK.test(title.replaceAll('_', ' '));

/**
 * The hand-kept list of Commons files, longtail-skip.txt:
 *
 *   File:Title.jpg  # why       not a usable portrait; found by eye
 *   keep File:Title.jpg  # why  a good photo that the automatic check for line
 *                               drawings (lib/looks.mjs) would otherwise leave out
 *
 * @returns {{ skip: Set<string>, keep: Set<string> }} file titles
 */
export function loadSkips(path = new URL('../longtail-skip.txt', import.meta.url).pathname) {
	const skip = new Set();
	const keep = new Set();
	if (!existsSync(path)) return { skip, keep };
	for (const line of readFileSync(path, 'utf8').split('\n')) {
		const entry = line.split('  #')[0].trim();
		if (entry.startsWith('File:')) skip.add(entry);
		else if (entry.startsWith('keep File:')) keep.add(entry.slice(5));
	}
	return { skip, keep };
}

/**
 * Walks the tree top-down and keeps named taxa that (a) are a sensible size,
 * (b) have an image, (c) are not just the same territory as the photo group
 * above them, and (d) are not mostly one curated group (whose reviewed photo
 * should win).
 *
 * @param {(ott: number) => boolean} hasImage
 * @returns {{ id: number, ott: number, start: number, tips: number }[]}
 */
export function selectLongTail(tree, curated, hasImage) {
	const curatedIds = new Set(curated.map((c) => c.id));
	const curatedBelow = new Uint32Array(tree.n);
	for (const c of curated) {
		for (let p = tree.parent[c.id]; p >= 0; p = tree.parent[p]) {
			if (curatedBelow[p] >= c.tips) break;
			curatedBelow[p] = c.tips;
		}
	}
	const accepted = [];
	const stack = []; // photo groups above the current node, as [id, end of interval]
	for (const id of tree.order) {
		if (tree.isLeaf(id)) continue;
		const t = tree.tips[id];
		const start = tree.start[id];
		while (stack.length && stack[stack.length - 1][1] <= start) stack.pop();
		if (!curatedIds.has(id)) {
			if (!tree.isNamed(id) || t < LONG_TAIL_MIN || t > LONG_TAIL_MAX) continue;
			const ott = tree.label(id).ott;
			if (!hasImage(ott)) continue;
			const above = stack.length ? stack[stack.length - 1][0] : -1;
			if (above >= 0 && t > 0.8 * tree.tips[above]) continue;
			if (curatedBelow[id] > 0.6 * t) continue;
			accepted.push({ id, ott, start, tips: t });
		}
		stack.push([id, start + t]);
	}
	return accepted;
}
