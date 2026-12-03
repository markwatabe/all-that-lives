// Colour helpers for the atlas. Everything is reasoned about in OKLCH so that
// "a bit lighter" or "a slightly different hue" means the same thing everywhere.

/** OKLCH (L 0..1, C ~0..0.3, h degrees) to 8-bit sRGB. */
export function oklch(L, C, h) {
	const hr = (h * Math.PI) / 180;
	const a = C * Math.cos(hr);
	const b = C * Math.sin(hr);
	const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
	const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
	const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
	const lin = [
		4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
		-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
		-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
	];
	return lin.map((x) => {
		const v = x <= 0.0031308 ? 12.92 * x : 1.055 * Math.max(x, 0) ** (1 / 2.4) - 0.055;
		return Math.max(0, Math.min(255, Math.round(v * 255)));
	});
}

export const hex = ([r, g, b]) => '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('');

/** Small deterministic PRNG so the map looks the same on every build. */
export function mulberry32(seed) {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/**
 * Hue anchors for the big, recognisable groups: warm colours for arthropods,
 * blues for vertebrates, greens for plants, violets for fungi, slate for
 * microbes. Everything else inherits from its nearest anchored ancestor and is
 * nudged slightly so neighbouring territories stay distinguishable.
 *
 * Keys are curated.txt node specs.  [hue, chroma, lightness]
 */
export const ANCHORS = {
	'cellular organisms': [250, 0.03, 0.5],
	Bacteria: [222, 0.055, 0.5],
	Archaea: [265, 0.075, 0.55],
	ott304358: [200, 0.06, 0.52], // eukaryotes not otherwise claimed (small protist lineages)

	Metazoa: [55, 0.09, 0.56],
	Porifera: [338, 0.1, 0.6],
	Cnidaria: [322, 0.115, 0.58],
	ott641212: [305, 0.1, 0.6],
	Echinodermata: [10, 0.12, 0.57],
	Tunicata: [285, 0.08, 0.58],
	Vertebrata: [248, 0.1, 0.55],
	Actinopterygii: [232, 0.105, 0.56],
	Chondrichthyes: [222, 0.07, 0.5],
	Amphibia: [172, 0.095, 0.58],
	Mammalia: [282, 0.1, 0.56],
	Aves: [258, 0.115, 0.6],
	Squamata: [158, 0.1, 0.54],
	Testudines: [150, 0.075, 0.5],
	Mollusca: [192, 0.095, 0.57],
	Annelida: [208, 0.085, 0.54],
	Platyhelminthes: [178, 0.075, 0.52],
	Bryozoa: [200, 0.06, 0.6],
	Nematoda: [100, 0.05, 0.54],
	Chelicerata: [18, 0.125, 0.52],
	Myriapoda: [42, 0.1, 0.48],
	Malacostraca: [0, 0.125, 0.6],
	Copepoda: [350, 0.09, 0.62],
	Collembola: [75, 0.06, 0.56],
	Insecta: [62, 0.11, 0.6],
	Coleoptera: [34, 0.135, 0.58],
	Lepidoptera: [352, 0.13, 0.62],
	Trichoptera: [330, 0.09, 0.56],
	Diptera: [92, 0.125, 0.66],
	Hymenoptera: [68, 0.135, 0.64],
	Hemiptera: [118, 0.105, 0.6],
	Orthoptera: [128, 0.085, 0.54],
	Blattodea: [48, 0.085, 0.47],
	Mantodea: [138, 0.1, 0.58],
	Odonata: [205, 0.11, 0.62],
	Psocodea: [80, 0.06, 0.55],
	Thysanoptera: [58, 0.06, 0.52],
	Neuroptera: [110, 0.08, 0.64],

	Fungi: [300, 0.105, 0.55],
	Ascomycota: [292, 0.105, 0.54],
	Basidiomycota: [326, 0.115, 0.57],

	Chloroplastida: [142, 0.11, 0.56],
	Magnoliopsida: [140, 0.115, 0.57],
	mrcaott248ott67236: [150, 0.12, 0.58],
	mrcaott2ott557: [128, 0.12, 0.57],
	mrcaott121ott5390: [112, 0.115, 0.6],
	Magnoliidae: [160, 0.09, 0.52],
	Acrogymnospermae: [165, 0.085, 0.45],
	Polypodiopsida: [152, 0.1, 0.48],
	Bryophyta: [132, 0.085, 0.47],
	Marchantiophyta: [120, 0.075, 0.5],
	Chlorophyta: [168, 0.1, 0.6],

	SAR: [188, 0.085, 0.55],
	Stramenopiles: [95, 0.075, 0.5],
	Alveolata: [198, 0.095, 0.58],
	Rhizaria: [70, 0.06, 0.62],
	Rhodophyta: [5, 0.115, 0.5],
	Excavata: [135, 0.06, 0.6],
	Amoebozoa: [45, 0.07, 0.6],

	mrcaott50ott1100: [230, 0.07, 0.52],
	Actinobacteria: [205, 0.065, 0.55],
	Cyanobacteria: [185, 0.085, 0.55],
	mrcaott184ott100016: [255, 0.07, 0.5],
};
