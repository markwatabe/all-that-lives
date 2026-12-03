// Step 3d of the pipeline: what is known about when each species lived.
//
//   node --max-old-space-size=8192 scripts/fetch-time.mjs
//
// Gathers, from open sources, and caches in scripts/.cache/time/:
//
//   The Paleobiology Database (PBDB, paleobiodb.org): every accepted extinct
//   species, with the ages of its oldest and youngest fossils and its place in
//   PBDB's classification; the oldest fossils of living species; and the oldest
//   fossils of every higher group.
//
//   The Open Tree Taxonomy 3.7.3 (the taxonomy behind the synthetic tree): which
//   species on the map it flags extinct, and its synonyms, so that PBDB's
//   "Homo neanderthalensis" is known to be the map's "Homo sapiens neanderthalensis".
//
//   Wikidata: the IUCN Red List status of ~150,000 species (any status other
//   than Extinct says a species is still alive), and extinction dates (P8556).
//
// and writes scripts/time.json.gz (see "Time" in scripts/README.md):
//
//   groups   fossil groups the map lacks, to be added to it: [name, parent], the
//            parent being an earlier group (index) or a node of the tree (-ott)
//   fossils  extinct species the map lacks: [name, parent, fea, fla, lea, lla, year]
//            in the same form. fea/fla: the oldest fossils lie between these two
//            ages (millions of years ago); lea/lla: the youngest between these.
//            year: of its extinction (CE) when recorded, 0 when it died out since
//            1500 at an unknown date, otherwise null.
//   tips     what is known of species already on the map: [ott, flags, fea, fla,
//            lea, lla, year], flags as in FLAG below
//   clades   the oldest fossil of groups on the map: [ott, age]
//
// Which species count as extinct, and every date, is decided when the map is
// baked (scripts/lib/time.mjs), so those rules can change without refetching.

import { execFileSync } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { gzipSync } from 'node:zlib';
import { loadTree } from './lib/tree.mjs';
import { FLAG } from './lib/time.mjs';

const ROOT = new URL('../', import.meta.url).pathname;
const CACHE = join(ROOT, 'scripts/.cache/time');
const OUT_PATH = join(ROOT, 'scripts/time.json.gz');
mkdirSync(CACHE, { recursive: true });

const UA = process.env.TOL_USER_AGENT || 'AllLivingThings/1.0 (https://markwatabe.onrender.com/)';
const t0 = Date.now();
const log = (msg) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Downloads `url` to the cache once; later runs reuse the file. */
async function download(file, url, { headers = {}, tries = 5 } = {}) {
	const path = join(CACHE, file);
	if (existsSync(path)) return path;
	let lastErr;
	for (let attempt = 0; attempt < tries; attempt++) {
		try {
			log(`downloading ${file}`);
			const res = await fetch(url, { headers: { 'User-Agent': UA, ...headers }, signal: AbortSignal.timeout(900_000) });
			if (res.status === 429 || res.status >= 500) {
				lastErr = new Error(`HTTP ${res.status} for ${url}`);
				await sleep(5000 * (attempt + 1));
				continue;
			}
			if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status} for ${url}`), { fatal: true });
			writeFileSync(path, Buffer.from(await res.arrayBuffer()));
			return path;
		} catch (err) {
			if (err.fatal) throw err;
			lastErr = err;
			await sleep(3000 * (attempt + 1));
		}
	}
	throw lastErr;
}

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

// ───────────────────────── sources ─────────────────────────
const PBDB = 'https://paleobiodb.org/data1.2/taxa/list.json?all_taxa&taxon_status=accepted&show=app,class';
const pbdbExtinct = readJson(await download('pbdb-extinct.json', `${PBDB}&rank=species&extant=no`)).records;
const pbdbExtant = readJson(await download('pbdb-extant.json', `${PBDB}&rank=species&extant=yes`)).records;
const pbdbHigher = readJson(await download('pbdb-higher.json', `${PBDB}&rank=above_species`)).records;
log(`PBDB: ${pbdbExtinct.length} extinct species, ${pbdbExtant.length} living species, ${pbdbHigher.length} higher groups`);

await download('ott3.7.3.tgz', 'https://files.opentreeoflife.org/ott/ott3.7.3/ott3.7.3.tgz');
for (const f of ['taxonomy.tsv', 'synonyms.tsv']) {
	if (!existsSync(join(CACHE, 'ott3.7.3', f))) execFileSync('tar', ['-xzf', 'ott3.7.3.tgz', `ott3.7.3/${f}`], { cwd: CACHE });
}

// Wikidata: IUCN status, one query per status (the largest, Least Concern, is ~80,000 rows).
const IUCN = {
	Q211005: 'LC',
	Q719675: 'NT',
	Q278113: 'VU',
	Q96377276: 'EN',
	Q219127: 'CR',
	Q3245245: 'DD',
	Q239509: 'EW',
	Q237350: 'EX',
	Q3350324: 'LR',
	Q6693756: 'LR',
	Q158862: 'other',
};
async function sparql(file, query) {
	const url = 'https://query.wikidata.org/sparql?' + new URLSearchParams({ query });
	const path = await download(file, url, { headers: { Accept: 'application/sparql-results+json' } });
	return readJson(path).results.bindings;
}
const wdStatus = new Map(); // taxon name -> IUCN status
for (const [q, code] of Object.entries(IUCN)) {
	const rows = await sparql(`wd-status-${q}.json`, `SELECT ?name WHERE { ?item wdt:P141 wd:${q} ; wdt:P225 ?name . }`);
	for (const b of rows) {
		const name = b.name.value;
		// (a name listed under two statuses: anything but Extinct wins)
		if (!wdStatus.has(name) || wdStatus.get(name) === 'EX') wdStatus.set(name, code);
	}
}
// Extinction dates, and where Wikidata puts each extinct species (for those
// neither the map nor PBDB has).
const wdExtinctRows = await sparql(
	'wd-extinct.json',
	`SELECT ?name ?date ?status ?parentName ?gpName WHERE {
		{ ?item wdt:P141 wd:Q237350 . } UNION { ?item wdt:P8556 [] . }
		?item wdt:P225 ?name .
		OPTIONAL { ?item wdt:P8556 ?date . }
		OPTIONAL { ?item wdt:P141 ?status . }
		OPTIONAL { ?item wdt:P171 ?p . ?p wdt:P225 ?parentName . OPTIONAL { ?p wdt:P171 ?gp . ?gp wdt:P225 ?gpName . } }
	}`,
);
const wdExtinct = new Map(); // name -> { year, parents: Set }
for (const b of wdExtinctRows) {
	const name = b.name.value;
	if (!/^[A-Z][a-z-]+ [a-z-]+( [a-z-]+)?$/.test(name)) continue; // species and subspecies only
	const status = b.status ? IUCN[b.status.value.split('/').pop()] : null;
	if (status && status !== 'EX') continue; // a date of extinction in the wild, or a status since revised
	const rec = wdExtinct.get(name) ?? { year: null, parents: new Set() };
	const m = b.date && /^(-?\d+)-/.exec(b.date.value);
	if (m) {
		const y = Number(m[1]);
		// (several dates: the earliest, the last record, rather than when it was declared extinct)
		if (rec.year === null || y < rec.year) rec.year = y;
	}
	if (b.parentName) rec.parents.add(b.parentName.value);
	if (b.gpName) rec.parents.add(b.gpName.value);
	wdExtinct.set(name, rec);
}
log(`Wikidata: ${wdStatus.size} species with an IUCN status, ${wdExtinct.size} extinct (${[...wdExtinct.values()].filter((r) => r.year !== null).length} dated)`);

// ───────────────────────── the map's tree ─────────────────────────
const tree = loadTree();
const tipByOtt = new Map();
const tipsByName = new Map(); // binomial -> leaf ids
const nodesByName = new Map(); // name -> named internal node ids
for (let id = 0; id < tree.n; id++) {
	if (tree.mrca[id]) continue;
	const l = tree.label(id);
	if (!l.name) continue;
	if (tree.isLeaf(id)) {
		if (l.ott) tipByOtt.set(l.ott, id);
		const list = tipsByName.get(l.name);
		list ? list.push(id) : tipsByName.set(l.name, [id]);
	} else if (l.ott) {
		const list = nodesByName.get(l.name);
		list ? list.push(id) : nodesByName.set(l.name, [id]);
	}
}
const within = (id, group) => tree.start[group] <= tree.start[id] && tree.start[id] < tree.start[group] + tree.tips[group];
const ottOf = (id) => tree.label(id).ott;
log(`tree: ${tree.nLeaves} species, ${nodesByName.size} names of groups`);

// Open Tree Taxonomy: extinct flags of the map's species, and their synonyms.
async function* tsvRows(file) {
	const rl = createInterface({ input: createReadStream(join(CACHE, 'ott3.7.3', file)), crlfDelay: Infinity });
	let header = true;
	for await (const line of rl) {
		if (header) {
			header = false;
			continue;
		}
		yield line.split('\t|\t');
	}
}
const ottExtinct = new Set();
for await (const f of tsvRows('taxonomy.tsv')) {
	const uid = Number(f[0]);
	if (tipByOtt.has(uid) && (f[6] || '').includes('extinct')) ottExtinct.add(uid);
}
const synonymTip = new Map(); // a name the map does not use -> the leaf it names
for await (const f of tsvRows('synonyms.tsv')) {
	const uid = Number(f[1]);
	const leaf = tipByOtt.get(uid);
	if (leaf === undefined) continue;
	const name = f[0];
	if (!/^[A-Z][a-z-]+ [a-z-]+( [a-z-]+)?$/.test(name)) continue;
	synonymTip.set(name, synonymTip.has(name) && synonymTip.get(name) !== leaf ? -1 : leaf);
}
log(`OTT: ${ottExtinct.size} of the map's species flagged extinct; ${synonymTip.size} synonyms of them`);

// ───────────────────────── placing PBDB's groups on the tree ─────────────────────────
// A PBDB group is the tree's node of the same name when the tree has one, and
// that node lies inside the tree's nodes for the next few groups above it in
// PBDB that the tree also has (guarding against homonyms: a beetle genus that
// shares its name with a fern's). Otherwise it is a new group, placed under
// whatever its PBDB parent turned out to be.
const pbdbById = new Map(pbdbHigher.map((r) => [r.oid, r]));
const witnessMemo = new Map();
/** Up to three PBDB ancestors of `oid` (itself excluded) whose names the tree has. */
function witnesses(oid) {
	if (witnessMemo.has(oid)) return witnessMemo.get(oid);
	const rec = pbdbById.get(oid);
	const parent = rec?.par && pbdbById.get(rec.par);
	let out = [];
	if (parent) {
		const above = witnesses(parent.oid);
		out = nodesByName.has(parent.nam) ? [parent.nam, ...above.slice(0, 2)] : above;
	}
	witnessMemo.set(oid, out);
	return out;
}
/** Of the nodes named `name`, the one consistent with `wit` (null if none or several equally). */
function consistentNode(candidates, wit) {
	const ok = candidates.filter((id) => wit.every((w) => nodesByName.get(w).some((g) => within(id, g))));
	if (!ok.length) return null;
	if (!wit.length && ok.length > 1) return null;
	return ok.reduce((a, b) => (tree.tips[b] > tree.tips[a] ? b : a));
}
const matchMemo = new Map();
/** The tree's own node for a PBDB group, or null. */
function matchNode(oid) {
	if (matchMemo.has(oid)) return matchMemo.get(oid);
	const rec = pbdbById.get(oid);
	const candidates = rec && nodesByName.get(rec.nam);
	const node = candidates ? consistentNode(candidates, witnesses(oid)) : null;
	matchMemo.set(oid, node);
	return node;
}
const placeMemo = new Map();
const groups = []; // [name, parent]
const groupIndex = new Map(); // parent ref + name -> index
/**
 * Where a PBDB group goes: { ref } where ref < 0 is -(ott) of the tree's node
 * and ref >= 0 an index into `groups`. Null when nothing above it is on the tree.
 */
function placeGroup(oid) {
	if (placeMemo.has(oid)) return placeMemo.get(oid);
	placeMemo.set(oid, null); // (guards against a cycle in the data)
	const rec = pbdbById.get(oid);
	let out = null;
	if (rec) {
		const node = matchNode(oid);
		if (node !== null) out = { ref: -ottOf(node), node };
		else if (rec.par && rec.par !== oid) {
			const up = placeGroup(rec.par);
			if (up) {
				const key = `${up.ref}/${rec.nam}`;
				let k = groupIndex.get(key);
				if (k === undefined) {
					k = groups.length;
					groups.push([rec.nam, up.ref]);
					groupIndex.set(key, k);
				}
				out = { ref: k, node: up.node };
			}
		}
	}
	placeMemo.set(oid, out);
	return out;
}

/** The map's leaf for a species name: its own, or one it is a synonym of; checked against PBDB's lineage. */
function tipFor(name, wit) {
	let ids = tipsByName.get(name);
	if (!ids) {
		const s = synonymTip.get(name);
		ids = s !== undefined && s >= 0 ? [s] : null;
	}
	if (!ids) return null;
	const ok = ids.filter((id) => wit.every((w) => nodesByName.get(w).some((g) => within(id, g))));
	return ok.length === 1 ? ok[0] : null;
}

// ───────────────────────── species ─────────────────────────
const tipInfo = new Map(); // leaf -> { flags, fea, fla, lea, lla, year }
const info = (leaf) => {
	let r = tipInfo.get(leaf);
	if (!r) tipInfo.set(leaf, (r = { flags: 0, fea: null, fla: null, lea: null, lla: null, year: null }));
	return r;
};
for (const ott of ottExtinct) info(tipByOtt.get(ott)).flags |= FLAG.ottExtinct;

const ages = (r) => [r.fea ?? null, r.fla ?? null, r.lea ?? null, r.lla ?? null];
const speciesWitnesses = (r) => {
	const parent = r.par && pbdbById.get(r.par);
	if (!parent) return [];
	return nodesByName.has(parent.nam) ? [parent.nam, ...witnesses(parent.oid).slice(0, 2)] : witnesses(parent.oid);
};

let living = 0;
for (const r of pbdbExtant) {
	const leaf = tipFor(r.nam, speciesWitnesses(r));
	if (leaf === null) continue;
	const t = info(leaf);
	t.flags |= FLAG.pbdbExtant;
	if (r.fea != null) [t.fea, t.fla] = [r.fea, r.fla];
	living++;
}

const fossils = []; // [name, parent, fea, fla, lea, lla, year]
const fossilByName = new Map();
let onMap = 0;
let unplaced = 0;
for (const r of pbdbExtinct) {
	const leaf = tipFor(r.nam, speciesWitnesses(r));
	if (leaf !== null) {
		const t = info(leaf);
		t.flags |= FLAG.pbdbExtinct;
		[t.fea, t.fla, t.lea, t.lla] = ages(r);
		onMap++;
		continue;
	}
	if (r.fea == null) continue; // (no fossil with an age: nothing to show it at)
	const at = r.par && placeGroup(r.par);
	if (!at) {
		unplaced++;
		continue;
	}
	if (fossilByName.has(r.nam)) continue;
	fossilByName.set(r.nam, fossils.length);
	fossils.push([r.nam, at.ref, ...ages(r), null]);
}
log(`PBDB species: ${living} living species on the map have fossils; ${onMap} extinct species are on the map already, ${fossils.length} to add (${unplaced} with no place on the tree), in ${groups.length} new groups`);

// Wikidata: extinct, with the date when recorded; alive, when it has any other status.
let wdOnMap = 0;
let wdAdded = 0;
const genusNode = (genus, parents) => {
	const candidates = nodesByName.get(genus);
	if (!candidates) return null;
	const wit = [...parents].filter((p) => p !== genus && nodesByName.has(p));
	return consistentNode(candidates, wit);
};
for (const [name, rec] of wdExtinct) {
	const year = rec.year ?? 0;
	const leaf = tipsByName.get(name)?.length === 1 ? tipsByName.get(name)[0] : synonymTip.get(name) >= 0 ? synonymTip.get(name) : null;
	if (leaf !== null && leaf !== undefined) {
		const t = info(leaf);
		t.flags |= FLAG.wikidataExtinct;
		t.year = year;
		wdOnMap++;
		continue;
	}
	const k = fossilByName.get(name);
	if (k !== undefined) {
		fossils[k][6] = year;
		continue;
	}
	const node = genusNode(name.split(' ')[0], rec.parents) ?? [...rec.parents].map((p) => genusNode(p, rec.parents)).find((x) => x != null) ?? null;
	if (node === null) continue;
	fossilByName.set(name, fossils.length);
	fossils.push([name, -ottOf(node), null, null, null, null, year]);
	wdAdded++;
}
for (const [leaf, t] of tipInfo) {
	const status = wdStatus.get(tree.label(leaf).name);
	if (status === 'EW') t.flags |= FLAG.wikidataWild;
	else if (status && status !== 'EX') t.flags |= FLAG.wikidataAlive;
}
log(`Wikidata: ${wdOnMap} extinct species on the map, ${wdAdded} added beside their relatives`);

// ───────────────────────── groups' oldest fossils ─────────────────────────
const cladeAge = new Map();
for (const r of pbdbHigher) {
	if (r.fea == null) continue;
	const node = matchNode(r.oid); // (only groups the map has)
	if (node === null) continue;
	const ott = ottOf(node);
	cladeAge.set(ott, Math.max(cladeAge.get(ott) ?? 0, r.fea));
}
log(`${cladeAge.size} groups on the map dated by their oldest fossil`);

// ───────────────────────── write ─────────────────────────
const tips = [...tipInfo].map(([leaf, t]) => [ottOf(leaf), t.flags, t.fea, t.fla, t.lea, t.lla, t.year]);
const out = {
	version: 1,
	generated: new Date().toISOString().slice(0, 10),
	sources: {
		pbdb: 'The Paleobiology Database, paleobiodb.org (data1.2 taxa API)',
		ott: 'Open Tree Taxonomy 3.7.3',
		wikidata: 'Wikidata: IUCN conservation status (P141), extinction date (P8556), parent taxon (P171)',
	},
	groups,
	fossils,
	tips,
	clades: [...cladeAge],
};
writeFileSync(OUT_PATH, gzipSync(Buffer.from(JSON.stringify(out)), { level: 9 }));
log(`wrote ${OUT_PATH}: ${groups.length} groups, ${fossils.length} fossils, ${tips.length} species on the map, ${cladeAge.size} dated groups`);
