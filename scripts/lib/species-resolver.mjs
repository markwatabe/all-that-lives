// Resolves species binomials and Open Tree taxon IDs to canonical leaf map ranks.
// Deliberately excludes genus/family/higher clades so ecological interactions stay species-level.

export const BINOMIAL_RE = /^(?:Candidatus )?[A-Z][a-z-]+ [a-z][a-z-]+$/;

const BAD_EPITHETS = new Set([
	'sp', 'sp.', 'spp', 'spp.', 'cf', 'cf.', 'aff', 'aff.', 'nr', 'nr.',
	'uncultured', 'environmental', 'bacterium', 'archaeon', 'fungus',
	'endosymbiont', 'symbiont', 'virus', 'phage', 'viroid', 'hybrid', 'x',
]);

const hasBadEpithet = (name) => {
	const parts = name.split(' ');
	const ep = parts[parts.length - 1].toLowerCase();
	return BAD_EPITHETS.has(ep) || ep.length < 2;
};

/**
 * Builds fast lookup tables from Open Tree OTT IDs and binomial species names
 * to canonical leaf ranks in `[0, tree.nLeaves)`.
 *
 * @param {ReturnType<import('./tree.mjs').loadTree>} tree
 */
export function buildSpeciesResolver(tree) {
	const byOtt = new Map();
	const byName = new Map();
	const strainBuckets = new Map();

	const setIfMissing = (map, key, rec) => {
		if (key && !map.has(key)) map.set(key, rec);
	};

	for (let id = 0; id < tree.n; id++) {
		if (tree.mrca[id]) continue;
		const l = tree.label(id);
		if (!l.name) continue;
		if (tree.isLeaf(id)) {
			const rank = tree.start[id];
			const rec = { rank, ott: l.ott, name: l.name };
			if (l.ott > 0) setIfMissing(byOtt, l.ott, rec);
			setIfMissing(byName, l.name, rec);

			const parts = l.name.split(' ');
			let bin = null;
			if (parts[0] === 'Candidatus' && parts.length >= 3) {
				const cand = `${parts[0]} ${parts[1]} ${parts[2]}`;
				if (BINOMIAL_RE.test(cand) && !hasBadEpithet(cand)) bin = cand;
			} else if (parts.length >= 2) {
				const cand = `${parts[0]} ${parts[1]}`;
				if (BINOMIAL_RE.test(cand) && !hasBadEpithet(cand)) bin = cand;
			}
			if (bin) {
				let list = strainBuckets.get(bin);
				if (!list) {
					list = [];
					strainBuckets.set(bin, list);
				}
				list.push(rank);
			}
		} else if (BINOMIAL_RE.test(l.name) && tree.tips[id] <= 4000 && !hasBadEpithet(l.name)) {
			const parts = l.name.split(' ');
			const ep = parts[parts.length - 1];
			const s = tree.start[id];
			const e = s + tree.tips[id];
			let pick = s + (tree.tips[id] >> 1);
			const nom1 = `${l.name} ${ep}`;
			const nom2 = `${l.name} subsp. ${ep}`;
			const nom3 = `${l.name} var. ${ep}`;
			for (let r = s; r < e; r++) {
				const nm = tree.label(tree.leafAt[r]).name;
				if (nm === nom1 || nm === nom2 || nm === nom3) {
					pick = r;
					break;
				}
			}
			const leafOtt = tree.label(tree.leafAt[pick]).ott;
			const rec = { rank: pick, ott: l.ott || leafOtt, name: l.name };
			if (rec.ott > 0) setIfMissing(byOtt, rec.ott, rec);
			setIfMissing(byName, l.name, rec);
		}
	}

	for (const [bin, ranks] of strainBuckets) {
		if (!byName.has(bin)) {
			const med = ranks[ranks.length >> 1];
			const leafLbl = tree.label(tree.leafAt[med]);
			if (leafLbl.ott > 0) {
				byName.set(bin, { rank: med, ott: leafLbl.ott, name: bin });
			}
		}
		if (bin.startsWith('Candidatus ')) {
			const shortBin = bin.slice(11);
			if (!byName.has(shortBin) && byName.has(bin)) {
				byName.set(shortBin, byName.get(bin));
			}
		}
	}

	const cleanName = (s) => (s || '').replace(/^["'\s\u00a0]+|["'\s\u00a0]+$/g, '').replace(/\s+/g, ' ');

	const resolve = (rawName, rawExtId) => {
		if (rawExtId) {
			const m = /^OTT:(\d+)$/.exec(String(rawExtId).trim());
			if (m) {
				const hit = byOtt.get(Number(m[1]));
				if (hit) return hit;
			}
		}
		const cleaned = cleanName(rawName);
		if (!cleaned) return null;
		const exact = byName.get(cleaned);
		if (exact) return exact;
		const parts = cleaned.split(' ');
		if (parts[0] === 'Candidatus' && parts.length >= 3) {
			const cand = `${parts[0]} ${parts[1]} ${parts[2]}`;
			if (BINOMIAL_RE.test(cand) && !hasBadEpithet(cand)) return byName.get(cand) || null;
		} else if (parts.length >= 2) {
			const cand = `${parts[0]} ${parts[1]}`;
			if (BINOMIAL_RE.test(cand) && !hasBadEpithet(cand)) return byName.get(cand) || null;
		}
		return null;
	};

	return { byOtt, byName, resolve };
}
