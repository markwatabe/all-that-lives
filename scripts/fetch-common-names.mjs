// Step 3f of the pipeline: the everyday names of species and groups.
//
//   node --max-old-space-size=8192 scripts/fetch-common-names.mjs
//
// The tree knows a species by its scientific name alone. This gathers the names
// people use instead (jabuticaba, narwhal, common dandelion), so that the search
// can find a species by them. From open sources, cached in scripts/.cache/names/:
//
//   iNaturalist's taxonomy export (inaturalist.org/taxa): ~310,000 English names
//   of ~210,000 species and groups, kept by its community of naturalists, each
//   taxon's usual name first.
//
//   Wikidata: for each of those taxa, found by its iNaturalist id (P3151), the
//   English label and aliases of its item, which add the other names and
//   spellings it goes by (iNaturalist has "Jaboticaba", Wikidata "Jabuticaba"
//   too), and the number of Wikipedias and sister sites with a page on it,
//   which says how well known it is. Where Wikidata keeps a familiar creature
//   apart from its taxon ("dog", and Canis familiaris), the two are put together.
//
// The Open Tree Taxonomy's synonyms (fetched by fetch-time.mjs, or here if that
// has not run) tie iNaturalist's names to the tree's: its "Canis familiaris" is
// the tree's "Canis lupus familiaris".
//
// Writes scripts/common-names.json.gz (see "Everyday names" in scripts/README.md):
//
//   taxa   [key, known, name, name, ...], one for each species or group with a
//          name. key: the Open Tree id of its node on the tree, or, for a
//          species the tree splits into subspecies or strains without a node of
//          its own (Escherichia coli), its two-word name. known: the number of
//          sitelinks of its Wikidata item (0 where it has none). Then its names,
//          the usual one first. A leading "=" marks one that is a scientific
//          name it used to go by, not an everyday name.
//
// How the names are filed for the search is decided when the map is baked
// (scripts/build-atlas.mjs), so that can change without fetching again.

import { execFileSync } from 'node:child_process';
import { appendFileSync, createReadStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { gzipSync } from 'node:zlib';
import { loadTree } from './lib/tree.mjs';
import { splitSpecies } from './lib/common-names.mjs';
import { SYNONYMS, VISUAL_WORDS } from './lib/visual-words.mjs';
import { foldName } from '../src/atlas/shared/names.js';

const ROOT = new URL('../', import.meta.url).pathname;
const CACHE = join(ROOT, 'scripts/.cache/names');
const OTT_CACHE = join(ROOT, 'scripts/.cache/time'); // (shared with fetch-time.mjs)
const OUT_PATH = join(ROOT, 'scripts/common-names.json.gz');
mkdirSync(CACHE, { recursive: true });
mkdirSync(OTT_CACHE, { recursive: true });

const UA = process.env.TOL_USER_AGENT || 'AllLivingThings/1.0 (https://markwatabe.onrender.com/)';
/** At most this many names of a taxon from iNaturalist, and this many more from Wikidata. */
const MAX_INAT_NAMES = 8;
const MAX_WIKIDATA_NAMES = 6;

const t0 = Date.now();
const log = (msg) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Fetches `url`, waiting and trying again when the server is busy. */
async function fetchRetry(url, { headers = {}, tries = 6, timeout = 900_000 } = {}) {
	let lastErr;
	for (let attempt = 0; attempt < tries; attempt++) {
		try {
			const res = await fetch(url, { headers: { 'User-Agent': UA, ...headers }, signal: AbortSignal.timeout(timeout) });
			if (res.status === 429 || res.status >= 500) {
				const retryAfter = Number(res.headers.get('retry-after'));
				lastErr = new Error(`HTTP ${res.status} for ${url.slice(0, 120)}`);
				await sleep((retryAfter > 0 ? retryAfter + 2 : 6 * (attempt + 1)) * 1000);
				continue;
			}
			if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status} for ${url.slice(0, 120)}`), { fatal: true });
			return res;
		} catch (err) {
			if (err.fatal) throw err;
			lastErr = err;
			await sleep(3000 * (attempt + 1));
		}
	}
	throw lastErr;
}

/** Downloads `url` into `dir` once; later runs reuse the file. */
async function download(dir, file, url) {
	const path = join(dir, file);
	if (existsSync(path)) return path;
	log(`downloading ${file}`);
	const res = await fetchRetry(url);
	writeFileSync(path, Buffer.from(await res.arrayBuffer()));
	return path;
}

// ───────────────────────── reading CSV ─────────────────────────
/** One CSV record's fields (quotes doubled inside a quoted field). */
function splitCsv(line) {
	if (!line.includes('"')) return line.split(',');
	const out = [];
	let field = '';
	let quoted = false;
	for (let i = 0; i < line.length; i++) {
		const c = line[i];
		if (quoted) {
			if (c !== '"') field += c;
			else if (line[i + 1] === '"') {
				field += '"';
				i++;
			} else quoted = false;
		} else if (c === '"') quoted = true;
		else if (c === ',') {
			out.push(field);
			field = '';
		} else field += c;
	}
	out.push(field);
	return out;
}

/** The records of a CSV file as objects keyed by its header, read line by line (a quoted field may run over several). */
async function* csvRecords(path) {
	const rl = createInterface({ input: createReadStream(path, 'utf8'), crlfDelay: Infinity });
	let header = null;
	let held = null;
	for await (const raw of rl) {
		let line = held === null ? raw : `${held}\n${raw}`;
		// (an odd number of quotes: the record goes on)
		let quotes = 0;
		for (let i = line.indexOf('"'); i >= 0; i = line.indexOf('"', i + 1)) quotes++;
		if (quotes & 1) {
			held = line;
			continue;
		}
		held = null;
		if (!header) {
			header = splitCsv(line.charCodeAt(0) === 0xfeff ? line.slice(1) : line); // (less a byte-order mark)
			continue;
		}
		if (!line) continue;
		const f = splitCsv(line);
		const rec = {};
		for (let i = 0; i < header.length; i++) rec[header[i]] = f[i] ?? '';
		yield rec;
	}
}

// ───────────────────────── cleaning names ─────────────────────────
/** A name as written by a source, tidied; null if it is not a usable name. */
function cleanName(raw) {
	let s = String(raw ?? '');
	// (text saved in one encoding and read in another: "BÃ¶hm's Bee-eater")
	if (/[\xc2\xc3][\x80-\xbf]/.test(s)) {
		const fixed = Buffer.from(s, 'latin1').toString('utf8');
		if (!fixed.includes(String.fromCharCode(0xfffd))) s = fixed; // (unless that makes nonsense of it)
	}
	s = s
		.replace(/[\x91\x92]/g, "'") // (a curly apostrophe, in the same muddle)
		.replace(/[\p{Cc}\p{Cf}]/gu, ' ') // (control characters, zero-width spaces, a stray byte-order mark)
		.replace(/\p{Pd}/gu, '-') // (every kind of dash)
		.replace(/\s+/g, ' ')
		.trim();
	if (s.length < 2 || s.length > 60) return null;
	if (!/\p{L}/u.test(s) || /[[\]{}<>|=~*_#@\\^:]/.test(s)) return null;
	// (a letter of another script: a name in another language, filed as English)
	if (/[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}\P{L}]/u.test(s)) return null;
	if (!/\p{Ll}/u.test(s)) {
		// All capitals. Short, or with a digit, it is a code and not a name ("JABU",
		// the bird-banding code of the jackal buzzard; "A10"); longer, a name shouted.
		if (s.length <= 6 || /\d/.test(s)) return null;
		s = s.toLowerCase();
	}
	// (a code in small letters is one still: "a10", "q140")
	if (/^[a-z]{0,3}-?\d+[a-z]?$/i.test(s)) return null;
	// (a pharmacopoeia's name for a plant as an ingredient: "SAMBUCUS WILLIAMSII WHOLE")
	if (/ whole$/.test(s)) return null;
	// (a rank and a scientific name is not an everyday name: "Subgenus Heterotropa", "Salvia sect. Erythrostachys")
	if (/^(subgenus|subg\.?|section|sect\.?|subsection|series|genus|family|subfamily|tribe|order|class|complex) [A-Z][a-z-]+$/i.test(s) && /^\S+ [A-Z]/.test(s)) return null;
	if (/\b(sect|subg|subsect|ser|var|subsp|ssp)\.( |$)/i.test(s)) return null;
	return s[0].toUpperCase() + s.slice(1);
}

/** Stricter, for Wikidata's aliases, which also hold codes, emoji and names in other scripts. */
function cleanAlias(raw) {
	const s = cleanName(raw);
	if (!s || s.length < 3) return null;
	if (!/^[\p{Script=Latin}\p{M}' .&’-]+$/u.test(s)) return null;
	if (/^(the|a|an) /i.test(s)) return null;
	// (a scientific name cut short, "C. hircus"; a note on one, "Erroneous concept of Bos taurus")
	if (/^[A-Z]\. ?[a-z]/.test(s) || /\b(concept|sensu|auct|misapplied)\b/i.test(s)) return null;
	return s;
}

// ───────────────────────── sources ─────────────────────────
const inatZip = await download(CACHE, 'inaturalist-taxonomy.dwca.zip', 'https://www.inaturalist.org/taxa/inaturalist-taxonomy.dwca.zip');
const INAT_FILES = ['taxa.csv', 'VernacularNames-english.csv'];
const inatDir = join(CACHE, 'inaturalist');
if (INAT_FILES.some((f) => !existsSync(join(inatDir, f)))) {
	mkdirSync(inatDir, { recursive: true });
	execFileSync('unzip', ['-o', '-q', inatZip, ...INAT_FILES, '-d', inatDir]);
}
await download(OTT_CACHE, 'ott3.7.3.tgz', 'https://files.opentreeoflife.org/ott/ott3.7.3/ott3.7.3.tgz');
for (const f of ['taxonomy.tsv', 'synonyms.tsv']) {
	if (!existsSync(join(OTT_CACHE, 'ott3.7.3', f))) execFileSync('tar', ['-xzf', 'ott3.7.3.tgz', `ott3.7.3/${f}`], { cwd: OTT_CACHE });
}
const OTT_SYNONYMS = join(OTT_CACHE, 'ott3.7.3/synonyms.tsv');
const OTT_TAXONOMY = join(OTT_CACHE, 'ott3.7.3/taxonomy.tsv');

// ───────────────────────── the tree, by name ─────────────────────────
const tree = loadTree();
const nameOf = new Array(tree.n).fill(null);
const ottOf = new Int32Array(tree.n);
/** name -> the node of that name, or the several that share it */
const byName = new Map();
const byOtt = new Map();
const file = (map, key, id) => {
	const had = map.get(key);
	if (had === undefined) map.set(key, id);
	else if (typeof had === 'number') {
		if (had !== id) map.set(key, [had, id]);
	} else if (!had.includes(id)) had.push(id);
};
const listOf = (v) => (v === undefined ? [] : typeof v === 'number' ? [v] : v);
for (let id = 0; id < tree.n; id++) {
	if (tree.mrca[id]) continue;
	const l = tree.label(id);
	if (!l.name || !l.ott) continue; // (a node without an id cannot be told apart from its namesakes later)
	nameOf[id] = l.name;
	ottOf[id] = l.ott;
	byOtt.set(l.ott, id);
	file(byName, l.name, id);
}
/** other names the Open Tree Taxonomy knows a node by */
const bySynonym = new Map();
{
	const rl = createInterface({ input: createReadStream(OTT_SYNONYMS), crlfDelay: Infinity });
	let first = true;
	for await (const line of rl) {
		if (first) {
			first = false;
			continue;
		}
		const cut = line.indexOf('\t|\t');
		const name = line.slice(0, cut);
		const id = byOtt.get(Number(line.slice(cut + 3, line.indexOf('\t|\t', cut + 3))));
		if (id !== undefined && !byName.has(name)) file(bySynonym, name, id);
	}
}
log(`tree: ${byName.size} names of ${byOtt.size} species and groups, ${bySynonym.size} synonyms`);

/** The named groups around a node. */
function groupsAround(id) {
	const out = new Set();
	for (let p = tree.parent[id]; p > 0; p = tree.parent[p]) if (nameOf[p]) out.add(nameOf[p]);
	return out;
}
const holds = (a, b) => tree.start[a] <= tree.start[b] && tree.start[b] + tree.tips[b] <= tree.start[a] + tree.tips[a];

// iNaturalist's kingdoms, as the tree names them.
const KINGDOMS = { Animalia: ['Metazoa'], Plantae: ['Chloroplastida', 'Archaeplastida'], Fungi: ['Fungi'], Bacteria: ['Bacteria'], Archaea: ['Archaea'] };
/** Ranks below a species or inside a genus: of two nodes with one name, one inside the other, these mean the inner. */
const INNER_RANKS = new Set(['subspecies', 'variety', 'form', 'subgenus', 'section', 'subsection', 'infrahybrid']);

/**
 * The node of the tree that an iNaturalist taxon is, among those bearing its
 * name. The same name is used across kingdoms more often than one would think
 * (Bidens is a daisy and a genus of hawks), so a node only counts if some
 * group iNaturalist places the taxon in (its genus, family, order, class,
 * phylum or kingdom) is around it on the tree as well.
 */
function nodeFor(sci, rank, hints, candidates) {
	let best = [];
	let most = 0;
	for (const id of candidates) {
		const around = groupsAround(id);
		let n = 0;
		for (const h of hints) if (around.has(h)) n++;
		if (n > most) {
			most = n;
			best = [id];
		} else if (n === most && n > 0) best.push(id);
	}
	if (best.length <= 1) return best[0];
	// Several fit equally. A name the tree knows as a synonym of both a species
	// and one of its subspecies means whichever carries its last word:
	// "Canis familiaris" is "Canis lupus familiaris", not "Canis lupus".
	const last = sci.slice(sci.lastIndexOf(' ') + 1);
	const sameWord = best.filter((id) => nameOf[id].endsWith(` ${last}`));
	if (sameWord.length === 1) return sameWord[0];
	if (sameWord.length > 1) best = sameWord;
	// One inside another (a genus and its subgenus of the same name): by rank.
	best.sort((a, b) => tree.tips[b] - tree.tips[a] || a - b);
	if (best.every((id, k) => k === 0 || holds(best[k - 1], id))) return INNER_RANKS.has(rank) ? best.at(-1) : best[0];
	return undefined;
}

// ───────────────────────── iNaturalist ─────────────────────────
/** taxon id -> its English names as written, in iNaturalist's order */
const inatNames = new Map();
let inatRows = 0;
for await (const r of csvRecords(join(inatDir, 'VernacularNames-english.csv'))) {
	if (!r.id || !r.vernacularName) continue;
	inatRows++;
	let list = inatNames.get(r.id);
	if (!list) inatNames.set(r.id, (list = []));
	// (now and then two names share a line: "pond cypress; bald cypress")
	for (const part of r.vernacularName.split(';')) list.push(part);
}
log(`iNaturalist: ${inatRows} English names of ${inatNames.size} taxa`);

/** key (Open Tree id, or a species' two-word name) -> { inat: taxon ids, raw: names as written } */
const taxa = new Map();
/** Ranks that are one kind of creature, not a group of kinds. */
const SPECIES_RANKS = new Set(['species', 'subspecies', 'variety', 'form', 'hybrid', 'infrahybrid']);
const note = (key, inatId, sci, rank) => {
	let t = taxa.get(key);
	if (!t) taxa.set(key, (t = { inat: [], raw: [], sci, species: false }));
	if (SPECIES_RANKS.has(rank)) t.species = true;
	t.inat.push(inatId);
	t.raw.push(...inatNames.get(inatId));
};
const stats = { named: 0, byName: 0, bySynonym: 0, elsewhere: 0, unclear: 0, absent: 0, split: 0 };
/** what was left out, and why (written to the cache, for a look at what the search will not find) */
const leftOut = [];
const leave = (why, sci, rank, id) => {
	stats[why]++;
	leftOut.push(`${why}\t${rank}\t${sci}\t${cleanName(inatNames.get(id)[0]) ?? ''}\t${id}`);
};
/** species the tree has no node for, which it may hold as subspecies or strains: two-word name -> [{ id, hints }] */
const wanted = new Map();
for await (const r of csvRecords(join(inatDir, 'taxa.csv'))) {
	if (!inatNames.has(r.id)) continue;
	stats.named++;
	const sci = r.scientificName;
	const rank = r.taxonRank;
	const hints = [r.genus, r.family, r.order, r.class, r.phylum, ...(KINGDOMS[r.kingdom] ?? [])].filter((h) => h && h !== sci);
	let via = 'byName';
	// (a hybrid is "Fragaria × ananassa" to iNaturalist, "Fragaria x ananassa" or "X" to the tree)
	const spellings = sci.includes('×') ? [sci, sci.replace('× ', 'x '), sci.replace('× ', 'X ')] : [sci];
	let candidates = spellings.flatMap((s) => listOf(byName.get(s)));
	if (!candidates.length) {
		via = 'bySynonym';
		candidates = spellings.flatMap((s) => listOf(bySynonym.get(s)));
	}
	if (!candidates.length) {
		if (rank === 'species' && /^[A-Z][a-z-]+ [a-z-]+$/.test(sci)) {
			let list = wanted.get(sci);
			if (!list) wanted.set(sci, (list = []));
			list.push({ id: r.id, hints });
		} else leave('absent', sci, rank, r.id);
		continue;
	}
	const node = nodeFor(sci, rank, hints, candidates);
	if (node === undefined) {
		// (none of them in the right part of the tree, or no telling which)
		leave(candidates.some((id) => hints.some((h) => groupsAround(id).has(h))) ? 'unclear' : 'elsewhere', sci, rank, r.id);
		continue;
	}
	stats[via]++;
	note(ottOf[node], r.id, nameOf[node], rank);
}
// A species with no node of its own, whose subspecies or strains are on the
// tree: it is wherever the most of them lie together.
{
	const runs = splitSpecies(tree.nLeaves, (rank) => nameOf[tree.leafAt[rank]], wanted);
	for (const [two, asked] of wanted) {
		const run = runs.get(two);
		for (const { id, hints } of asked) {
			if (!run) {
				leave('absent', two, 'species', id);
				continue;
			}
			const around = groupsAround(tree.leafAt[run[0]]);
			if (!hints.some((h) => around.has(h))) {
				leave('elsewhere', two, 'species', id);
				continue;
			}
			stats.split++;
			note(two, id, two, 'species');
		}
	}
}
log(
	`on the tree: ${taxa.size} of iNaturalist's ${stats.named} named taxa (${stats.byName} by name, ${stats.bySynonym} by a synonym, ${stats.split} as species the tree splits); ` +
		`not on it: ${stats.absent}; a namesake in another part of the tree: ${stats.elsewhere}; unclear which of several: ${stats.unclear} (listed in .cache/names/left-out.tsv)`,
);
writeFileSync(join(CACHE, 'left-out.tsv'), `why\trank\tscientific name\tusual name\tiNaturalist taxon\n${leftOut.join('\n')}\n`);

// ───────────────────────── Wikidata ─────────────────────────
// Which item goes with each iNaturalist taxon: one query, ~870,000 rows.
const SPARQL = 'https://query.wikidata.org/sparql?';
async function sparqlTsv(query) {
	const res = await fetchRetry(SPARQL + new URLSearchParams({ query }), { headers: { Accept: 'text/tab-separated-values' }, timeout: 120_000 });
	return res.text();
}
const itemsPath = join(CACHE, 'wikidata-inat.tsv');
if (!existsSync(itemsPath)) {
	log('asking Wikidata which item goes with each iNaturalist taxon');
	const text = await sparqlTsv('SELECT ?item ?inat WHERE { ?item wdt:P3151 ?inat }');
	const count = Number(/"?(\d+)"?/.exec((await sparqlTsv('SELECT (COUNT(*) AS ?c) WHERE { ?item wdt:P3151 ?inat }')).split('\n')[1] ?? '')?.[1]);
	const rows = text.split('\n').length - 2;
	// (the query service cuts an answer short when it runs out of time, without saying so)
	if (!text.endsWith('\n') || /\bjava\.|Exception/.test(text.slice(-4000)) || !(Math.abs(rows - count) <= count * 0.005)) {
		throw new Error(`Wikidata's answer was cut short (${rows} rows of ${count}): try again later`);
	}
	writeFileSync(itemsPath, text);
}
/** iNaturalist taxon id -> Wikidata items */
const itemsOf = new Map();
for (const line of readFileSync(itemsPath, 'utf8').split('\n')) {
	const m = /entity\/(Q\d+)>\t"(\d+)"/.exec(line);
	if (!m) continue;
	const list = itemsOf.get(m[2]);
	if (list) list.push(m[1]);
	else itemsOf.set(m[2], [m[1]]);
}

// Wikidata keeps some of the most familiar creatures apart from their taxon:
// "dog" is one item, with pages on 333 sites, and Canis familiaris another,
// with 7. The two are tied by "taxon known by this common name"
// (P13176), and the everyday item's names and fame belong to the taxon too.
const knownAsPath = join(CACHE, 'wikidata-known-as.tsv');
if (!existsSync(knownAsPath)) {
	const text = await sparqlTsv('SELECT ?common ?taxon WHERE { ?common wdt:P13176 ?taxon }');
	if (!text.endsWith('\n') || /\bjava\.|Exception/.test(text.slice(-4000))) throw new Error("Wikidata's answer was cut short: try again later");
	writeFileSync(knownAsPath, text);
}
/** taxon item -> the items of the everyday things it is known as */
const knownAs = new Map();
{
	const taxaOf = new Map();
	for (const line of readFileSync(knownAsPath, 'utf8').split('\n')) {
		const m = /entity\/(Q\d+)>\t<[^>]*entity\/(Q\d+)>/.exec(line);
		if (!m) continue;
		const list = taxaOf.get(m[1]);
		if (list) list.push(m[2]);
		else taxaOf.set(m[1], [m[2]]);
	}
	for (const [common, list] of taxaOf) {
		if (list.length > 6) continue; // (said of so many, it is the name of none of them)
		for (const taxon of list) {
			const had = knownAs.get(taxon);
			if (had) had.push(common);
			else knownAs.set(taxon, [common]);
		}
	}
}
/** The Wikidata items that speak for a taxon: those with its iNaturalist id, and the everyday things those are known as. */
const itemsFor = (t) => {
	const own = t.inat.flatMap((id) => itemsOf.get(id) ?? []);
	return [...new Set([...own, ...own.flatMap((q) => knownAs.get(q) ?? [])])];
};

// What each item is called, and how many sites have a page on it: fifty items
// a request, kept as they arrive so that a run cut short picks up where it stopped.
const entitiesPath = join(CACHE, 'wikidata-entities.jsonl');
/** item -> { l: English label, a: English aliases, s: number of sitelinks } */
const entities = new Map();
if (existsSync(entitiesPath)) {
	for (const line of readFileSync(entitiesPath, 'utf8').split('\n')) {
		if (!line) continue;
		try {
			const e = JSON.parse(line);
			entities.set(e.q, e);
		} catch {
			// (a line cut off when a run was stopped: asked for again below)
		}
	}
}
/** Asks Wikidata about up to fifty items: item -> { l, a, s }. One it cannot answer for is left out. */
async function askWikidata(ids) {
	const params = new URLSearchParams({ action: 'wbgetentities', ids: ids.join('|'), props: 'labels|aliases|sitelinks', languages: 'en', format: 'json' });
	let data;
	for (let attempt = 0; ; attempt++) {
		data = await (await fetchRetry(`https://www.wikidata.org/w/api.php?${params}`, { timeout: 120_000 })).json();
		if (!data.error) break;
		// (the servers are behind: wait as asked. Anything else is about the ids themselves.)
		if (data.error.code !== 'maxlag' && data.error.code !== 'ratelimited') break;
		if (attempt >= 5) throw new Error(`Wikidata: ${data.error.code}: ${data.error.info}`);
		await sleep(5000 * (attempt + 1));
	}
	const got = new Map();
	if (data.error) {
		// One id the API will not take spoils the whole request: ask for each half on its own.
		if (ids.length === 1) return got;
		const half = ids.length >> 1;
		for (const part of [ids.slice(0, half), ids.slice(half)]) for (const [q, rec] of await askWikidata(part)) got.set(q, rec);
		return got;
	}
	for (const e of Object.values(data.entities ?? {})) {
		if (!e.id) continue;
		const rec = {
			l: e.labels?.en?.value ?? null,
			a: (e.aliases?.en ?? []).map((x) => x.value),
			s: Object.keys(e.sitelinks ?? {}).length,
		};
		got.set(e.id, rec);
		// (an item merged into another answers under its new id)
		if (e.redirects?.from) got.set(e.redirects.from, rec);
	}
	return got;
}
{
	const todo = [...new Set([...taxa.values()].flatMap(itemsFor))].filter((q) => !entities.has(q));
	if (todo.length) log(`asking Wikidata about ${todo.length} items (${Math.ceil(todo.length / 50)} requests)`);
	for (let i = 0; i < todo.length; i += 50) {
		const batch = todo.slice(i, i + 50);
		const got = await askWikidata(batch);
		let lines = '';
		for (const q of batch) {
			const rec = { q, ...(got.get(q) ?? { l: null, a: [], s: 0 }) };
			entities.set(q, rec);
			lines += JSON.stringify(rec) + '\n';
		}
		appendFileSync(entitiesPath, lines);
		const done = Math.min(i + 50, todo.length);
		if (done % 5000 < 50 || done === todo.length) log(`  Wikidata ${done}/${todo.length}`);
		await sleep(120);
	}
}

// ───────────────────────── each taxon's names ─────────────────────────
// A Wikidata alias is often a scientific name the taxon used to go by
// ("Myrciaria cauliflora" for the jabuticaba, Plinia cauliflora): worth finding
// it by, but not an everyday name. Those are the aliases that the tree or the
// Open Tree Taxonomy knows as a name.
const scientific = new Set();
{
	const maybe = new Set();
	for (const t of taxa.values()) {
		for (const q of itemsFor(t)) {
			const e = entities.get(q);
			for (const a of [e?.l, ...(e?.a ?? [])]) if (a) maybe.add(a.trim());
		}
	}
	const upper = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);
	for (const a of maybe) if (byName.has(upper(a)) || bySynonym.has(upper(a))) scientific.add(upper(a));
	for (const path of [OTT_SYNONYMS, OTT_TAXONOMY]) {
		const nameAt = path === OTT_SYNONYMS ? 0 : 2;
		const rl = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
		for await (const line of rl) {
			const name = line.split('\t|\t', nameAt + 1)[nameAt];
			if (name && (maybe.has(name) || maybe.has(name[0].toLowerCase() + name.slice(1)))) scientific.add(name);
		}
	}
}

// The words the search takes for something to be seen in a photograph ("shell",
// "fly", "whale": lib/visual-words.mjs). An alias that is just one of them is
// more often loose talk than a name (Wikidata has "Shell" for a Galápagos
// finch), and would come first when the word is searched for.
const SIGHT_WORDS = new Set([...VISUAL_WORDS, ...Object.keys(SYNONYMS)].map((w) => w.toLowerCase()));

const out = [];
const counts = { names: 0, fromWikidata: 0, synonyms: 0, withItem: 0 };
for (const [key, t] of taxa) {
	const names = [];
	const seen = new Set([foldName(t.sci)]);
	const add = (name, mark = '') => {
		const k = foldName(name);
		if (seen.has(k)) return false;
		seen.add(k);
		names.push(mark + name);
		return true;
	};
	for (const raw of t.raw) {
		if (names.length >= MAX_INAT_NAMES) break;
		const name = cleanName(raw);
		if (name) add(name);
	}
	let known = 0;
	let extra = 0;
	const own = new Set(t.inat.flatMap((id) => itemsOf.get(id) ?? []));
	const items = itemsFor(t).map((q) => entities.get(q)).filter(Boolean);
	if (items.length) counts.withItem++;
	// (the best known item first: its label is the likeliest everyday name)
	items.sort((a, b) => b.s - a.s);
	for (const e of items) {
		known = Math.max(known, e.s);
		// An everyday thing that several groups are known as ("whale", of the
		// baleen whales, the beaked whales, the narwhals) lends them its fame but
		// not its name: that belongs to one kind of creature ("dog").
		if (!own.has(e.q) && !t.species) continue;
		for (const [k, raw] of [e.l, ...e.a].entries()) {
			if (extra >= MAX_WIKIDATA_NAMES) break;
			const name = cleanAlias(raw);
			if (!name) continue;
			if (k > 0 && SIGHT_WORDS.has(foldName(name))) continue; // (an alias; the item's own label is trusted)
			const latin = scientific.has(name);
			if (add(name, latin ? '=' : '')) {
				extra++;
				counts.fromWikidata++;
				if (latin) counts.synonyms++;
			}
		}
	}
	if (!names.length) continue;
	counts.names += names.length;
	out.push([key, known, ...names]);
}
// (in a fixed order, so that the file changes only where the names do)
out.sort((a, b) => (typeof a[0] === typeof b[0] ? (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0) : typeof a[0] === 'number' ? -1 : 1));

const json = JSON.stringify({
	sources: ['iNaturalist taxonomy (inaturalist.org/taxa)', 'Wikidata (labels, aliases and sitelinks of the items with an iNaturalist taxon id)'],
	taxa: out,
});
writeFileSync(OUT_PATH, gzipSync(Buffer.from(json), { level: 9 }));
log(
	`wrote ${OUT_PATH.replace(ROOT, '')}: ${counts.names} names of ${out.length} species and groups ` +
		`(${counts.fromWikidata} of them from Wikidata, ${counts.synonyms} scientific synonyms; ${counts.withItem} taxa with a Wikidata item)`,
);
