// How the map speaks of time: the dates on a card, read from the per-species
// ages the build writes (src/atlas/shared/eras.js describes how they are stored).

import { AGE_KIND, decodeAge, PRESENT_YEAR } from './shared/eras.js';

export interface SpeciesTime {
	/** when it began, millions of years ago */
	start: number;
	/** when it ended, millions of years ago (0: still alive) */
	end: number;
	/** what the dates rest on: AGE_KIND bits */
	kind: number;
}

/** One chunk of ages/N.bin.gz: starts, ends (uint16 each) and kinds, per species. */
export function decodeAges(bytes: Uint8Array) {
	const count = bytes.length / 5;
	const buf = bytes.byteOffset % 2 === 0 ? bytes : new Uint8Array(bytes);
	return {
		start: new Uint16Array(buf.buffer, buf.byteOffset, count),
		end: new Uint16Array(buf.buffer, buf.byteOffset + count * 2, count),
		kind: buf.subarray(count * 4, count * 5),
	};
}

export function speciesTime(chunk: ReturnType<typeof decodeAges>, k: number): SpeciesTime {
	return { start: decodeAge(chunk.start[k]), end: decodeAge(chunk.end[k]), kind: chunk.kind[k] };
}

const round = (v: number, step: number) => Math.round(v / step) * step;
const num = (v: number) => v.toLocaleString('en-US');

/** A time ago in words: "2.1 million years ago", "430,000 years ago", "4,000 years ago". */
export function agoText(ma: number): string {
	const y = ma * 1e6;
	if (y >= 1e9) return `${(y / 1e9).toFixed(1).replace(/\.0$/, '')} billion years ago`;
	if (y >= 1e6) return `${y / 1e6 < 10 ? (y / 1e6).toFixed(1).replace(/\.0$/, '') : num(Math.round(y / 1e6))} million years ago`;
	if (y >= 1e5) return `${num(round(y, 10_000))} years ago`;
	if (y >= 1e4) return `${num(round(y, 1_000))} years ago`;
	if (y >= 1e3) return `${num(round(y, 100))} years ago`;
	return `${num(Math.max(1, Math.round(y)))} years ago`;
}

/** Two times ago sharing a unit when they can: "83.6–66 million years ago". */
function spanText(from: number, to: number): string {
	const a = agoText(from);
	const b = agoText(to);
	const unit = (t: string) => t.replace(/^[\d.,]+ /, '');
	if (unit(a) === unit(b)) return `${a.replace(/ .*$/, '')}–${b}`;
	return `${a.replace(/ ago$/, '')} to ${b}`;
}

/** The card's line about when a species lived. */
export function speciesTimeText(t: SpeciesTime): string {
	const startText = (t.kind & AGE_KIND.startFossil ? 'fossils from ' : 'arose about ') + agoText(t.start);
	const estimate = t.kind & AGE_KIND.startEstimate ? ' (estimated from the tree)' : '';
	if (!(t.kind & AGE_KIND.extinct)) {
		if (t.kind & AGE_KIND.curated) return `Arose about ${agoText(t.start)}`;
		return `Living · ${startText}${estimate}`;
	}
	if (t.kind & AGE_KIND.endYear) {
		const year = Math.round(PRESENT_YEAR - t.end * 1e6);
		return `Extinct since ${year} · ${startText}${estimate}`;
	}
	if (t.kind & AGE_KIND.endSince1500) return `Extinct since 1500 · ${startText}${estimate}`;
	if (t.kind & AGE_KIND.startFossil && t.kind & AGE_KIND.endFossil) return `Lived ${spanText(t.start, t.end)}, from its fossils`;
	if (t.kind & AGE_KIND.curated) return `Lived ${spanText(t.start, t.end)}`;
	return `Extinct · died out about ${agoText(t.end)} · ${startText}${estimate}`;
}

/** The card's line about a group: when the last common ancestor of its members lived. */
export function cladeTimeText(ma: number): string {
	return `Arose about ${agoText(ma)}`;
}
