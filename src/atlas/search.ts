// Hybrid taxonomic + visual-embedding search engine for All That Lives.
//
// Combines:
//   1. Taxonomic & common-name search across pictured clades, Wikidata English
//      names, all 213k named clades, and lazy-loaded binomial species chunks.
//   2. The everyday names of species and smaller groups ("jabuticaba",
//      "narwhal"): a quarter of a million of them, in files fetched by the
//      first two letters of the word being typed (data/common/).
//   3. Pre-thresholded visual-word superset postings + fast prebaked word-vector
//      scoring across every entry's image superset.
//   4. Lazy Web Worker (Xenova/clip-vit-base-patch16 q8) for open-vocabulary
//      visual queries outside the prebaked vocabulary.

import { DATA, decodeEmbeddings, fetchBytes, fetchText, type Clades, type CommonEntry, type EmbeddingPack, type SearchIndex } from './data';
import { nameWords, shardOf } from './shared/names.js';

export interface SearchResult {
	a: number;
	b: number;
	label: string;
	sci: string | null;
	/** the label is a scientific name this species used to go by (`sci` is the one it has now) */
	latin?: boolean;
	key: string | null;
	medalIdx: number;
	species: boolean;
	photoCount: number;
	matchedPhotoIdx: number;
	matchedWords: string[];
	words: string[];
	score: number;
	reason: 'name' | 'visual' | 'both' | 'species';
}

export interface SearchOutput {
	results: SearchResult[];
	suggestedWords: { word: string; hit: boolean }[];
	loadingModel: boolean;
	progress: number | null;
	note: string | null;
}

export interface SearchDeps {
	getClades: () => { clades: Clades | null; unnamed: Uint8Array | null };
	loadSpeciesRange: (start: number, tips: number) => Promise<{ rank: number; name: string }[]>;
	/** how many species a chunk of names holds (data/species/N.txt.gz) */
	speciesChunk: number;
}

/** One everyday name of a species or group (a file of data/common/ holds many). */
interface CommonName {
	/** what it names: first species and count */
	s: number;
	n: number;
	sci: string;
	/** how well known that is: the sitelinks of its Wikidata item */
	known: number;
	name: string;
	/** a scientific name it used to go by, not an everyday one */
	latin: boolean;
	/** the name it usually goes by, of the several it may have */
	usual: boolean;
	/** the name as it is compared: its words (see shared/names.js), and those joined by spaces */
	words: string[];
	folded: string;
	/** the same with each word in the singular (see `singular`), and those run together ("housefly" for "House Flies") */
	ones: string[];
	one: string;
	runOn: string;
}

/** How long a search waits for a file of names before showing what it has (it is done again when the file arrives). */
const NAMES_WAIT_MS = 700;

const STOP_WORDS = new Set(['a', 'an', 'the', 'with', 'and', 'or', 'of', 'in', 'on', 'by', 'to', 'showing', 'visible', 'photo', 'photograph', 'image']);

/**
 * How many letters apart two words are: the fewest insertions, deletions,
 * substitutions and swaps of neighbours that turn one into the other. Anything
 * over `max` is reported as `max + 1` (and found out early).
 */
function editDistance(a: string, b: string, max: number): number {
	const la = a.length;
	const lb = b.length;
	if (Math.abs(la - lb) > max) return max + 1;
	let before: number[] = [];
	let prev = Array.from({ length: lb + 1 }, (_, j) => j);
	for (let i = 1; i <= la; i++) {
		const cur = [i];
		let least = i;
		for (let j = 1; j <= lb; j++) {
			let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1));
			if (i > 1 && j > 1 && a.charCodeAt(i - 1) === b.charCodeAt(j - 2) && a.charCodeAt(i - 2) === b.charCodeAt(j - 1)) v = Math.min(v, before[j - 2] + 1);
			cur[j] = v;
			if (v < least) least = v;
		}
		if (least > max) return max + 1;
		before = prev;
		prev = cur;
	}
	return Math.min(prev[lb], max + 1);
}

/** Plurals that follow no rule, of words that are common in the names of living things. */
const ODD_PLURALS: Record<string, string> = {
	wolves: 'wolf',
	leaves: 'leaf',
	mice: 'mouse',
	geese: 'goose',
	lice: 'louse',
	calves: 'calf',
	hooves: 'hoof',
	fungi: 'fungus',
	cacti: 'cactus',
	octopi: 'octopus',
	teeth: 'tooth',
	feet: 'foot',
};

/**
 * A word in the singular, near enough: "flies" is "fly", "foxes" "fox",
 * "octopuses" "octopus", "tortoises" "tortoise". It is used on the words typed
 * and on the names alike, so all that matters is that the two come out the same.
 */
function singular(w: string): string {
	const odd = ODD_PLURALS[w];
	if (odd) return odd;
	if (w.length > 4 && w.endsWith('ies')) return `${w.slice(0, -3)}y`;
	if (w.length > 4 && /(ss|x|zz|ch|sh)es$/.test(w)) return w.slice(0, -2);
	if (w.length > 5 && /[^o](us|is)es$/.test(w)) return w.slice(0, -2);
	if (w.length > 5 && /[^aeiou]oes$/.test(w)) return w.slice(0, -2);
	if (w.length > 3 && w.endsWith('s') && !/(ss|us|is)$/.test(w)) return w.slice(0, -1);
	return w;
}

function l2norm(vec: Float32Array): Float32Array {
	let ss = 0;
	for (let i = 0; i < vec.length; i++) ss += vec[i] * vec[i];
	const inv = 1 / (Math.sqrt(ss) || 1);
	const out = new Float32Array(vec.length);
	for (let i = 0; i < vec.length; i++) out[i] = vec[i] * inv;
	return out;
}

export class AtlasSearch {
	private deps: SearchDeps;
	private indexLoad: Promise<SearchIndex> | null = null;
	private index: SearchIndex | null = null;
	private embLoad: Promise<EmbeddingPack | null> | null = null;
	private emb: EmbeddingPack | null = null;

	// Precomputed lowercase lookup caches
	private medalLabelLc: string[] = [];
	private medalSciLc: string[] = [];
	private medalKeyLc: string[] = [];
	private commonLabelLc: string[] = [];
	private commonSciLc: string[] = [];
	// (the same labels with each word in the singular, see `singular`: "bee" is the group labelled "Bees")
	private medalLabelOne: string[] = [];
	private commonLabelOne: string[] = [];
	private wordMap = new Map<string, number>();
	/** the visual words that are a kind of living thing ("lion"), not a part or a pattern ("claw") */
	private kindWords = new Set<number>();
	private cladesLc: string[] | null = null;
	private cladesRef: Clades | null = null;
	/** "first species:count" of each pictured group -> its place in the index */
	private medalByRange = new Map<string, number>();

	// Everyday names: which files there are, and those fetched so far
	private shardKeys = new Set<string>();
	private commonShards = new Map<string, CommonName[] | Promise<CommonName[]>>();
	private commonFailed = new Map<string, number>();
	// Genera that are not one branch of the tree -> the chunks of species names that hold their species
	private generaLoad: Promise<Map<string, number[]>> | null = null;

	// Worker for open-vocabulary queries
	private worker: Worker | null = null;
	private workerMsgId = 0;
	private workerModelLoading = false;
	private workerProgress: number | null = null;
	private workerError: string | null = null;
	private queryVecCache = new Map<string, { pos: Float32Array; neg: Float32Array }>();
	private pendingQuery: { q: string; id: number } | null = null;
	private onAsyncUpdate: (() => void) | null = null;

	// Reusable scratch buffers for fast embedding scans
	private bestPos = new Float32Array(0);
	private bestImg = new Int32Array(0);

	constructor(deps: SearchDeps, onAsyncUpdate?: () => void) {
		this.deps = deps;
		this.onAsyncUpdate = onAsyncUpdate ?? null;
	}

	async warmup(): Promise<SearchIndex> {
		const idx = await this.ensureIndex();
		void this.ensureEmbeddings();
		return idx;
	}

	async ensureIndex(): Promise<SearchIndex> {
		if (this.index) return this.index;
		if (!this.indexLoad) {
			this.indexLoad = fetchText(`${DATA}search.json.gz`).then((txt) => {
				const idx = JSON.parse(txt) as SearchIndex;
				this.index = idx;
				this.medalLabelLc = idx.medals.map((m) => (m[3] || '').toLowerCase());
				this.medalSciLc = idx.medals.map((m) => (m[4] || '').toLowerCase());
				this.medalKeyLc = idx.medals.map((m) => m[0].toLowerCase());
				this.commonLabelLc = idx.common.map((c) => c[2].toLowerCase());
				this.commonSciLc = idx.common.map((c) => c[3].toLowerCase());
				const inSingular = (label: string) => nameWords(label).map(singular).join(' ');
				this.medalLabelOne = idx.medals.map((m) => inSingular(m[3] || ''));
				this.commonLabelOne = idx.common.map((c) => inSingular(c[2]));
				this.wordMap = new Map(idx.words.map((w, i) => [w.toLowerCase(), i]));
				this.kindWords = new Set(idx.kinds ?? []);
				for (let i = idx.medals.length - 1; i >= 0; i--) this.medalByRange.set(`${idx.medals[i][1]}:${idx.medals[i][2]}`, i);
				for (let i = 0; i + 2 <= (idx.shards?.length ?? 0); i += 2) this.shardKeys.add(idx.shards!.slice(i, i + 2));
				const M = idx.medals.length;
				this.bestPos = new Float32Array(M);
				this.bestImg = new Int32Array(M);
				return idx;
			});
		}
		return this.indexLoad;
	}

	async ensureEmbeddings(): Promise<EmbeddingPack | null> {
		if (this.emb) return this.emb;
		if (!this.embLoad) {
			this.embLoad = fetchBytes(`${DATA}embeddings.bin.gz`)
				.then((bytes) => {
					const emb = decodeEmbeddings(bytes);
					this.emb = emb;
					return emb;
				})
				.catch((err) => {
					console.warn('Visual search embeddings unavailable:', err);
					this.embLoad = null;
					return null;
				});
		}
		return this.embLoad;
	}

	getFeaturedWords(): string[] {
		if (!this.index) return [];
		return this.index.featuredWords.map((i) => this.index!.words[i]).filter(Boolean);
	}

	/**
	 * The everyday names with a word that begins with the two letters `key`:
	 * at once if their file has been fetched, otherwise when it arrives.
	 */
	private commonNames(key: string): CommonName[] | Promise<CommonName[]> {
		let got = this.commonShards.get(key);
		if (Array.isArray(got)) {
			// (used again: last in line to be let go)
			this.commonShards.delete(key);
			this.commonShards.set(key, got);
		}
		// (one that just failed is left alone for a while, or a search would ask for it over and over)
		if (!got && performance.now() - (this.commonFailed.get(key) ?? -Infinity) < 15000) return [];
		if (!got) {
			got = fetchText(`${DATA}common/${key}.json.gz`)
				.then((text) => {
					const list: CommonName[] = [];
					for (const [s, n, sci, known, ...names] of JSON.parse(text) as CommonEntry[]) {
						for (const raw of names) {
							const latin = raw.charCodeAt(0) === 61; // "="
							const usual = !latin && raw.charCodeAt(0) !== 126; // "~"
							const name = usual ? raw : raw.slice(1);
							const words = nameWords(name);
							const ones = words.map(singular);
							list.push({ s, n, sci, known, name, latin, usual, words, folded: words.join(' '), ones, one: ones.join(' '), runOn: ones.join('') });
						}
					}
					this.commonShards.set(key, list);
					// (a long session types many beginnings: keep the dozen files used last)
					for (const old of this.commonShards.keys()) {
						if (this.commonShards.size <= 12) break;
						if (old !== key && Array.isArray(this.commonShards.get(old))) this.commonShards.delete(old);
					}
					return list;
				})
				.catch(() => {
					// offline or blocked: forget it, so a later search can try again
					this.commonShards.delete(key);
					this.commonFailed.set(key, performance.now());
					return [];
				});
			this.commonShards.set(key, got);
		}
		return got;
	}

	/**
	 * Where the species of a genus are when the genus is not one branch of the
	 * tree (they lie under some larger group, their names in full): the chunks of
	 * species names that hold them, by the genus in lower case.
	 */
	private strayGenera(): Promise<Map<string, number[]>> {
		this.generaLoad ??= fetchText(`${DATA}genera.json.gz`)
			.then((text) => {
				const chunksOf = new Map<string, number[]>();
				(JSON.parse(text) as string[]).forEach((names, chunk) => {
					if (!names) return;
					for (const genus of names.split('\n')) {
						const key = genus.toLowerCase();
						const list = chunksOf.get(key);
						if (list) list.push(chunk);
						else chunksOf.set(key, [chunk]);
					}
				});
				return chunksOf;
			})
			.catch(() => {
				this.generaLoad = null;
				return new Map<string, number[]>();
			});
		return this.generaLoad;
	}

	private getWorker(): Worker | null {
		if (typeof Worker === 'undefined') return null;
		if (this.worker) return this.worker;
		try {
			const w = new Worker(new URL('./search-worker.ts', import.meta.url), { type: 'module' });
			w.addEventListener('message', (e: MessageEvent<{ id?: number; status: string; progress?: number; posVec?: Float32Array; negVec?: Float32Array; error?: string }>) => {
				const msg = e.data;
				if (msg.status === 'loading') {
					this.workerModelLoading = true;
					this.workerProgress = 0;
					this.onAsyncUpdate?.();
				} else if (msg.status === 'progress') {
					this.workerModelLoading = true;
					this.workerProgress = typeof msg.progress === 'number' ? Math.round(msg.progress) : this.workerProgress;
					this.onAsyncUpdate?.();
				} else if (msg.status === 'ready' && msg.posVec && msg.negVec) {
					this.workerModelLoading = false;
					this.workerProgress = null;
					this.workerError = null;
					if (this.pendingQuery && this.pendingQuery.id === msg.id) {
						this.queryVecCache.set(this.pendingQuery.q, { pos: msg.posVec, neg: msg.negVec });
						this.pendingQuery = null;
						this.onAsyncUpdate?.();
					}
				} else if (msg.status === 'error') {
					this.workerModelLoading = false;
					this.workerProgress = null;
					this.workerError = msg.error || 'Visual search unavailable';
					this.pendingQuery = null;
					this.onAsyncUpdate?.();
				}
			});
			w.addEventListener('error', () => {
				this.workerModelLoading = false;
				this.workerError = 'Visual search worker failed';
				this.pendingQuery = null;
				this.onAsyncUpdate?.();
			});
			this.worker = w;
			return w;
		} catch {
			return null;
		}
	}

	private resolveWordIndex(token: string): number {
		const idx = this.index;
		if (!idx) return -1;
		const exact = this.wordMap.get(token);
		if (exact !== undefined) return exact;
		const syn = idx.synonyms[token];
		if (syn !== undefined) return syn;
		return -1;
	}

	/**
	 * Resolves a normalized query into exact/synonym/prefix prebaked visual word
	 * indices. When all meaningful tokens map to prebaked visual words, returns
	 * an instant composite unit vector (no Web Worker wait needed).
	 */
	private resolveQueryWords(q: string): { exactWords: number[]; prefixWords: number[]; fullPhraseWords: number[] | null } {
		const idx = this.index!;
		const fullIdx = this.resolveWordIndex(q);
		if (fullIdx >= 0) {
			return { exactWords: [fullIdx], prefixWords: [], fullPhraseWords: [fullIdx] };
		}
		const tokens = q.split(/\s+/).filter((t) => t.length > 0 && !STOP_WORDS.has(t));
		const exactWords: number[] = [];
		const seen = new Set<number>();
		let allResolved = tokens.length > 0;
		for (const t of tokens) {
			const w = this.resolveWordIndex(t);
			if (w >= 0) {
				if (!seen.has(w)) {
					seen.add(w);
					exactWords.push(w);
				}
			} else {
				allResolved = false;
			}
		}
		const prefixWords: number[] = [];
		if (q.length >= 2) {
			for (let i = 0; i < idx.words.length; i++) {
				if (seen.has(i)) continue;
				const w = idx.words[i];
				if (w.startsWith(q) || (tokens.length === 1 && w.split(' ').some((part) => part.startsWith(tokens[0])))) {
					prefixWords.push(i);
					if (prefixWords.length >= 8) break;
				}
			}
		}
		return { exactWords, prefixWords, fullPhraseWords: allResolved ? exactWords : null };
	}

	private composeWordVecs(wordIndices: number[], emb: EmbeddingPack): { pos: Float32Array; neg: Float32Array } {
		const dim = emb.dim;
		const pos = new Float32Array(dim);
		const neg = new Float32Array(dim);
		for (const w of wordIndices) {
			const base = w * dim;
			for (let d = 0; d < dim; d++) {
				pos[d] += emb.wordQueryVecs[base + d];
				neg[d] += emb.wordNegVecs[base + d];
			}
		}
		return { pos: l2norm(pos), neg: l2norm(neg) };
	}

	/**
	 * Scans every photo embedding in the corpus and aggregates per-entry superset
	 * max similarity across each entry's images. Only keeps entries passing raw
	 * cosine similarity, corpus z-score, and presence-vs-absence contrastive margin.
	 */
	private scoreByEmbedding(
		posVec: Float32Array,
		negVec: Float32Array,
		emb: EmbeddingPack,
		thresholds: { cos: number; margin: number; z?: number },
	): { medalIdx: number; sim: number; margin: number; photoIdx: number }[] {
		const { dim, numMedals, numImages, photoMedalIdx, photoSubIdx, imageVecs } = emb;
		if (!numImages) return [];
		if (this.bestPos.length < numMedals) {
			this.bestPos = new Float32Array(numMedals);
			this.bestImg = new Int32Array(numMedals);
		}
		const bestPos = this.bestPos;
		const bestImg = this.bestImg;
		bestPos.fill(-2, 0, numMedals);
		bestImg.fill(-1, 0, numMedals);

		let sumSim = 0;
		let sumSimSq = 0;
		for (let i = 0; i < numImages; i++) {
			const base = i * dim;
			let dotPos = 0;
			for (let d = 0; d < dim; d++) dotPos += posVec[d] * imageVecs[base + d];
			const sim = dotPos / 127;
			sumSim += sim;
			sumSimSq += sim * sim;
			const mIdx = photoMedalIdx[i];
			if (sim > bestPos[mIdx]) {
				bestPos[mIdx] = sim;
				bestImg[mIdx] = i;
			}
		}

		const mean = sumSim / numImages;
		const std = Math.sqrt(Math.max(1e-8, sumSimSq / numImages - mean * mean));
		const minZ = thresholds.z ?? 2.15;

		const hits: { medalIdx: number; sim: number; margin: number; photoIdx: number }[] = [];
		for (let mIdx = 0; mIdx < numMedals; mIdx++) {
			const sim = bestPos[mIdx];
			if (sim < thresholds.cos) continue;
			if ((sim - mean) / std < minZ) continue;
			const imgIdx = bestImg[mIdx];
			if (imgIdx < 0) continue;
			const base = imgIdx * dim;
			let dotNeg = 0;
			for (let d = 0; d < dim; d++) dotNeg += negVec[d] * imageVecs[base + d];
			const margin = sim - dotNeg / 127;
			if (margin < thresholds.margin) continue;
			hits.push({ medalIdx: mIdx, sim, margin, photoIdx: photoSubIdx[imgIdx] });
		}
		hits.sort((a, b) => b.sim + 0.5 * b.margin - (a.sim + 0.5 * a.margin));
		return hits;
	}

	private nearestWords(posVec: Float32Array, emb: EmbeddingPack, idx: SearchIndex, limit = 6): number[] {
		const { dim, numWords, wordQueryVecs } = emb;
		const scored: { w: number; s: number }[] = [];
		for (let w = 0; w < numWords; w++) {
			if (!idx.postings[w]?.length) continue;
			const base = w * dim;
			let d = 0;
			for (let k = 0; k < dim; k++) d += posVec[k] * wordQueryVecs[base + k];
			const s = d / 127;
			if (s >= 0.86) scored.push({ w, s });
		}
		scored.sort((a, b) => b.s - a.s);
		return scored.slice(0, limit).map((x) => x.w);
	}

	async search(rawQuery: string, limit = 30): Promise<SearchOutput> {
		const idx = await this.ensureIndex();
		const q = rawQuery.trim().toLowerCase().replace(/\s+/g, ' ');
		// The words typed, as names are compared (see shared/names.js): as they are, each in the singular, and run together.
		const qWords = nameWords(q);
		const qf = qWords.join(' ');
		const qOne = qWords.map(singular);
		const qfOne = qOne.join(' ');
		const qRunOn = qOne.join('');
		if (!q) {
			return {
				results: [],
				suggestedWords: idx.featuredWords.slice(0, 14).map((w) => ({ word: idx.words[w], hit: false })),
				loadingModel: false,
				progress: null,
				note: null,
			};
		}

		const emb = await this.ensureEmbeddings();
		const { exactWords, prefixWords, fullPhraseWords } = this.resolveQueryWords(q);
		const isVisualQuery = exactWords.length > 0;

		const byRange = new Map<string, SearchResult>();
		const upsertMedal = (
			mIdx: number,
			score: number,
			reason: 'name' | 'visual' | 'both',
			matchedPhotoIdx = 0,
			matchedWords: string[] = [],
			/** the everyday name it was found by: shown for a group that has no label of its own */
			everyday: string | null = null,
		) => {
			const m = idx.medals[mIdx];
			const rKey = `${m[1]}:${m[2]}`;
			const existing = byRange.get(rKey);
			const supersetWords = (idx.medalWords[mIdx] || []).map((w) => idx.words[w]).filter(Boolean);
			const mergedMatched = existing ? [...new Set([...existing.matchedWords, ...matchedWords])] : [...matchedWords];
			const exposed = [...mergedMatched, ...supersetWords.filter((w) => !mergedMatched.includes(w))].slice(0, 6);
			// A group pictured from the long tail is labelled, if at all, by one name
			// out of several. Found by another, which its own label would not have
			// found it by ("Banana stalk flies" for the family labelled "Cactus
			// flies"), it is shown under the name that found it. A hand-picked group
			// keeps the label it was given.
			const named =
				everyday && !existing && m[4] && (!m[3] || /^(ott\d+$|fossil:)/.test(m[0])) && everyday.toLowerCase() !== (m[3] ?? '').toLowerCase() ? everyday : null;
			if (!existing) {
				byRange.set(rKey, {
					a: m[1],
					b: m[1] + m[2],
					label: named ?? (m[3] || m[4] || m[0]),
					sci: named || m[3] ? m[4] : null,
					key: m[0],
					medalIdx: mIdx,
					species: false,
					photoCount: m[5],
					matchedPhotoIdx,
					matchedWords: mergedMatched,
					words: exposed,
					score,
					reason,
				});
			} else {
				existing.score = Math.max(existing.score, score) + (existing.reason !== reason ? 90 : 0);
				if (existing.reason !== reason) existing.reason = 'both';
				if (matchedPhotoIdx > 0 && existing.matchedPhotoIdx === 0) existing.matchedPhotoIdx = matchedPhotoIdx;
				existing.matchedWords = mergedMatched;
				existing.words = exposed;
			}
		};

		// 1. Taxonomic & everyday names on pictured medals
		let hasExactTaxonMatch = false;
		for (let i = 0; i < idx.medals.length; i++) {
			const lbl = this.medalLabelLc[i];
			const sci = this.medalSciLc[i];
			const key = this.medalKeyLc[i];
			let s = 0;
			if (lbl === q || sci === q || key === q) s = 1000;
			else if (qfOne && this.medalLabelOne[i] === qfOne) s = 985; // (but for a plural)
			else if (lbl.startsWith(q) || sci.startsWith(q)) s = 820 + Math.log10(idx.medals[i][2] + 1) * 8;
			else if (lbl.includes(` ${q}`) || sci.includes(` ${q}`)) s = 680 + Math.log10(idx.medals[i][2] + 1) * 6;
			else if (q.length >= 3 && (lbl.includes(q) || sci.includes(q))) s = 510 + Math.log10(idx.medals[i][2] + 1) * 4;
			if (s >= 920) hasExactTaxonMatch = true;
			if (s > 0) upsertMedal(i, s, 'name');
		}

		// 2. Wikidata English common names on unpictured clades
		for (let i = 0; i < idx.common.length; i++) {
			const lbl = this.commonLabelLc[i];
			const sci = this.commonSciLc[i];
			let s = 0;
			if (lbl === q || sci === q) s = 940;
			else if (qfOne && this.commonLabelOne[i] === qfOne) s = 930; // (but for a plural)
			else if (lbl.startsWith(q) || sci.startsWith(q)) s = 740 + Math.log10(idx.common[i][1] + 1) * 6;
			else if (lbl.includes(` ${q}`) || sci.includes(` ${q}`)) s = 610 + Math.log10(idx.common[i][1] + 1) * 4;
			else if (q.length >= 3 && lbl.includes(q)) s = 460;
			if (s > 0) {
				if (s >= 920) hasExactTaxonMatch = true;
				const [, , label, sciName] = [idx.common[i][0], idx.common[i][1], idx.common[i][2], idx.common[i][3]];
				const rKey = `${idx.common[i][0]}:${idx.common[i][1]}`;
				if (!byRange.has(rKey)) {
					byRange.set(rKey, {
						a: idx.common[i][0],
						b: idx.common[i][0] + idx.common[i][1],
						label,
						sci: sciName,
						key: null,
						medalIdx: -1,
						species: false,
						photoCount: 0,
						matchedPhotoIdx: 0,
						matchedWords: [],
						words: [],
						score: s,
						reason: 'name',
					});
				}
			}
		}

		// 3. All 213k named clades (scientific names)
		const { clades, unnamed } = this.deps.getClades();
		// The genus of a scientific name being typed ("plinia" of "plinia cauliflora"),
		// and the groups that might hold its species: those of that very name (there
		// can be several: Plinia is a plant and a sea slug), then those that begin with it.
		const tokens = q.split(' ');
		const genus = tokens[0] === 'candidatus' && tokens.length >= 3 ? `${tokens[0]} ${tokens[1]}` : tokens[0];
		const genusClades: number[] = [];
		const cladePrefixCandidates: number[] = [];
		if (clades && q.length >= 2) {
			if (this.cladesRef !== clades) {
				this.cladesRef = clades;
				this.cladesLc = clades.names.map((n) => n.toLowerCase());
			}
			const namesLc = this.cladesLc!;
			const firstTok = tokens[0];
			// When query matches a visual word ("claw", "eyeball"), avoid letting obscure Latin prefix clades bury real visual results
			const prefixBase = isVisualQuery ? 410 : 690;
			let cladeHits = 0;
			for (let i = 0; i < clades.count; i++) {
				const nm = namesLc[i];
				if (!nm) continue;
				if (tokens.length >= 2 && firstTok.length >= 3 && nm.startsWith(firstTok) && (!unnamed || !unnamed[i]) && clades.tips[i] <= 32768) {
					if (nm === genus) genusClades.push(i);
					else if (cladePrefixCandidates.length < 16) cladePrefixCandidates.push(i);
				}
				let s = 0;
				if (nm === q) s = 920;
				else if (nm.startsWith(q) && cladeHits < 80) s = prefixBase + Math.log10(clades.tips[i] + 1) * 5;
				else if (q.length >= 4 && !isVisualQuery && nm.includes(q) && cladeHits < 40) s = 440 + Math.log10(clades.tips[i] + 1) * 3;
				if (s > 0) {
					if (s >= 920) hasExactTaxonMatch = true;
					cladeHits++;
					const a = clades.start[i];
					const b = a + clades.tips[i];
					const rKey = `${a}:${clades.tips[i]}`;
					if (!byRange.has(rKey)) {
						byRange.set(rKey, {
							a,
							b,
							label: clades.names[i],
							sci: null,
							key: null,
							medalIdx: -1,
							species: false,
							photoCount: 0,
							matchedPhotoIdx: 0,
							matchedWords: [],
							words: [],
							score: s,
							reason: 'name',
						});
					}
				}
			}
		}

		// 4. Everyday names of species and groups (data/common/). The file for the
		// first word typed holds every name that begins with it, and the best
		// known of the names that have it further on; the file for the last word
		// covers words typed out of order ("white shark" for the great white shark).
		// A name counts when each word typed begins one of its words.
		let namesPending = false;
		const typed = qWords.filter((w) => w.length >= 2);
		if (typed.length && this.shardKeys.size) {
			const keys = [...new Set([shardOf(typed[0])!, shardOf(typed[typed.length - 1])!])].filter((k) => this.shardKeys.has(k));
			const waiting = keys.map((k) => this.commonNames(k)).filter((got): got is Promise<CommonName[]> => got instanceof Promise);
			if (waiting.length) {
				// Not fetched yet: wait a moment, and if it takes longer show what there is and search again when it is here.
				const all = Promise.all(waiting);
				const arrived = await Promise.race([all.then(() => true), new Promise<boolean>((done) => setTimeout(() => done(false), NAMES_WAIT_MS))]);
				if (!arrived) {
					namesPending = true;
					void all.then(() => this.onAsyncUpdate?.());
				}
			}
			// Whether a name answers to the words, and how closely: 4 the name itself, 3
			// but for a plural or a space ("manatee" for "Manatees", "house fly" for
			// "Housefly"), 2 its beginning, 1 its words in any order, each word typed
			// beginning one of its words or being one.
			const closeness = (c: CommonName) => {
				if (c.folded === qf) return 4;
				if (c.one === qfOne || c.runOn === qRunOn) return 3;
				if (c.folded.startsWith(qf) || (qWords.length > 1 && c.runOn.startsWith(qRunOn))) return 2;
				// (one word typed may be two of the name's, run together: "bumblebee" for "Bumble Bee")
				const has = (w: string, one: string) =>
					c.words.some((x, k) => x.startsWith(w) || c.ones[k] === one || (w.length > x.length && k + 1 < c.words.length && (x + c.words[k + 1]).startsWith(w)));
				if (qWords.every((w, i) => has(w, qOne[i]))) return 1;
				// (or the other way about: "bumble bee" for "Buff-tailed Bumblebee")
				for (let i = 0; i + 1 < qWords.length; i++) {
					const joined = qWords[i] + qWords[i + 1];
					if (qWords.every((w, k) => k === i + 1 || (k === i ? c.words.some((x) => x.startsWith(joined)) : has(w, qOne[k])))) return 1;
				}
				return 0;
			};
			// A name that ends in the words typed is one of those things: a mountain
			// lion is a lion, a sugar maple a maple.
			const endsInIt = (c: CommonName) =>
				c.ones.slice(-qOne.length).join(' ') === qfOne || (c.ones.length > qOne.length && c.ones.slice(-qOne.length - 1).join('') === qRunOn);
			// A word for something to be seen in a photograph (the visual words)
			// asks first for the photographs that show it. If it is a part or a
			// pattern ("claw", "stripes"), the names go below those: a cat's claw is
			// a vine. If it is a kind of creature ("lion", "moth"), the names that
			// end in it stand with the photographs, and only those that begin with
			// it or have it within (a lionfish, a lion's mane jellyfish) go below.
			const seen = this.resolveWordIndex(q);
			const sight = seen >= 0;
			const kind = this.kindWords.has(seen);
			// (ranked by the name that fits best; shown under its usual name if that fits at all)
			const best = new Map<string, { c: CommonName; score: number; usual?: CommonName }>();
			let bestKnown = -1; // how well known the best known match is (-1: nothing matched)
			for (const key of keys) {
				const list = this.commonShards.get(key);
				if (!Array.isArray(list)) continue;
				for (const c of list) {
					const close = closeness(c);
					if (!close) continue;
					// How well known a species is counts for more than where in its name the
					// words fall: "dandelion" means the common dandelion before the dandelion
					// rust. And the name it usually goes by counts for more than its others
					// (Wikidata's aliases are not always right: it has "American robin" for
					// the European one).
					const fame = Math.min(1, Math.log2(1 + c.known) / 8);
					let s: number;
					if (close >= 3) s = (close === 4 ? 955 : 940) - (c.usual ? 0 : 15) + fame * 45;
					else {
						// (a name that ends in the words is the thing itself, a sugar maple;
						// one that begins with them is often something named after it, a maple aphid)
						const itself = endsInIt(c) && (kind || !sight);
						s = (itself ? 720 + fame * 160 : close === 2 ? 700 + fame * 150 : 640 + fame * 160) + (c.usual ? 8 : 0);
						s -= Math.min(20, Math.abs(c.folded.length - qf.length) * 0.5); // (the nearer in length, the likelier meant)
						if (sight && !itself) s -= 280;
					}
					if (c.latin) s -= 15;
					if (c.known > bestKnown) bestKnown = c.known;
					const rKey = `${c.s}:${c.n}`;
					const had = best.get(rKey);
					const usual = c.usual ? c : had?.usual;
					if (!had || s > had.score) best.set(rKey, { c, score: s, usual });
					else had.usual = usual;
				}
			}
			// Nothing well known by that name: it may be spelled another way than
			// the sources have it ("jabuticaba" for "jaboticaba"), or mistyped
			// ("narwal", which only the narwal shrimp answers to). The names one
			// letter away (two, in a long name) are offered as well, the well known
			// among them ahead of an obscure name that fits to the letter.
			if (bestKnown < 20 && !hasExactTaxonMatch && qf.length >= 5 && qWords.length <= 3) {
				const slack = qf.length >= 9 ? 2 : 1;
				for (const key of keys) {
					const list = this.commonShards.get(key);
					if (!Array.isArray(list)) continue;
					for (const c of list) {
						if (c.latin || Math.abs(c.folded.length - qf.length) > slack) continue;
						const off = editDistance(c.folded, qf, slack);
						if (off < 1 || off > slack) continue;
						const s = 760 + Math.min(1, Math.log2(1 + c.known) / 8) * 120 - off * 40;
						const rKey = `${c.s}:${c.n}`;
						const had = best.get(rKey);
						if (!had || s > had.score) best.set(rKey, { c, score: s });
					}
				}
			}
			const found = [...best.values()].sort((x, y) => y.score - x.score || x.c.n - y.c.n).slice(0, 40);
			for (const { c: fits, score, usual } of found) {
				if (score >= 920) hasExactTaxonMatch = true;
				const c = usual ?? fits;
				const rKey = `${c.s}:${c.n}`;
				const mIdx = this.medalByRange.get(rKey);
				if (mIdx !== undefined) {
					// (a pictured group: it keeps its own label, if it has one)
					upsertMedal(mIdx, score, 'name', 0, [], c.latin ? null : c.name);
					continue;
				}
				const had = byRange.get(rKey);
				if (had && had.score >= score) continue;
				byRange.set(rKey, {
					a: c.s,
					b: c.s + c.n,
					label: c.name,
					sci: c.sci,
					latin: c.latin,
					key: null,
					medalIdx: -1,
					species: c.n === 1,
					photoCount: 0,
					matchedPhotoIdx: 0,
					matchedWords: [],
					words: [],
					score,
					reason: 'name',
				});
			}
		}

		// 5. Species by their scientific names ("Homo sapiens", "Panthera leo",
		// "Plinia cauliflora"): the species of the genus typed. Where the genus is a
		// branch of the tree, they are that branch. Where it is not (a fifth of all
		// species: the oaks, the maples, the jabuticaba's Plinia), genera.json.gz
		// says which chunks of species names hold them; such a genus typed on its
		// own lists its species, there being no branch to show for it. A first word
		// that only begins the names of some groups is taken for a genus half typed,
		// unless the words have already been found to be a name ("red fox").
		const strayChunks: number[] = [];
		if (clades && genus.length >= 4 && /^[a-z-]+( [a-z-]+)?$/.test(genus)) {
			strayChunks.push(...((await this.strayGenera()).get(genus) ?? []).slice(0, 6));
		}
		const halfTyped = genusClades.length + strayChunks.length || hasExactTaxonMatch ? [] : cladePrefixCandidates;
		if (clades && (strayChunks.length > 0 || (q.includes(' ') && genusClades.length + halfTyped.length > 0))) {
			// (smallest first: a namesake is likelier a genus than something larger)
			const byTips = (a: number, b: number) => clades.tips[a] - clades.tips[b];
			const branches = [...genusClades.sort(byTips), ...halfTyped.sort(byTips)].slice(0, 4);
			const size = this.deps.speciesChunk;
			const loaded = await Promise.all([
				...branches.map((cid) => this.deps.loadSpeciesRange(clades.start[cid], clades.tips[cid])),
				// (a chunk holds other genera too: only this one's species)
				...strayChunks.map((chunk) => this.deps.loadSpeciesRange(chunk * size, size).then((list) => list.filter((item) => item.name.toLowerCase().startsWith(`${genus} `)))),
			]);
			let spHits = 0;
			for (const list of loaded) {
				for (const item of list) {
					const lc = item.name.toLowerCase();
					let s = 0;
					if (lc === q) s = 1020;
					// (a genus typed on its own lists its species below the names that match it)
					else if (lc.startsWith(q)) s = tokens.length >= 2 ? 790 : 640;
					else if (lc.includes(q)) s = 540;
					if (s > 0) {
						if (s >= 920) hasExactTaxonMatch = true;
						const rKey = `${item.rank}:1`;
						// (found already by an everyday name: whichever fits the words better
						// stands; a pictured species stays as it is, and only moves up)
						const had = byRange.get(rKey);
						if (had && had.medalIdx >= 0) had.score = Math.max(had.score, s);
						else if (!had || had.score < s) {
							byRange.set(rKey, {
								a: item.rank,
								b: item.rank + 1,
								label: item.name,
								sci: null,
								key: null,
								medalIdx: -1,
								species: true,
								photoCount: 0,
								matchedPhotoIdx: 0,
								matchedWords: [],
								words: [],
								score: s,
								reason: 'species',
							});
							if (++spHits >= 12) break;
						}
					}
				}
				if (spHits >= 12) break;
			}
		}

		// 6. Pre-thresholded visual word superset postings
		const suggestedSet = new Set<number>();
		for (const w of exactWords) {
			suggestedSet.add(w);
			const flat = idx.postings[w] || [];
			const wordStr = idx.words[w];
			for (let k = 0; k < flat.length; k += 3) {
				const mIdx = flat[k];
				const scoreU8 = flat[k + 1];
				const photoIdx = flat[k + 2];
				upsertMedal(mIdx, 580 + (scoreU8 / 255) * 320, 'visual', photoIdx, [wordStr]);
			}
		}
		for (const w of prefixWords) {
			suggestedSet.add(w);
			const flat = idx.postings[w] || [];
			const wordStr = idx.words[w];
			for (let k = 0; k < Math.min(flat.length, 90); k += 3) {
				const mIdx = flat[k];
				const scoreU8 = flat[k + 1];
				const photoIdx = flat[k + 2];
				upsertMedal(mIdx, 480 + (scoreU8 / 255) * 260, 'visual', photoIdx, [wordStr]);
			}
		}

		// 7. Real-time vector superset scan:
		//    - Instant when query maps to prebaked vocabulary vectors (single or multi-word)
		//    - Open-vocabulary via Web Worker when query contains words outside vocabulary
		//      (not while the names are still on their way: it may be one of them)
		let note: string | null = null;
		let needWorker = false;
		if (emb) {
			let vecPair: { pos: Float32Array; neg: Float32Array } | null = null;
			if (fullPhraseWords && fullPhraseWords.length > 1) {
				vecPair = this.composeWordVecs(fullPhraseWords, emb);
			} else if (fullPhraseWords && fullPhraseWords.length === 1) {
				const w = fullPhraseWords[0];
				if (!(idx.postings[w]?.length)) vecPair = this.composeWordVecs([w], emb);
			} else if (q.length >= 3 && !hasExactTaxonMatch && !namesPending) {
				const cached = this.queryVecCache.get(q);
				if (cached) vecPair = cached;
				else needWorker = true;
			}

			if (vecPair) {
				const hits = this.scoreByEmbedding(vecPair.pos, vecPair.neg, emb, idx.thresholds);
				const near = this.nearestWords(vecPair.pos, emb, idx, 6);
				for (const w of near) suggestedSet.add(w);
				for (const h of hits.slice(0, 80)) {
					const entryWords = idx.medalWords[h.medalIdx] || [];
					const matchedNear = near.filter((w) => entryWords.includes(w)).map((w) => idx.words[w]);
					const strength = (h.sim - idx.thresholds.cos) * 1800 + h.margin * 600;
					upsertMedal(h.medalIdx, 530 + strength, 'visual', h.photoIdx, matchedNear.slice(0, 2));
				}
			}
		}

		if (needWorker) {
			const w = this.getWorker();
			if (w) {
				if (this.pendingQuery?.q !== q) {
					const id = ++this.workerMsgId;
					this.pendingQuery = { q, id };
					w.postMessage({ id, query: q });
				}
				note = this.workerModelLoading
					? `Loading visual search model${this.workerProgress !== null ? ` (${this.workerProgress}%)` : ''}…`
					: 'Searching image embeddings…';
			}
		} else if (namesPending) {
			note = 'Looking up names…';
		} else if (this.workerError && !exactWords.length) {
			note = this.workerError;
		}

		const results =[...byRange.values()].sort((a, b) => b.score - a.score || b.b - b.a - (a.b - a.a)).slice(0, limit);
		const suggestedWords = [
			...exactWords.map((w) => ({ word: idx.words[w], hit: true })),
			...[...suggestedSet]
				.filter((w) => !exactWords.includes(w))
				.slice(0, 10)
				.map((w) => ({ word: idx.words[w], hit: false })),
		];
		return {
			results,
			suggestedWords,
			loadingModel: this.workerModelLoading && needWorker,
			progress: this.workerProgress,
			note,
		};
	}
}
