// Hybrid taxonomic + visual-embedding search engine for All That Lives.
//
// Combines:
//   1. Taxonomic & common-name search across pictured clades, Wikidata English
//      names, all 213k named clades, and lazy-loaded binomial species chunks.
//   2. Pre-thresholded visual-word superset postings + fast prebaked word-vector
//      scoring across every entry's image superset.
//   3. Lazy Web Worker (Xenova/clip-vit-base-patch16 q8) for open-vocabulary
//      visual queries outside the prebaked vocabulary.

import { DATA, decodeEmbeddings, fetchBytes, fetchText, type Clades, type EmbeddingPack, type SearchIndex } from './data';

export interface SearchResult {
	a: number;
	b: number;
	label: string;
	sci: string | null;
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
}

const STOP_WORDS = new Set(['a', 'an', 'the', 'with', 'and', 'or', 'of', 'in', 'on', 'by', 'to', 'showing', 'visible', 'photo', 'photograph', 'image']);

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
	private wordMap = new Map<string, number>();
	private cladesLc: string[] | null = null;
	private cladesRef: Clades | null = null;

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
				this.wordMap = new Map(idx.words.map((w, i) => [w.toLowerCase(), i]));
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
		) => {
			const m = idx.medals[mIdx];
			const rKey = `${m[1]}:${m[2]}`;
			const existing = byRange.get(rKey);
			const supersetWords = (idx.medalWords[mIdx] || []).map((w) => idx.words[w]).filter(Boolean);
			const mergedMatched = existing ? [...new Set([...existing.matchedWords, ...matchedWords])] : [...matchedWords];
			const exposed = [...mergedMatched, ...supersetWords.filter((w) => !mergedMatched.includes(w))].slice(0, 6);
			if (!existing) {
				byRange.set(rKey, {
					a: m[1],
					b: m[1] + m[2],
					label: m[3] || m[4] || m[0],
					sci: m[3] ? m[4] : null,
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
		const cladePrefixCandidates: number[] = [];
		if (clades && q.length >= 2) {
			if (this.cladesRef !== clades) {
				this.cladesRef = clades;
				this.cladesLc = clades.names.map((n) => n.toLowerCase());
			}
			const namesLc = this.cladesLc!;
			const tokens = q.split(' ');
			const firstTok = tokens[0];
			// When query matches a visual word ("claw", "eyeball"), avoid letting obscure Latin prefix clades bury real visual results
			const prefixBase = isVisualQuery ? 410 : 690;
			let cladeHits = 0;
			for (let i = 0; i < clades.count; i++) {
				const nm = namesLc[i];
				if (!nm) continue;
				if (tokens.length >= 2 && firstTok.length >= 3 && nm.startsWith(firstTok) && (!unnamed || !unnamed[i]) && clades.tips[i] <= 32768) {
					if (cladePrefixCandidates.length < 16) cladePrefixCandidates.push(i);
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

		// 4. Binomial leaf species lookup (e.g. "Homo sapiens", "Panthera leo", "Amanita muscaria")
		if (clades && q.includes(' ') && cladePrefixCandidates.length > 0) {
			cladePrefixCandidates.sort((a, b) => (this.cladesLc![a] === q.split(' ')[0] ? -1 : 1) || clades.tips[a] - clades.tips[b]);
			const loaded = await Promise.all(cladePrefixCandidates.slice(0, 4).map((cid) => this.deps.loadSpeciesRange(clades.start[cid], clades.tips[cid])));
			let spHits = 0;
			for (const list of loaded) {
				for (const item of list) {
					const lc = item.name.toLowerCase();
					let s = 0;
					if (lc === q) s = 1020;
					else if (lc.startsWith(q)) s = 790;
					else if (lc.includes(q)) s = 540;
					if (s > 0) {
						if (s >= 920) hasExactTaxonMatch = true;
						const rKey = `${item.rank}:1`;
						if (!byRange.has(rKey)) {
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

		// 5. Pre-thresholded visual word superset postings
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

		// 6. Real-time vector superset scan:
		//    - Instant when query maps to prebaked vocabulary vectors (single or multi-word)
		//    - Open-vocabulary via Web Worker when query contains words outside vocabulary
		let note: string | null = null;
		let needWorker = false;
		if (emb) {
			let vecPair: { pos: Float32Array; neg: Float32Array } | null = null;
			if (fullPhraseWords && fullPhraseWords.length > 1) {
				vecPair = this.composeWordVecs(fullPhraseWords, emb);
			} else if (fullPhraseWords && fullPhraseWords.length === 1) {
				const w = fullPhraseWords[0];
				if (!(idx.postings[w]?.length)) vecPair = this.composeWordVecs([w], emb);
			} else if (q.length >= 3 && !hasExactTaxonMatch) {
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
		} else if (this.workerError && !exactWords.length) {
			note = this.workerError;
		}

		const results = [...byRange.values()].sort((a, b) => b.score - a.score || b.b - b.a - (a.b - a.a)).slice(0, limit);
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
