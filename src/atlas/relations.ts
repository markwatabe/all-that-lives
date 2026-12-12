// Runtime loader and adjacency index for species-to-species ecological relationships.

import { DATA, fetchBytes } from './data';
import { SQRT3_2 } from './shared/gosper.js';
import {
	categoryIndexOf,
	decodeRelationsBinary,
	DIRECTED_FLAG,
	RELATION_CATEGORIES,
	RELATION_TYPES,
	type RelationCategory,
	type RelationType,
} from './shared/relations.js';

/**
 * What a partner is to the species asked about: something it eats ('food'),
 * something that eats it ('eater'), something that lives on it ('parasite'),
 * something it lives on ('host'), or a symbiotic partner.
 */
export type PartnerRole = 'food' | 'parasite' | 'host' | 'partner' | 'eater';

/** Card order, and how each group is headed. */
export const PARTNER_ROLES: readonly { role: PartnerRole; label: string }[] = [
	{ role: 'food', label: 'Eats' },
	{ role: 'parasite', label: 'Parasites & pathogens' },
	{ role: 'host', label: 'Lives on' },
	{ role: 'partner', label: 'Symbiotic partners' },
	{ role: 'eater', label: 'Eaten by' },
];

export interface PartnerRelation {
	partnerRank: number;
	category: RelationCategory;
	role: PartnerRole;
	typeCode: number;
	type: RelationType;
	typeLabel: string;
	phrase: string;
	directed: boolean;
	sourcesMask: number;
	weight: number;
}

export interface PartnerGroup {
	role: PartnerRole;
	label: string;
	/** distinct partners in this role, of which `items` holds the strongest */
	total: number;
	items: PartnerRelation[];
}

/** One species linked to a selection from outside it. */
export interface SelectionPartner {
	rank: number;
	/** where its cell is, in cells */
	wx: number;
	wy: number;
	role: PartnerRole;
	typeCode: number;
	weight: number;
}

/**
 * The relationships that touch a selection, ready to draw: one instance per
 * edge, [sx, sy, tx, ty, sourceRank, targetRank, typeCode, strength], laid out
 * from source to target (parasite to host, eater to food), and one hex beacon
 * per partner, [wx, wy, rank, typeCode]. `partners` lists the species outside
 * the selection in the order their photos are wanted: the roles taken in turn
 * (what it eats, what lives on it, ...), each strongest link first, so that a
 * short list still shows every kind of link.
 */
export interface SelectionEdges {
	edges: Float32Array;
	edgeCount: number;
	pins: Float32Array;
	pinCount: number;
	partners: SelectionPartner[];
}

export interface RelationsStore {
	totalCount: number;
	symbiosisCount: number;
	parasitismCount: number;
	dietCount: number;
	/** Instanced arc attributes for the 'symbiosis' layer: [ax, ay, bx, by, rankA, rankB, typeCode, weightNorm] */
	edgeInstances: Float32Array;
	/** Instanced hex pin attributes for symbiotic species: [wx, wy, rank, dominantTypeCode] */
	pinInstances: Float32Array;
	pinCount: number;
	countSymbiosisInRange: (a: number, b: number) => number;
	/** partners of a small range (at most 128 species), grouped by role, strongest first */
	partnersForRange: (a: number, b: number, perGroup?: number) => PartnerGroup[];
	/** every edge with an end in [a, b), the strongest `cap` of them if there are more */
	edgesForSelection: (a: number, b: number, cap?: number) => SelectionEdges;
}

function relationPhrase(typeCode: number, isSource: boolean): string {
	switch (typeCode) {
		case 0:
			return 'Mutualist with';
		case 1:
			return isSource ? 'Endosymbiont of' : 'Hosts endosymbiont';
		case 2:
			return isSource ? 'Mycorrhizal on' : 'Mycorrhizal partner';
		case 3:
			return isSource ? 'Photobiont partner' : 'Lichen mycobiont';
		case 4:
			return 'Commensal with';
		case 5:
			return isSource ? 'Epiphyte / epibiont on' : 'Hosts epibiont';
		case 6:
			return isSource ? 'Parasite of' : 'Parasitized by';
		case 7:
			return isSource ? 'Endoparasite of' : 'Endoparasitized by';
		case 8:
			return isSource ? 'Ectoparasite of' : 'Ectoparasitized by';
		case 9:
			return isSource ? 'Parasitoid of' : 'Parasitized by';
		case 10:
			return isSource ? 'Parasitic on' : 'Parasitized by';
		case 11:
			return isSource ? 'Pathogen of' : 'Infected by';
		case 12:
			return isSource ? 'Eats' : 'Eaten by';
		default:
			return 'Associated with';
	}
}

/**
 * Reorders each run of equally strong partners (sorted by map order) so that
 * any first few of them are spread across the map rather than bunched in one
 * corner of it: the run is taken in bit-reversed order (0, ½, ¼, ¾, …).
 */
function spreadTies(list: SelectionPartner[]): SelectionPartner[] {
	const out: SelectionPartner[] = [];
	for (let i = 0; i < list.length; ) {
		let j = i + 1;
		while (j < list.length && list[j].weight === list[i].weight) j++;
		const n = j - i;
		const bits = Math.max(1, Math.ceil(Math.log2(n)));
		for (let k = 0; k < 1 << bits; k++) {
			let rev = 0;
			for (let b = 0; b < bits; b++) if (k & (1 << b)) rev |= 1 << (bits - 1 - b);
			if (rev < n) out.push(list[i + rev]);
		}
		i = j;
	}
	return out;
}

export async function loadRelations(col: Int16Array, row: Int16Array): Promise<RelationsStore> {
	const bytes = await fetchBytes(`${DATA}relations.bin.gz`);
	const bin = decodeRelationsBinary(bytes);
	const { totalCount, symbiosisCount, parasitismCount, dietCount, sourceRanks, targetRanks, typeAndDir, sourcesMask, weights } = bin;

	const edgeInstances = new Float32Array(symbiosisCount * 8);
	const symAdj = new Map<number, number[]>();
	const allAdj = new Map<number, number[]>();
	// Track each unique symbiotic species hex and its highest-weight / priority typeCode
	const pinInfo = new Map<number, { typeCode: number; weight: number }>();

	const pushAdj = (map: Map<number, number[]>, rank: number, idx: number) => {
		let arr = map.get(rank);
		if (!arr) {
			arr = [];
			map.set(rank, arr);
		}
		arr.push(idx);
	};

	const worldX = (rank: number) => col[rank] + 0.5 * (row[rank] & 1);
	const worldY = (rank: number) => row[rank] * SQRT3_2;

	for (let i = 0; i < totalCount; i++) {
		const a = sourceRanks[i];
		const b = targetRanks[i];
		const td = typeAndDir[i];
		const typeCode = td & 0x7f;
		const w = weights[i];

		pushAdj(allAdj, a, i);
		pushAdj(allAdj, b, i);

		if (i < symbiosisCount) {
			pushAdj(symAdj, a, i);
			pushAdj(symAdj, b, i);

			const o = i * 8;
			edgeInstances[o] = worldX(a);
			edgeInstances[o + 1] = worldY(a);
			edgeInstances[o + 2] = worldX(b);
			edgeInstances[o + 3] = worldY(b);
			edgeInstances[o + 4] = a;
			edgeInstances[o + 5] = b;
			edgeInstances[o + 6] = typeCode;
			edgeInstances[o + 7] = Math.min(1, Math.log2(w + 1) / 5);

			for (const r of [a, b]) {
				const prev = pinInfo.get(r);
				if (!prev || w > prev.weight || (w === prev.weight && typeCode < prev.typeCode)) {
					pinInfo.set(r, { typeCode, weight: w });
				}
			}
		}
	}

	const pinCount = pinInfo.size;
	const pinInstances = new Float32Array(pinCount * 4);
	let p = 0;
	for (const [rank, info] of pinInfo) {
		pinInstances[p] = worldX(rank);
		pinInstances[p + 1] = worldY(rank);
		pinInstances[p + 2] = rank;
		pinInstances[p + 3] = info.typeCode;
		p += 4;
	}

	function countSymbiosisInRange(a: number, b: number): number {
		if (symbiosisCount === 0 || b <= a) return 0;
		if (b - a <= 256) {
			const seen = new Set<number>();
			for (let r = a; r < b; r++) {
				const list = symAdj.get(r);
				if (!list) continue;
				for (let k = 0; k < list.length; k++) seen.add(list[k]);
			}
			return seen.size;
		}
		let count = 0;
		for (let i = 0; i < symbiosisCount; i++) {
			const s = sourceRanks[i];
			const t = targetRanks[i];
			if ((s >= a && s < b) || (t >= a && t < b)) count++;
		}
		return count;
	}

	function roleOf(typeCode: number, isSource: boolean): PartnerRole {
		const cat = categoryIndexOf(typeCode);
		if (cat === 2) return isSource ? 'food' : 'eater';
		if (cat === 1) return isSource ? 'host' : 'parasite';
		return 'partner';
	}

	function partnersForRange(a: number, b: number, perGroup = 8): PartnerGroup[] {
		if (b <= a || b - a > 128) return [];
		const seenEdges = new Set<number>();
		const byRole = new Map<PartnerRole, Map<number, PartnerRelation>>();
		for (let r = a; r < b; r++) {
			const list = allAdj.get(r);
			if (!list) continue;
			for (let k = 0; k < list.length; k++) {
				const idx = list[k];
				if (seenEdges.has(idx)) continue;
				seenEdges.add(idx);
				const src = sourceRanks[idx];
				const dst = targetRanks[idx];
				const isSource = src === r;
				const partnerRank = isSource ? dst : src;
				if (partnerRank >= a && partnerRank < b) continue;
				const td = typeAndDir[idx];
				const typeCode = td & 0x7f;
				const role = roleOf(typeCode, isSource);
				let partners = byRole.get(role);
				if (!partners) byRole.set(role, (partners = new Map()));
				const prev = partners.get(partnerRank);
				// (several subspecies of the selection can share a partner: keep the strongest link)
				if (prev && prev.weight >= weights[idx]) continue;
				const info = RELATION_TYPES[typeCode] ?? RELATION_TYPES[0];
				partners.set(partnerRank, {
					partnerRank,
					category: RELATION_CATEGORIES[categoryIndexOf(typeCode)],
					role,
					typeCode,
					type: info.type,
					typeLabel: info.label,
					phrase: relationPhrase(typeCode, isSource),
					directed: (td & DIRECTED_FLAG) !== 0,
					sourcesMask: sourcesMask[idx],
					weight: weights[idx],
				});
			}
		}
		const groups: PartnerGroup[] = [];
		for (const { role, label } of PARTNER_ROLES) {
			const partners = byRole.get(role);
			if (!partners) continue;
			const items = [...partners.values()].sort((x, y) => y.weight - x.weight || x.typeCode - y.typeCode || x.partnerRank - y.partnerRank);
			groups.push({ role, label, total: items.length, items: items.slice(0, perGroup) });
		}
		return groups;
	}

	/** How strongly one edge is drawn when `n` edges of its category are drawn together (fewer edges, each stronger). */
	const crowdFactor = (n: number) => Math.min(1, Math.max(0.4, 1.3 - 0.11 * Math.log2(Math.max(1, n))));

	function edgesForSelection(a: number, b: number, cap = 4000): SelectionEdges {
		const hits: number[] = [];
		if (b - a <= 256) {
			// Short selections already have an index. Count internal edges once.
			const seen = new Set<number>();
			for (let rank = a; rank < b; rank++) {
				for (const edge of allAdj.get(rank) ?? []) seen.add(edge);
			}
			for (const edge of seen) hits.push(edge);
		} else {
			for (let i = 0; i < totalCount; i++) {
				const s = sourceRanks[i];
				const t = targetRanks[i];
				if ((s >= a && s < b) || (t >= a && t < b)) hits.push(i);
			}
		}
		let chosen = hits;
		if (chosen.length > cap) chosen = [...hits].sort((x, y) => weights[y] - weights[x] || x - y).slice(0, cap);
		// drawn by category (symbiosis, parasitism, diet), weakest first so the strongest lie on top
		chosen.sort((x, y) => categoryIndexOf(typeAndDir[x] & 0x7f) - categoryIndexOf(typeAndDir[y] & 0x7f) || weights[x] - weights[y] || x - y);
		const perCategory = [0, 0, 0];
		for (const i of chosen) perCategory[categoryIndexOf(typeAndDir[i] & 0x7f)]++;

		const edges = new Float32Array(chosen.length * 8);
		const pinOf = new Map<number, number>();
		const partnerOf = new Map<number, SelectionPartner>();
		const meet = (rank: number, typeCode: number, isSource: boolean, weight: number) => {
			const prev = partnerOf.get(rank);
			if (prev && prev.weight >= weight) return;
			partnerOf.set(rank, { rank, wx: worldX(rank), wy: worldY(rank), role: roleOf(typeCode, isSource), typeCode, weight });
		};
		for (let k = 0; k < chosen.length; k++) {
			const i = chosen[k];
			const s = sourceRanks[i];
			const t = targetRanks[i];
			const typeCode = typeAndDir[i] & 0x7f;
			const weightNorm = Math.min(1, Math.log2(weights[i] + 1) / 5);
			const o = k * 8;
			edges[o] = worldX(s);
			edges[o + 1] = worldY(s);
			edges[o + 2] = worldX(t);
			edges[o + 3] = worldY(t);
			edges[o + 4] = s;
			edges[o + 5] = t;
			edges[o + 6] = typeCode;
			edges[o + 7] = (0.35 + 0.65 * weightNorm) * crowdFactor(perCategory[categoryIndexOf(typeCode)]);
			// a beacon on each partner (the selection has its outline already); later categories win a shared cell
			for (const r of [s, t]) if (r < a || r >= b) pinOf.set(r, typeCode);
			const sIn = s >= a && s < b;
			const tIn = t >= a && t < b;
			if (sIn && !tIn) meet(t, typeCode, true, weights[i]);
			else if (tIn && !sIn) meet(s, typeCode, false, weights[i]);
		}
		const byRole = PARTNER_ROLES.map(({ role }) =>
			spreadTies([...partnerOf.values()].filter((q) => q.role === role).sort((x, y) => y.weight - x.weight || x.rank - y.rank)),
		);
		const partners: SelectionPartner[] = [];
		for (let k = 0; partners.length < partnerOf.size; k++) {
			for (const list of byRole) if (k < list.length) partners.push(list[k]);
		}
		const pins = new Float32Array(pinOf.size * 4);
		let p = 0;
		for (const [rank, typeCode] of pinOf) {
			pins[p] = worldX(rank);
			pins[p + 1] = worldY(rank);
			pins[p + 2] = rank;
			pins[p + 3] = typeCode;
			p += 4;
		}
		return { edges, edgeCount: chosen.length, pins, pinCount: pinOf.size, partners };
	}

	return {
		totalCount,
		symbiosisCount,
		parasitismCount,
		dietCount,
		edgeInstances,
		pinInstances,
		pinCount,
		countSymbiosisInRange,
		partnersForRange,
		edgesForSelection,
	};
}
