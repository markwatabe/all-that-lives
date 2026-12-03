// Harvests open ecological interaction datasets (GloBI, Web of Life, Wikidata)
// plus hand-curated iconic species pairs and diets, resolves them to species leaves in
// Open Tree of Life v16.1, normalizes directionality and subtypes, and writes
// scripts/relations.json.gz matching scripts/relations.schema.json.
//
//   node --max-old-space-size=8192 scripts/fetch-relations.mjs

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { indexTree } from './lib/curated.mjs';
import { BINOMIAL_RE, buildSpeciesResolver } from './lib/species-resolver.mjs';
import { loadTree } from './lib/tree.mjs';
import { RELATION_TYPES, TYPE_CODE_BY_NAME } from '../src/atlas/shared/relations.js';

const ROOT = new URL('../', import.meta.url).pathname;
const CACHE_DIR = join(ROOT, 'scripts/.cache/relations');
const CURATED_PATH = join(ROOT, 'scripts/relations-curated.txt');
const DIET_PATH = join(ROOT, 'scripts/relations-diet.txt');
const OUT_PATH = join(ROOT, 'scripts/relations.json.gz');
mkdirSync(CACHE_DIR, { recursive: true });

const UA = process.env.TOL_USER_AGENT || 'AllLivingThings/1.0 (https://markwatabe.onrender.com/)';
const WIKIDATA_SPARQL = 'https://query.wikidata.org/sparql';

const t0 = Date.now();
const log = (msg) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha1 = (s) => createHash('sha1').update(s).digest('hex');

async function fetchTextCached(cacheKey, url, { headers = {}, timeoutMs = 45000, gzCache = false, tries = 5 } = {}) {
	const file = join(CACHE_DIR, cacheKey + (gzCache ? '.gz' : ''));
	if (existsSync(file)) {
		const raw = readFileSync(file);
		return gzCache ? gunzipSync(raw).toString('utf8') : raw.toString('utf8');
	}
	let lastErr;
	for (let attempt = 0; attempt < tries; attempt++) {
		try {
			const res = await fetch(url, {
				headers: { 'User-Agent': UA, ...headers },
				signal: AbortSignal.timeout(timeoutMs),
			});
			if (res.status === 429 || res.status >= 500) {
				const retryAfter = Number(res.headers.get('retry-after'));
				const wait = (retryAfter > 0 ? retryAfter + 2 : 3 * (attempt + 1)) * 1000;
				await sleep(wait);
				lastErr = new Error(`HTTP ${res.status} for ${url}`);
				continue;
			}
			if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status} for ${url}`), { fatal: true });
			const text = await res.text();
			writeFileSync(file, gzCache ? gzipSync(Buffer.from(text, 'utf8'), { level: 6 }) : text);
			return text;
		} catch (err) {
			if (err.fatal) throw err;
			lastErr = err;
			await sleep(1500 * (attempt + 1));
		}
	}
	throw lastErr;
}

/** Parses RFC 4180 CSV into rows of string cells; skips malformed/checksum trailing lines. */
function parseCsv(text, expectedCols) {
	const rows = [];
	let row = [];
	let cell = '';
	let inQuotes = false;
	const n = text.length;
	for (let i = 0; i < n; i++) {
		const ch = text[i];
		if (inQuotes) {
			if (ch === '"') {
				if (text[i + 1] === '"') {
					cell += '"';
					i++;
				} else {
					inQuotes = false;
				}
			} else {
				cell += ch;
			}
		} else if (ch === '"') {
			inQuotes = true;
		} else if (ch === ',') {
			row.push(cell);
			cell = '';
		} else if (ch === '\r') {
			// skip CR
		} else if (ch === '\n') {
			row.push(cell);
			cell = '';
			if (!expectedCols || row.length === expectedCols) rows.push(row);
			row = [];
		} else {
			cell += ch;
		}
	}
	if (cell.length > 0 || row.length > 0) {
		row.push(cell);
		if (!expectedCols || row.length === expectedCols) rows.push(row);
	}
	return rows;
}

// (species-only resolver imported from ./lib/species-resolver.mjs)

// ───────────────────────── aggregation & priority ─────────────────────────

const TYPE_INFO = new Map(RELATION_TYPES.map((t) => [t.type, t]));
const TYPE_PRIORITY = {
	endosymbiosis: 5,
	lichen: 4,
	mycorrhiza: 4,
	epibiosis: 3,
	commensalism: 2,
	mutualism: 1,
	endoparasitism: 5,
	ectoparasitism: 5,
	parasitoidism: 5,
	phytoparasitism: 5,
	pathogen: 3,
	parasitism: 1,
	eats: 1,
};

// Species the harvested databases sometimes list as a parasite or pathogen of
// another species when the record means the reverse (the human is the host, or
// the observer). Such records are dropped rather than allowed to flip a real
// edge: Homo sapiens.
const NEVER_PARASITE_OTT = new Set([770315]);

function createCollector() {
	const records = new Map();
	const sourceCounts = { globi: 0, wol: 0, wikidata: 0, curated: 0 };

	function add(srcSpecies, dstSpecies, typeName, sourceKey, evidence = 1, note = undefined) {
		if (!srcSpecies || !dstSpecies) return false;
		if (srcSpecies.rank === dstSpecies.rank || srcSpecies.ott === dstSpecies.ott) return false;
		if (srcSpecies.ott <= 0 || dstSpecies.ott <= 0) return false;
		const info = TYPE_INFO.get(typeName);
		if (!info) throw new Error(`Unknown relation type: ${typeName}`);
		if (info.category === 'parasitism' && NEVER_PARASITE_OTT.has(srcSpecies.ott)) return false;

		let a = srcSpecies;
		let b = dstSpecies;
		if (!info.directed && a.ott > b.ott) {
			a = dstSpecies;
			b = srcSpecies;
		}
		const r0 = Math.min(a.rank, b.rank);
		const r1 = Math.max(a.rank, b.rank);
		const key = `${info.category}:${r0}:${r1}`;
		const prev = records.get(key);
		if (!prev) {
			records.set(key, {
				sourceOtt: a.ott,
				sourceName: a.name,
				targetOtt: b.ott,
				targetName: b.name,
				category: info.category,
				type: info.type,
				directed: info.directed,
				sources: [sourceKey],
				evidenceCount: Math.max(1, Math.round(evidence)),
				...(note ? { note } : {}),
			});
			sourceCounts[sourceKey]++;
			return true;
		}
		if (!prev.sources.includes(sourceKey)) {
			prev.sources.push(sourceKey);
			sourceCounts[sourceKey]++;
		}
		prev.evidenceCount += Math.max(1, Math.round(evidence));
		if (TYPE_PRIORITY[info.type] > TYPE_PRIORITY[prev.type]) {
			prev.type = info.type;
			prev.directed = info.directed;
			prev.sourceOtt = a.ott;
			prev.sourceName = a.name;
			prev.targetOtt = b.ott;
			prev.targetName = b.name;
		}
		if (note && !prev.note) prev.note = note;
		return true;
	}

	return { records, sourceCounts, add };
}

// ───────────────────────── main harvest ─────────────────────────

log('loading Open Tree v16.1...');
const tree = loadTree();
const treeIndex = indexTree(tree);
const resolver = buildSpeciesResolver(tree);
log(`species resolver ready: ${resolver.byOtt.size} OTT ids, ${resolver.byName.size} species names`);

const intervalOf = (spec) => {
	const id = treeIndex.find(spec);
	if (id === undefined) return null;
	return [tree.start[id], tree.start[id] + tree.tips[id]];
};
const inInterval = (rank, iv) => iv && rank >= iv[0] && rank < iv[1];

const ivAnimals = intervalOf('Metazoa');
const ivPlants = intervalOf('Chloroplastida');
const ivFungi = intervalOf('Fungi');

const collector = createCollector();

// 1. GloBI paginated harvests
const GLOBI_TYPE_MAP = {
	mutualistOf: ['mutualism', false],
	commensalistOf: ['commensalism', false],
	ectomycorrhizalHostOf: ['mycorrhiza', true], // GloBI source=plant, target=fungus -> swap
	arbuscularMycorrhizalHostOf: ['mycorrhiza', true], // GloBI source=plant, target=fungus -> swap
	hasEctomycorrhizalHost: ['mycorrhiza', false],
	hasArbuscularMycorrhizalHost: ['mycorrhiza', false],
	epiphyteOf: ['epibiosis', false],
	hasEpiphyte: ['epibiosis', true],
	parasiteOf: ['parasitism', false],
	hasParasite: ['parasitism', true],
	endoparasiteOf: ['endoparasitism', false],
	hasEndoparasite: ['endoparasitism', true],
	ectoparasiteOf: ['ectoparasitism', false],
	hasEctoparasite: ['ectoparasitism', true],
	parasitoidOf: ['parasitoidism', false],
	hasParasitoid: ['parasitoidism', true],
	rootparasiteOf: ['phytoparasitism', false],
	hemiparasiteOf: ['phytoparasitism', false],
	pathogenOf: ['pathogen', false],
	allelopathOf: ['pathogen', false],
	hasPathogen: ['pathogen', true],
};

const GLOBI_HARVESTS = [
	{ queryType: 'mutualistOf', maxPages: 2 },
	{ queryType: 'ectomycorrhizalHostOf', maxPages: 2 },
	{ queryType: 'arbuscularMycorrhizalHostOf', maxPages: 2 },
	{ queryType: 'commensalistOf', maxPages: 1 },
	{ queryType: 'epiphyteOf', maxPages: 1 },
	{ queryType: 'parasiteOf', maxPages: 5 },
	{ queryType: 'pathogenOf', maxPages: 4 },
];

for (const { queryType, maxPages } of GLOBI_HARVESTS) {
	const limit = 100000;
	let totalRows = 0;
	let added = 0;
	for (let page = 0; page < maxPages; page++) {
		const offset = page * limit;
		const url =
			`https://api.globalbioticinteractions.org/interaction?interactionType=${encodeURIComponent(queryType)}` +
			`&type=csv&field=source_taxon_name&field=source_taxon_external_id&field=interaction_type` +
			`&field=target_taxon_name&field=target_taxon_external_id&field=number_of_interactions` +
			`&limit=${limit}&offset=${offset}`;
		const csv = await fetchTextCached(`globi_${queryType}_${offset}.csv`, url, { gzCache: true, timeoutMs: 60000 });
		const rows = parseCsv(csv, 6);
		const dataRows = rows.length > 1 ? rows.length - 1 : 0;
		totalRows += dataRows;
		for (let i = 1; i < rows.length; i++) {
			const [sName, sExt, iType, tName, tExt, nStr] = rows[i];
			const mapped = GLOBI_TYPE_MAP[iType];
			if (!mapped) continue;
			const src = resolver.resolve(sName, sExt);
			const dst = resolver.resolve(tName, tExt);
			if (!src || !dst) continue;
			const ev = Math.max(1, parseInt(nStr, 10) || 1);
			const ok = mapped[1]
				? collector.add(dst, src, mapped[0], 'globi', ev)
				: collector.add(src, dst, mapped[0], 'globi', ev);
			if (ok) added++;
		}
		if (dataRows < limit) break;
	}
	log(`GloBI ${queryType}: ${totalRows} rows -> ${added} species links processed`);
}

// 1b. GloBI targeted cross-domain symbioses (endosymbionts, zooxanthellae, rhizobia, lichen photobionts)
const TARGETED_SYMBIOSES = [
	{ taxa: ['Symbiodiniaceae', 'Cladocopium', 'Breviolum', 'Durusdinium'], partnerIv: ivAnimals, type: 'endosymbiosis', role: 'symbiont' },
	{ taxa: ['Buchnera', 'Blochmannia', 'Wigglesworthia', 'Sodalis', 'Hamiltonella', 'Aliivibrio'], partnerIv: ivAnimals, type: 'endosymbiosis', role: 'symbiont' },
	{ taxa: ['Rhizobiaceae', 'Bradyrhizobium', 'Sinorhizobium', 'Mesorhizobium', 'Frankia'], partnerIv: ivPlants, type: 'endosymbiosis', role: 'symbiont', excludeAgrobacterium: true },
	{ taxa: ['Trebouxia', 'Asterochloris', 'Trentepohlia', 'Nostoc'], partnerIv: ivFungi, type: 'lichen', role: 'photobiont' },
];

const SYM_ALLOWED_INTERACTIONS = new Set([
	'symbiontOf', 'mutualistOf', 'hasHost', 'hostOf', 'interactsWith', 'ecologicallyRelatedTo',
	'commensalistOf', 'endosymbiontOf',
]);

let targetedAdded = 0;
for (const group of TARGETED_SYMBIOSES) {
	for (const taxon of group.taxa) {
		const url =
			`https://api.globalbioticinteractions.org/interaction?sourceTaxon=${encodeURIComponent(taxon)}` +
			`&type=csv&field=source_taxon_name&field=source_taxon_external_id&field=interaction_type` +
			`&field=target_taxon_name&field=target_taxon_external_id&field=number_of_interactions&limit=25000`;
		const csv = await fetchTextCached(`globi_src_${taxon}.csv`, url, { gzCache: true, timeoutMs: 45000 });
		const rows = parseCsv(csv, 6);
		for (let i = 1; i < rows.length; i++) {
			const [sName, sExt, iType, tName, tExt, nStr] = rows[i];
			if (!SYM_ALLOWED_INTERACTIONS.has(iType)) continue;
			if (group.excludeAgrobacterium && /Agrobacterium|radiobacter|rhizogenes|vitis\b|tumefaciens/i.test(sName)) continue;
			const src = resolver.resolve(sName, sExt);
			const dst = resolver.resolve(tName, tExt);
			if (!src || !dst) continue;
			if (!inInterval(dst.rank, group.partnerIv)) continue;
			const ev = Math.max(1, parseInt(nStr, 10) || 1);
			// For lichen, convention is source = fungal mycobiont, target = algal/cyanobacterial photobiont
			const ok = group.role === 'photobiont'
				? collector.add(dst, src, group.type, 'globi', ev)
				: collector.add(src, dst, group.type, 'globi', ev);
			if (ok) targetedAdded++;
		}
	}
}
log(`GloBI targeted symbioses: ${targetedAdded} cross-domain links processed`);

// 2. Web of Life ecological networks (Anemone-Fish, Plant-Ant, Host-Parasite)
try {
	const wolInfoCsv = await fetchTextCached('wol_info.csv', 'https://www.web-of-life.es/get_network_info.php', { timeoutMs: 30000 });
	const wolType = new Map();
	for (const row of parseCsv(wolInfoCsv)) {
		if (row.length >= 2 && row[0] !== 'network_name') wolType.set(row[0], row[1]);
	}
	const wolJson = await fetchTextCached('wol_networks.json', 'https://www.web-of-life.es/get_networks.php', { gzCache: true, timeoutMs: 60000 });
	const wolLinks = JSON.parse(wolJson);
	let wolAdded = 0;
	for (const row of wolLinks) {
		const nt = wolType.get(row.network_name) || '';
		if (nt !== 'Anemone-Fish' && nt !== 'Plant-Ant' && nt !== 'Host-Parasite') continue;
		const sp1 = resolver.resolve(row.species1);
		const sp2 = resolver.resolve(row.species2);
		if (!sp1 || !sp2) continue;
		const ev = Math.max(1, Math.round(Number(row.connection_strength) || 1));
		let ok = false;
		if (nt === 'Host-Parasite') {
			// In Web of Life A_HP_* networks, species1 is host and species2 is parasite
			ok = collector.add(sp2, sp1, 'parasitism', 'wol', ev);
		} else {
			ok = collector.add(sp1, sp2, 'mutualism', 'wol', ev);
		}
		if (ok) wolAdded++;
	}
	log(`Web of Life: ${wolAdded} links processed`);
} catch (err) {
	console.warn(`Warning: Web of Life fetch skipped due to error: ${err.message}`);
}

// 3. Wikidata SPARQL: fetch all (ottA, ottB) P2975 pairs in one query and classify by OpenTree clades
let wdAdded = 0;
try {
	const wdQuery = 'SELECT ?ottA ?ottB WHERE { ?a wdt:P9157 ?ottA ; wdt:P2975 ?b . ?b wdt:P9157 ?ottB . }';
	const wdUrl = `${WIKIDATA_SPARQL}?${new URLSearchParams({ query: wdQuery, format: 'json' })}`;
	const wdJson = await fetchTextCached('wd_p2975_all.json', wdUrl, {
		gzCache: true,
		timeoutMs: 45000,
		tries: 3,
	});
	const wdData = JSON.parse(wdJson);

	const anyInterval = (specs) => specs.map(intervalOf).filter(Boolean);
	const inAny = (rank, ivs) => ivs.some((iv) => rank >= iv[0] && rank < iv[1]);

	const symEndoIvs = anyInterval(['Symbiodinium', 'Buchnera', 'Wigglesworthia', 'Wolbachia', 'Aliivibrio', 'Frankia', 'Bradyrhizobium', 'Sinorhizobium']);
	const mycoIvs = anyInterval(['Glomeromycota']);
	const lichenPhotoIvs = anyInterval(['Trebouxia', 'Asterochloris', 'Trentepohlia', 'Cyanobacteria']);
	const endoParIvs = anyInterval(['Apicomplexa', 'Trematoda', 'Cestoda', 'Acanthocephala', 'Euglenozoa', 'Microsporidia']);
	const ectoParIvs = anyInterval(['Siphonaptera', 'Phthiraptera', 'Ixodida']);
	const parasitoidIvs = anyInterval(['Ichneumonoidea', 'Braconidae', 'Chalcidoidea', 'Cynipoidea', 'Cecidomyiidae']);
	const phytoParIvs = anyInterval(['Santalales', 'Rafflesiaceae', 'Striga', 'Cuscuta']);
	const pathogenIvs = anyInterval(['Pucciniales', 'Erysiphales', 'Pleosporales', 'Peronosporomycetes', 'Fungi', 'Bacteria']);
	const genParIvs = anyInterval(['Nematoda']);

	for (const row of wdData.results?.bindings || []) {
		const a = resolver.byOtt.get(Number(row.ottA?.value));
		const b = resolver.byOtt.get(Number(row.ottB?.value));
		if (!a || !b || a.rank === b.rank) continue;

		let type = null;
		let swap = false;
		if (inAny(a.rank, mycoIvs) && inInterval(b.rank, ivPlants)) {
			type = 'mycorrhiza';
		} else if (inAny(a.rank, symEndoIvs) && (inInterval(b.rank, ivAnimals) || inInterval(b.rank, ivPlants))) {
			type = 'endosymbiosis';
		} else if (inAny(a.rank, lichenPhotoIvs) && inInterval(b.rank, ivFungi)) {
			type = 'lichen';
			swap = true;
		} else if (inAny(a.rank, endoParIvs)) {
			type = 'endoparasitism';
		} else if (inAny(a.rank, ectoParIvs)) {
			type = 'ectoparasitism';
		} else if (inAny(a.rank, parasitoidIvs)) {
			type = 'parasitoidism';
		} else if (inAny(a.rank, phytoParIvs) && inInterval(b.rank, ivPlants)) {
			type = 'phytoparasitism';
		} else if (inAny(a.rank, genParIvs) && (inInterval(b.rank, ivAnimals) || inInterval(b.rank, ivPlants))) {
			type = 'parasitism';
		} else if (inAny(a.rank, pathogenIvs) && (inInterval(b.rank, ivPlants) || inInterval(b.rank, ivAnimals))) {
			type = 'pathogen';
		}
		if (!type) continue;
		const ok = swap ? collector.add(b, a, type, 'wikidata', 1) : collector.add(a, b, type, 'wikidata', 1);
		if (ok) wdAdded++;
	}
	log(`Wikidata SPARQL: ${wdData.results?.bindings?.length || 0} raw P2975 pairs -> ${wdAdded} classified links processed`);
} catch (err) {
	console.warn(`Warning: Wikidata SPARQL fetch skipped due to error: ${err.message}`);
}

// 4. Hand-curated iconic associations and diets (same line format)
let curatedCount = 0;
const missingCurated = [];
for (const path of [CURATED_PATH, DIET_PATH]) {
	for (const line of readFileSync(path, 'utf8').split('\n')) {
		const t = line.trim();
		if (!t || t.startsWith('#')) continue;
		const parts = t.split('|').map((s) => s.trim());
		if (parts.length < 3) throw new Error(`Bad curated relation line: ${line}`);
		const [srcSpec, dstSpec, typeName, note] = parts;
		const src = resolver.resolve(srcSpec, /^ott\d+$/.test(srcSpec) ? `OTT:${srcSpec.slice(3)}` : null);
		const dst = resolver.resolve(dstSpec, /^ott\d+$/.test(dstSpec) ? `OTT:${dstSpec.slice(3)}` : null);
		if (!src || !dst) {
			missingCurated.push(`${srcSpec} <-> ${dstSpec} (src=${!!src}, dst=${!!dst})`);
			continue;
		}
		if (!collector.add(src, dst, typeName, 'curated', 10, note)) {
			missingCurated.push(`${srcSpec} -> ${dstSpec} (rejected)`);
			continue;
		}
		curatedCount++;
	}
}
if (missingCurated.length) {
	throw new Error(`Curated relation species not found in tree:\n  ${missingCurated.join('\n  ')}`);
}
log(`curated: ${curatedCount} iconic pairs and diet edges resolved`);

// ───────────────────────── write canonical gzipped JSON ─────────────────────────

const list = [...collector.records.values()];
list.sort(
	(a, b) =>
		(TYPE_CODE_BY_NAME[a.type] - TYPE_CODE_BY_NAME[b.type]) ||
		(a.sourceOtt - b.sourceOtt) ||
		(a.targetOtt - b.targetOtt),
);

const byCategory = { symbiosis: 0, parasitism: 0, diet: 0 };
const byType = {};
for (const r of list) {
	byCategory[r.category]++;
	byType[r.type] = (byType[r.type] || 0) + 1;
}

const payload = {
	version: 1,
	generatedAt: new Date().toISOString(),
	treeSource: 'Open Tree of Life synthetic tree v16.1',
	sources: {
		globi: {
			label: 'Global Biotic Interactions (GloBI)',
			url: 'https://www.globalbioticinteractions.org/',
			license: 'CC0 / CC BY 4.0',
			records: collector.sourceCounts.globi,
		},
		wol: {
			label: 'Web of Life Ecological Networks',
			url: 'https://www.web-of-life.es/',
			license: 'Open academic data',
			records: collector.sourceCounts.wol,
		},
		wikidata: {
			label: 'Wikidata (P2975 / P9157)',
			url: 'https://www.wikidata.org/',
			license: 'CC0',
			records: collector.sourceCounts.wikidata,
		},
		curated: {
			label: 'Curated landmark symbioses, parasitisms and diets',
			url: 'https://all-living-things.local/relations-curated',
			license: 'CC0',
			records: collector.sourceCounts.curated,
		},
	},
	stats: {
		total: list.length,
		byCategory,
		byType,
	},
	records: list,
};

const buf = gzipSync(Buffer.from(JSON.stringify(payload)), { level: 9 });
writeFileSync(OUT_PATH, buf);
log(`wrote scripts/relations.json.gz (${(buf.length / 1024).toFixed(0)} KB): ${list.length} records (symbiosis=${byCategory.symbiosis}, parasitism=${byCategory.parasitism}, diet=${byCategory.diet})`);
log('breakdown by type: ' + JSON.stringify(byType));
