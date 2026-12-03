// The moments the map can show: now, and three in the past. Shared by the build
// (scripts/build-atlas.mjs bakes one map for each) and the page (the timeline
// along the bottom). Ages are in millions of years ago.

/**
 * @typedef {{
 *   id: string,
 *   at: number,
 *   name: string,
 *   short: string,
 *   when: string,
 *   blurb: string,
 * }} Era
 */

/** @type {readonly Era[]} latest first */
export const ERAS = [
	{
		id: 'now',
		at: 0,
		name: 'Now',
		short: 'Now',
		when: 'Today',
		blurb: 'Every species alive today.',
	},
	{
		id: '50ka',
		at: 0.05,
		name: 'Ice Age',
		short: 'Ice Age',
		when: '50,000 years ago',
		blurb:
			'Mammoths, sabre-toothed cats, giant ground sloths and cave bears; Neanderthals and our own species side by side. The dodo, the great auk and Steller’s sea cow are still here. Cattle, wheat and maize are not yet.',
	},
	{
		id: '66ma',
		at: 66,
		name: 'Last day of the dinosaurs',
		short: 'Dinosaurs',
		when: '66 million years ago',
		blurb:
			'The end of the Cretaceous, the moment before the asteroid: Tyrannosaurus and Triceratops, ammonites in the sea, pterosaurs overhead, and early mammals and birds. Only species known from fossils of that age are here, so the microbes, which leave few, are mostly missing.',
	},
	{
		id: '508ma',
		at: 508,
		name: 'Cambrian seas',
		short: 'Cambrian',
		when: '508 million years ago',
		blurb:
			'The time of the Burgess Shale, soon after animals first diversified: trilobites, Anomalocaris and other early arthropods, sponges and the first relatives of every animal alive today. All life is in the sea.',
	},
];

/** @param {string | null | undefined} id */
export function eraById(id) {
	return ERAS.find((e) => e.id === id) ?? ERAS[0];
}

/** Where an era's map data lives, under /tol/: the present at data/, the past beside it. */
export function eraDataDir(id) {
	return id === 'now' ? 'data/' : `data/era/${id}/`;
}

// ── the timeline: a log scale of years ago, the oldest at the left, then a gap,
// then now at the far right

/** The ends of the timeline's log scale, in years ago, and the gap before now (a share of its width). */
export const TIMELINE = { oldest: 4.6e9, newest: 100, nowGap: 0.07 };

/**
 * Where a moment sits on the timeline, from 0 (the left end) to 1 (now).
 * @param {number} ma millions of years ago (0: now)
 */
export function timelineX(ma) {
	if (!(ma > 0)) return 1;
	const lo = Math.log10(TIMELINE.newest);
	const hi = Math.log10(TIMELINE.oldest);
	const y = Math.min(hi, Math.max(lo, Math.log10(ma * 1e6)));
	return ((hi - y) / (hi - lo)) * (1 - TIMELINE.nowGap);
}

/** Marks along the timeline: [years ago, label]. */
export const TIMELINE_TICKS = [
	[1e9, '1B'],
	[1e8, '100M'],
	[1e7, '10M'],
	[1e6, '1M'],
	[1e5, '100K'],
	[1e4, '10K'],
	[1e3, '1K'],
	[1e2, '100 years ago'],
];

/** The great divisions of time, shaded under the timeline: [from Ma, to Ma, name]. */
export const TIMELINE_BANDS = [
	[4600, 541, 'Precambrian: from the Earth\u2019s beginning to the first abundant animals'],
	[541, 252, 'Paleozoic era, 541\u2013252 million years ago'],
	[252, 66, 'Mesozoic era, the age of dinosaurs, 252\u201366 million years ago'],
	[66, 0, 'Cenozoic era, the age of mammals, the last 66 million years'],
];

/** The year that "years ago" counts back from. */
export const PRESENT_YEAR = 2026;

/**
 * Per-species ages are stored as uint16: 0 for none (a living species has no
 * end), otherwise a log scale of years ago from 1 year to 10 billion.
 */
export const AGE_LOG_MAX = 10;
/** @param {number} ma millions of years ago */
export function encodeAge(ma) {
	if (!(ma > 0)) return 0;
	const years = Math.max(1, ma * 1e6);
	return 1 + Math.min(65534, Math.round((Math.log10(years) / AGE_LOG_MAX) * 65534));
}
/** @param {number} v @returns {number} millions of years ago (0 for none) */
export function decodeAge(v) {
	if (!v) return 0;
	return 10 ** (((v - 1) / 65534) * AGE_LOG_MAX) / 1e6;
}

/** What a species' dates rest on (bit flags, one byte per species). */
export const AGE_KIND = {
	/** no longer alive */
	extinct: 1,
	/** its beginning is the age of its oldest fossil */
	startFossil: 2,
	/** its beginning is estimated from where it sits in the tree */
	startEstimate: 4,
	/** its end is a recorded year */
	endYear: 8,
	/** its end is the age of its youngest fossil */
	endFossil: 16,
	/** dated by hand in scripts/time-curated.txt */
	curated: 32,
	/** died out since 1500, in a year not recorded */
	endSince1500: 64,
};
