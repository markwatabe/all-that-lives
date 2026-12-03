// Shared relationship classification constants and binary codec used by both
// the build pipeline (scripts/build-atlas.mjs) and the WebGL map page.

export const TOLR_MAGIC = 0x524c4f54; // "TOLR"
export const TOLR_VERSION = 2;
export const DIRECTED_FLAG = 0x80;

/**
 * Source provenance bitmask values.
 * @type {Record<'globi' | 'wol' | 'wikidata' | 'curated', number>}
 */
export const SOURCE_BITS = {
	globi: 1,
	wol: 2,
	wikidata: 4,
	curated: 8,
};

/**
 * Relationship subtypes partitioned into symbiosis (codes 0..5), parasitism
 * (codes 6..11) and diet (code 12: source eats target, as a regular part of
 * its diet; for humans, what people actually eat rather than could eat).
 * @typedef {'symbiosis' | 'parasitism' | 'diet'} RelationCategory
 * @typedef {'mutualism' | 'endosymbiosis' | 'mycorrhiza' | 'lichen' | 'commensalism' | 'epibiosis' | 'parasitism' | 'endoparasitism' | 'ectoparasitism' | 'parasitoidism' | 'phytoparasitism' | 'pathogen' | 'eats'} RelationType
 * @typedef {{
 *   code: number,
 *   type: RelationType,
 *   category: RelationCategory,
 *   label: string,
 *   sourceRole: string,
 *   targetRole: string,
 *   obo: string,
 *   directed: boolean,
 * }} RelationTypeInfo
 */

/** @type {readonly RelationTypeInfo[]} */
export const RELATION_TYPES = [
	{
		code: 0,
		type: 'mutualism',
		category: 'symbiosis',
		label: 'Mutualism',
		sourceRole: 'Mutualist',
		targetRole: 'Mutualist',
		obo: 'http://purl.obolibrary.org/obo/RO_0002442',
		directed: false,
	},
	{
		code: 1,
		type: 'endosymbiosis',
		category: 'symbiosis',
		label: 'Endosymbiosis',
		sourceRole: 'Endosymbiont',
		targetRole: 'Host',
		obo: 'http://purl.obolibrary.org/obo/RO_0002440',
		directed: true,
	},
	{
		code: 2,
		type: 'mycorrhiza',
		category: 'symbiosis',
		label: 'Mycorrhiza',
		sourceRole: 'Mycorrhizal fungus',
		targetRole: 'Host plant',
		obo: 'http://purl.obolibrary.org/obo/RO_0002804',
		directed: true,
	},
	{
		code: 3,
		type: 'lichen',
		category: 'symbiosis',
		label: 'Lichen symbiosis',
		sourceRole: 'Mycobiont',
		targetRole: 'Photobiont',
		obo: 'http://purl.obolibrary.org/obo/RO_0002442',
		directed: true,
	},
	{
		code: 4,
		type: 'commensalism',
		category: 'symbiosis',
		label: 'Commensalism',
		sourceRole: 'Commensal',
		targetRole: 'Commensal',
		obo: 'http://purl.obolibrary.org/obo/RO_0002441',
		directed: false,
	},
	{
		code: 5,
		type: 'epibiosis',
		category: 'symbiosis',
		label: 'Epibiosis',
		sourceRole: 'Epibiont / epiphyte',
		targetRole: 'Host',
		obo: 'http://purl.obolibrary.org/obo/RO_0008501',
		directed: true,
	},
	{
		code: 6,
		type: 'parasitism',
		category: 'parasitism',
		label: 'Parasitism',
		sourceRole: 'Parasite',
		targetRole: 'Host',
		obo: 'http://purl.obolibrary.org/obo/RO_0002444',
		directed: true,
	},
	{
		code: 7,
		type: 'endoparasitism',
		category: 'parasitism',
		label: 'Endoparasitism',
		sourceRole: 'Endoparasite',
		targetRole: 'Host',
		obo: 'http://purl.obolibrary.org/obo/RO_0002634',
		directed: true,
	},
	{
		code: 8,
		type: 'ectoparasitism',
		category: 'parasitism',
		label: 'Ectoparasitism',
		sourceRole: 'Ectoparasite',
		targetRole: 'Host',
		obo: 'http://purl.obolibrary.org/obo/RO_0002632',
		directed: true,
	},
	{
		code: 9,
		type: 'parasitoidism',
		category: 'parasitism',
		label: 'Parasitoidism',
		sourceRole: 'Parasitoid',
		targetRole: 'Host',
		obo: 'http://purl.obolibrary.org/obo/RO_0002208',
		directed: true,
	},
	{
		code: 10,
		type: 'phytoparasitism',
		category: 'parasitism',
		label: 'Plant parasitism',
		sourceRole: 'Parasitic plant',
		targetRole: 'Host plant',
		obo: 'http://purl.obolibrary.org/obo/RO_0002236',
		directed: true,
	},
	{
		code: 11,
		type: 'pathogen',
		category: 'parasitism',
		label: 'Pathogen',
		sourceRole: 'Pathogen',
		targetRole: 'Host',
		obo: 'http://purl.obolibrary.org/obo/RO_0002556',
		directed: true,
	},
	{
		code: 12,
		type: 'eats',
		category: 'diet',
		label: 'Diet',
		sourceRole: 'Eater',
		targetRole: 'Food',
		obo: 'http://purl.obolibrary.org/obo/RO_0002470',
		directed: true,
	},
];

/**
 * Categories in the order their edges are stored.
 * @type {readonly RelationCategory[]}
 */
export const RELATION_CATEGORIES = ['symbiosis', 'parasitism', 'diet'];
export const SYMBIOSIS_TYPE_COUNT = 6;
/** First type code after the parasitism block (codes 6..11). */
export const PARASITISM_TYPE_END = 12;

/**
 * Index into RELATION_CATEGORIES for a type code: 0 symbiosis, 1 parasitism, 2 diet.
 * @param {number} typeCode
 * @returns {0 | 1 | 2}
 */
export function categoryIndexOf(typeCode) {
	return typeCode < SYMBIOSIS_TYPE_COUNT ? 0 : typeCode < PARASITISM_TYPE_END ? 1 : 2;
}

/** @type {Record<string, number>} */
export const TYPE_CODE_BY_NAME = Object.fromEntries(RELATION_TYPES.map((t) => [t.type, t.code]));

/**
 * Packs sorted, partitioned relation edges into the TOLR v2 binary layout.
 * Edges must be partitioned by category: all symbiosis edges (`typeCode < 6`)
 * first, then all parasitism edges (`6 <= typeCode < 12`), then all diet edges.
 *
 * Layout: a 32-byte header of uint32 [magic, version, total, symbiosis,
 * parasitism, diet, 0, 0], then per edge, as parallel arrays: source rank
 * (uint32), target rank (uint32), type code | directed flag (uint8), source
 * bitmask (uint8) and weight (uint8, 1..255).
 *
 * @param {{
 *   sourceRank: number,
 *   targetRank: number,
 *   typeCode: number,
 *   directed: boolean,
 *   sourcesMask: number,
 *   weight: number,
 * }[]} edges
 * @returns {Uint8Array}
 */
export function encodeRelationsBinary(edges) {
	const total = edges.length;
	const counts = [0, 0, 0];
	let prevCat = 0;
	for (let i = 0; i < total; i++) {
		const cat = categoryIndexOf(edges[i].typeCode);
		if (cat < prevCat) {
			throw new Error(`Edges are not partitioned: ${RELATION_CATEGORIES[cat]} edge at index ${i} after ${RELATION_CATEGORIES[prevCat]} block`);
		}
		prevCat = cat;
		counts[cat]++;
	}

	const offSrc = 32;
	const offDst = offSrc + total * 4;
	const offType = offDst + total * 4;
	const offMask = offType + total;
	const offWeight = offMask + total;
	const out = new Uint8Array(offWeight + total);
	const hdr = new Uint32Array(out.buffer, 0, 8);
	hdr[0] = TOLR_MAGIC;
	hdr[1] = TOLR_VERSION;
	hdr[2] = total;
	hdr[3] = counts[0];
	hdr[4] = counts[1];
	hdr[5] = counts[2];

	const srcArr = new Uint32Array(out.buffer, offSrc, total);
	const dstArr = new Uint32Array(out.buffer, offDst, total);
	const typeArr = new Uint8Array(out.buffer, offType, total);
	const maskArr = new Uint8Array(out.buffer, offMask, total);
	const weightArr = new Uint8Array(out.buffer, offWeight, total);

	for (let i = 0; i < total; i++) {
		const e = edges[i];
		srcArr[i] = e.sourceRank >>> 0;
		dstArr[i] = e.targetRank >>> 0;
		typeArr[i] = (e.typeCode & 0x7f) | (e.directed ? DIRECTED_FLAG : 0);
		maskArr[i] = e.sourcesMask & 0xff;
		weightArr[i] = Math.min(255, Math.max(1, Math.round(e.weight)));
	}
	return out;
}

/**
 * Decodes a TOLR v2 binary buffer into zero-copy typed array views.
 *
 * @param {Uint8Array} bytes
 * @returns {{
 *   totalCount: number,
 *   symbiosisCount: number,
 *   parasitismCount: number,
 *   dietCount: number,
 *   sourceRanks: Uint32Array,
 *   targetRanks: Uint32Array,
 *   typeAndDir: Uint8Array,
 *   sourcesMask: Uint8Array,
 *   weights: Uint8Array,
 * }}
 */
export function decodeRelationsBinary(bytes) {
	const aligned = bytes.byteOffset % 4 === 0 ? bytes : new Uint8Array(bytes);
	if (aligned.byteLength < 32) throw new Error('Relations binary too short');
	const buf = aligned.buffer;
	const base = aligned.byteOffset;
	const hdr = new Uint32Array(buf, base, 8);
	if (hdr[0] !== TOLR_MAGIC) throw new Error(`Invalid relations binary magic: 0x${hdr[0].toString(16)}`);
	if (hdr[1] !== TOLR_VERSION) throw new Error(`Unsupported relations binary version: ${hdr[1]}`);
	const totalCount = hdr[2];
	const symbiosisCount = hdr[3];
	const parasitismCount = hdr[4];
	const dietCount = hdr[5];
	const expected = 32 + totalCount * 11;
	if (aligned.byteLength < expected) {
		throw new Error(`Truncated relations binary: got ${aligned.byteLength} bytes, expected ${expected}`);
	}
	const offSrc = 32;
	const offDst = offSrc + totalCount * 4;
	const offType = offDst + totalCount * 4;
	const offMask = offType + totalCount;
	const offWeight = offMask + totalCount;
	return {
		totalCount,
		symbiosisCount,
		parasitismCount,
		dietCount,
		sourceRanks: new Uint32Array(buf, base + offSrc, totalCount),
		targetRanks: new Uint32Array(buf, base + offDst, totalCount),
		typeAndDir: new Uint8Array(buf, base + offType, totalCount),
		sourcesMask: new Uint8Array(buf, base + offMask, totalCount),
		weights: new Uint8Array(buf, base + offWeight, totalCount),
	};
}
