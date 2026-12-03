// Step 3b of the pipeline: compute CLIP ViT-B/16 embeddings for every photo
// (cover + secondary photos) of every pictured taxon, calibrate thresholds so
// visual traits like "claw" and "eyeball" are indexed only when visually present,
// compute each entry's superset of words and embeddings across its photos, and
// write cached embeddings for build-atlas.mjs.
//
//   node --max-old-space-size=8192 scripts/embed-images.mjs [--recalibrate]

import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { AutoProcessor, AutoTokenizer, CLIPTextModelWithProjection, CLIPVisionModelWithProjection, RawImage } from '@huggingface/transformers';
import { CACHE_DIR, renditionPath } from './lib/commons.mjs';
import { IMG_DIR } from './lib/paths.mjs';
import { SYNONYMS, VISUAL_WORDS } from './lib/visual-words.mjs';

const MODEL_ID = 'Xenova/clip-vit-base-patch16';
const DIM = 512;
const BATCH_SIZE = 16;

// Calibrated thresholds for visual-presence word indexing:
// Require raw cosine similarity, corpus z-score, AND baseline contrastive margin.
const TAU_COS = Number(process.env.TOL_TAU_COS || 0.265);
const TAU_Z = Number(process.env.TOL_TAU_Z || 2.35);
const TAU_MARGIN = Number(process.env.TOL_TAU_MARGIN || 0.022);
const MAX_WORDS_PER_IMAGE = 24;

// Live single-prompt query thresholds (aligned with "a photograph clearly showing <q>" vs neutral organism baseline)
const QUERY_TAU_COS = Number(process.env.TOL_QUERY_COS || 0.275);
const QUERY_TAU_MARGIN = Number(process.env.TOL_QUERY_MARGIN || 0.020);
const QUERY_TAU_Z = Number(process.env.TOL_QUERY_Z || 2.35);

const ROOT = new URL('../', import.meta.url).pathname;
const MANIFEST_PATH = join(ROOT, 'scripts/images.json');
const EMBED_CACHE_PATH = join(CACHE_DIR, 'clip-b16-img-embeds.json');
const OUT_META_PATH = join(CACHE_DIR, 'search-embeddings.json');
const OUT_BIN_PATH = join(CACHE_DIR, 'search-embeddings.bin');
mkdirSync(CACHE_DIR, { recursive: true });

const slug = (key) => key.toLowerCase().replace(/[^a-z0-9]+/g, '-');
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

function l2norm(vec) {
	let ss = 0;
	for (let i = 0; i < vec.length; i++) ss += vec[i] * vec[i];
	const inv = 1 / (Math.sqrt(ss) || 1);
	const out = new Float32Array(vec.length);
	for (let i = 0; i < vec.length; i++) out[i] = vec[i] * inv;
	return out;
}

function quantizeInt8(vec) {
	const out = new Int8Array(vec.length);
	for (let i = 0; i < vec.length; i++) {
		out[i] = clamp(Math.round(vec[i] * 127), -127, 127);
	}
	return out;
}

function dot(a, b) {
	let s = 0;
	for (let i = 0; i < a.length; i++) s += a[i] * b[i];
	return s;
}

function encodeFloat32Base64(arr) {
	return Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength).toString('base64');
}

function decodeFloat32Base64(b64) {
	const buf = Buffer.from(b64, 'base64');
	return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
}

async function readForClip(file) {
	// Normalize orientation, flatten transparency, and ensure 3-channel RGB so
	// CLIP's processor gets consistent inputs regardless of source image format.
	const { data, info } = await sharp(file, { failOn: 'none' })
		.rotate()
		.resize({ width: 224, height: 224, fit: 'outside', withoutEnlargement: true })
		.flatten({ background: '#10141d' })
		.removeAlpha()
		.raw()
		.toBuffer({ resolveWithObject: true });
	return new RawImage(new Uint8ClampedArray(data), info.width, info.height, 3);
}

const t0 = Date.now();
const log = (msg) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);

const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
const entries = Object.entries(manifest.images);

// 1. Collect all embeddable image records across all pictured entries.
// For collage groups, never embed the synthetic rosette; instead embed their
// own organism photo (`more[0]`, subIdx=1) and any additional photos (`subIdx=2..`).
const records = [];
for (const [key, im] of entries) {
	if (im.hero) {
		const s = slug(key);
		if (!im.collage) {
			const file = join(IMG_DIR, 'hero', `${s}.webp`);
			if (existsSync(file)) {
				records.push({ key, subIdx: 0, file, title: im.credit?.title || key, manual: true, moreIdx: -1, collage: false });
			}
		}
		for (let i = 0; i < (im.more?.length || 0); i++) {
			const sub = im.more[i];
			const file = join(IMG_DIR, sub.local);
			if (existsSync(file)) {
				records.push({ key, subIdx: i + 1, file, title: sub.credit?.title || key, manual: !!sub.manual, moreIdx: i, collage: !!im.collage });
			}
		}
	} else if (im.tile) {
		const ott = key.slice(3);
		const src0 = im.credit?.title ? renditionPath(im.credit.title, 330) : '';
		const tile0 = join(IMG_DIR, 't', `${ott}.webp`);
		const file0 = src0 && existsSync(src0) ? src0 : tile0;
		if (existsSync(file0)) {
			records.push({ key, subIdx: 0, file: file0, title: im.credit?.title || key, manual: true, moreIdx: -1, collage: false });
		}
		for (let i = 0; i < (im.more?.length || 0); i++) {
			const sub = im.more[i];
			const src = sub.credit?.title ? renditionPath(sub.credit.title, 330) : '';
			const tile = join(IMG_DIR, sub.local);
			const file = src && existsSync(src) ? src : tile;
			if (existsSync(file)) {
				records.push({ key, subIdx: i + 1, file, title: sub.credit?.title || key, manual: true, moreIdx: i, collage: false });
			}
		}
	}
}
log(`collected ${records.length} images across ${entries.length} pictured entries`);

// 2. Load cached image embeddings and compute any missing ones
const imgCache = existsSync(EMBED_CACHE_PATH) ? JSON.parse(readFileSync(EMBED_CACHE_PATH, 'utf8')) : {};
const cacheKeyOf = (rec) => {
	const st = statSync(rec.file);
	return `${rec.file}|${st.size}|${Math.trunc(st.mtimeMs)}`;
};
const missing = [];
for (const rec of records) {
	rec.cacheKey = cacheKeyOf(rec);
	const cached = imgCache[rec.cacheKey];
	if (cached) rec.vec = decodeFloat32Base64(cached);
	else missing.push(rec);
}
log(`cache hit: ${records.length - missing.length}/${records.length} images; computing ${missing.length}`);

let tokenizer = null;
let textModel = null;
async function loadText() {
	if (!tokenizer || !textModel) {
		[tokenizer, textModel] = await Promise.all([
			AutoTokenizer.from_pretrained(MODEL_ID),
			CLIPTextModelWithProjection.from_pretrained(MODEL_ID, { dtype: 'q8' }),
		]);
	}
}

if (missing.length) {
	const [processor, visionModel] = await Promise.all([
		AutoProcessor.from_pretrained(MODEL_ID),
		CLIPVisionModelWithProjection.from_pretrained(MODEL_ID, { dtype: 'fp32' }),
	]);
	log('vision model loaded');
	let processed = 0;
	for (let i = 0; i < missing.length; i += BATCH_SIZE) {
		const batch = missing.slice(i, i + BATCH_SIZE);
		const rawImgs = [];
		const validBatch = [];
		for (const rec of batch) {
			try {
				rawImgs.push(await readForClip(rec.file));
				validBatch.push(rec);
			} catch (err) {
				console.warn(`  skip unreadable ${rec.file}: ${err.message}`);
			}
		}
		if (validBatch.length) {
			const inputs = await processor(rawImgs);
			const out = await visionModel(inputs);
			const data = out.image_embeds.data;
			for (let j = 0; j < validBatch.length; j++) {
				const vec = l2norm(data.subarray(j * DIM, (j + 1) * DIM));
				validBatch[j].vec = vec;
				imgCache[validBatch[j].cacheKey] = encodeFloat32Base64(vec);
			}
		}
		processed += batch.length;
		if (processed % 512 === 0 || processed === missing.length) {
			writeFileSync(EMBED_CACHE_PATH, JSON.stringify(imgCache));
			log(`  embedded ${processed}/${missing.length} images`);
		}
	}
}

// Filter to records that have a valid vector
let validRecords = records.filter((r) => r.vec);

// 3. Encode text helper
await loadText();
async function encodeTexts(texts) {
	const out = new Array(texts.length);
	for (let i = 0; i < texts.length; i += 64) {
		const slice = texts.slice(i, i + 64);
		const inputs = tokenizer(slice, { padding: true, truncation: true });
		const res = await textModel(inputs);
		for (let j = 0; j < slice.length; j++) {
			out[i + j] = l2norm(res.text_embeds.data.subarray(j * DIM, (j + 1) * DIM));
		}
	}
	return out;
}

// 4. Auto-vet non-manual curated secondary photos to remove off-topic search hits
{
	const candPath = join(CACHE_DIR, 'candidates.json');
	const candMeta = existsSync(candPath) ? JSON.parse(readFileSync(candPath, 'utf8')) : {};
	const orgVecs = await encodeTexts([
		'a wildlife photograph of a living organism, animal, plant, fungus, or microbe',
		'a biological photograph of a wild creature or plant',
	]);
	const orgVec = l2norm(orgVecs[0].map((v, i) => (v + orgVecs[1][i]) * 0.5));
	const junkVecs = await encodeTexts([
		'outer space astronomy nebula galaxy starfield',
		'cooked food meal served on a dish or plate',
		'building street architecture interior furniture',
		'scientific chart diagram map or printed page of text',
		'empty trap cage fishing gear',
		'rock band musician concert person performing on stage',
		'human portrait painting oil painting artwork illustration manuscript',
		'airplane aircraft boat ship bus train car vehicle',
		'desert landscape mountain sand dunes city street architecture',
	]);
	const coverByKey = new Map();
	for (const rec of validRecords) {
		if (rec.subIdx === 0) coverByKey.set(rec.key, rec.vec);
	}
	const keysToCheck = [...new Set(validRecords.filter((r) => !r.manual && r.moreIdx >= 0 && candMeta[r.key]?.label).map((r) => r.key))];
	const labelVecs = await encodeTexts(keysToCheck.map((k) => `a photograph of ${candMeta[k].label}`));
	const taxonVecByKey = new Map(keysToCheck.map((k, i) => [k, labelVecs[i]]));

	const dropped = [];
	const prunedByKey = new Map();
	for (const rec of validRecords) {
		if (rec.manual || rec.moreIdx < 0) continue;
		const sOrg = dot(rec.vec, orgVec);
		let sJunk = -Infinity;
		for (const jv of junkVecs) {
			const s = dot(rec.vec, jv);
			if (s > sJunk) sJunk = s;
		}
		let bad = sJunk > sOrg + 0.004;
		const coverVec = coverByKey.get(rec.key);
		if (!bad && coverVec) {
			const simCover = dot(rec.vec, coverVec);
			if (simCover < 0.52) bad = true;
			const tv = taxonVecByKey.get(rec.key);
			if (!bad && tv) {
				const sOwn = dot(rec.vec, tv);
				const sCovTax = dot(coverVec, tv);
				if (sOwn < sCovTax - 0.065 && sOwn < 0.235) bad = true;
			}
		}
		if (bad) {
			dropped.push(rec);
			if (!prunedByKey.has(rec.key)) prunedByKey.set(rec.key, new Set());
			prunedByKey.get(rec.key).add(rec.moreIdx);
		}
	}
	if (dropped.length) {
		log(`vetting dropped ${dropped.length} off-topic curated secondary photos:`);
		for (const d of dropped.slice(0, 20)) console.log(`  - ${d.key}: ${d.title}`);
		// Remove pruned photos from manifest.images and disk, and renumber remaining subIdx consistently
		for (const [key, badSet] of prunedByKey) {
			const im = manifest.images[key];
			if (!im?.more) continue;
			const kept = [];
			for (let i = 0; i < im.more.length; i++) {
				if (badSet.has(i)) {
					const p = join(IMG_DIR, im.more[i].local);
					if (existsSync(p)) rmSync(p);
				} else {
					kept.push(im.more[i]);
				}
			}
			if (kept.length) im.more = kept;
			else delete im.more;
		}
		writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, '\t') + '\n');
		// Drop rejected records and re-index subIdx only for entries with pruned images
		const dropSet = new Set(dropped);
		validRecords = validRecords.filter((r) => !dropSet.has(r));
		const nextIdx = new Map();
		for (const r of validRecords) {
			if (!prunedByKey.has(r.key)) continue;
			const cur = nextIdx.get(r.key) ?? (r.collage ? 1 : 0);
			r.subIdx = cur;
			nextIdx.set(r.key, cur + 1);
		}
	} else {
		log('vetting kept all secondary photos');
	}
}

const ANIMAL_ANATOMY = new Set([
	'eyeball', 'compound eye', 'beak', 'hooked beak', 'long bill', 'snout', 'trunk',
	'muzzle', 'nostrils', 'whiskers', 'fang', 'teeth', 'tusk', 'tongue', 'jaws',
	'mandibles', 'proboscis', 'ears', 'horns', 'antlers', 'crest', 'wattle', 'mane',
	'gills', 'claw', 'pincer', 'talon', 'paw', 'hoof', 'webbed feet', 'tentacle',
	'sucker', 'antenna', 'palps', 'tail', 'forked tail', 'fin', 'dorsal fin',
	'pectoral fin', 'flipper', 'wing', 'folded wing', 'translucent wing',
	'wing veins', 'halteres', 'stinger', 'ovipositor', 'feather', 'plumage', 'fur',
	'fleece', 'carapace', 'exoskeleton',
]);

// 5. Encode visual vocabulary words (pos prompts, single query prompts, neutral biological baseline)
// Note: avoid negated prompts like "no visible X" because CLIP's bag-of-words bias
// activates on the token X and suppresses real matches such as bird beaks and wings.
log(`encoding ${VISUAL_WORDS.length} visual words...`);
const posPrompts = VISUAL_WORDS.flatMap((w) => {
	if (w === 'eyeball') {
		return [
			'a close-up of an animal face showing a prominent eye',
			'a close-up photograph of a vertebrate or arthropod eye',
			'an animal head close-up clearly showing its eye',
		];
	}
	if (w === 'claw') {
		return [
			'a photograph clearly showing an animal claw or pincer',
			'a close-up photograph of a crab, lobster, scorpion, or bird claw',
			'detailed view of an animal claw',
		];
	}
	return [`a photograph clearly showing ${w}`, `a close-up photograph showing ${w}`, `detailed view of ${w}`];
});
const queryPrompts = VISUAL_WORDS.map((w) => {
	if (w === 'eyeball') return 'a close-up of an animal face showing a prominent eye';
	if (w === 'claw') return 'a photograph clearly showing an animal claw or pincer';
	return `a photograph clearly showing ${w}`;
});
const genericPrompts = [
	'a nature photograph of an organism',
	'a photograph of an animal, plant, fungus, or microbe',
	'a close-up photograph',
	'a photograph of an animal',
	'a photograph of a lichen, fungus, mushroom, or mold',
	'a microscope slide or microscopic spores',
];

const [posAll, queryAll, genAll] = await Promise.all([
	encodeTexts(posPrompts),
	encodeTexts(queryPrompts),
	encodeTexts(genericPrompts),
]);

const genericVec = l2norm(genAll[0].map((v, i) => (v + genAll[1][i] + genAll[2][i]) / 3));
const queryNegVec = genAll[0]; // matches search-worker.ts baseline: "a nature photograph of an organism"
const animalVec = genAll[3];
const nonAnimalVec = l2norm(genAll[4].map((v, i) => (v + genAll[5][i]) * 0.5));
const W = VISUAL_WORDS.length;
const posVecs = new Array(W);
for (let w = 0; w < W; w++) {
	const p0 = posAll[w * 3];
	const p1 = posAll[w * 3 + 1];
	const p2 = posAll[w * 3 + 2];
	posVecs[w] = l2norm(p0.map((v, i) => (v + p1[i] + p2[i]) / 3));
}

// 6. Score all valid images against all visual words and apply calibrated threshold
const N_IMG = validRecords.length;
const scores = new Float32Array(N_IMG * W);
const margins = new Float32Array(N_IMG * W);
const animalDiff = new Float32Array(N_IMG);
const wordMean = new Float64Array(W);
const wordStd = new Float64Array(W);

const genSims = new Float32Array(N_IMG);
for (let i = 0; i < N_IMG; i++) {
	const iv = validRecords[i].vec;
	genSims[i] = dot(iv, genericVec);
	animalDiff[i] = dot(iv, animalVec) - dot(iv, nonAnimalVec);
}

for (let w = 0; w < W; w++) {
	const pv = posVecs[w];
	let sum = 0;
	let sumSq = 0;
	for (let i = 0; i < N_IMG; i++) {
		const iv = validRecords[i].vec;
		const s = dot(iv, pv);
		scores[i * W + w] = s;
		margins[i * W + w] = s - genSims[i];
		sum += s;
		sumSq += s * s;
	}
	const mean = sum / N_IMG;
	const variance = Math.max(1e-8, sumSq / N_IMG - mean * mean);
	wordMean[w] = mean;
	wordStd[w] = Math.sqrt(variance);
}

// Per-image passing tags (capped at MAX_WORDS_PER_IMAGE)
const imageTags = new Array(N_IMG);
const wordHitCounts = new Uint32Array(W);
for (let i = 0; i < N_IMG; i++) {
	const passed = [];
	const base = i * W;
	const isAnimalImg = animalDiff[i] >= 0.02;
	for (let w = 0; w < W; w++) {
		if (ANIMAL_ANATOMY.has(VISUAL_WORDS[w]) && !isAnimalImg) continue;
		const s = scores[base + w];
		const m = margins[base + w];
		const z = (s - wordMean[w]) / wordStd[w];
		if (s >= TAU_COS && z >= TAU_Z && m >= TAU_MARGIN) {
			passed.push({ w, s, z, m, rank: (s - TAU_COS) + 0.015 * z + 0.5 * m });
		}
	}
	passed.sort((a, b) => b.rank - a.rank);
	const kept = passed.slice(0, MAX_WORDS_PER_IMAGE);
	imageTags[i] = kept;
	for (const t of kept) wordHitCounts[t.w]++;
}

// Filter active words (those with >= 1 match) and remap indices compactly
const activeWords = [];
const oldToNew = new Int32Array(W).fill(-1);
for (let w = 0; w < W; w++) {
	if (wordHitCounts[w] > 0) {
		oldToNew[w] = activeWords.length;
		activeWords.push(w);
	}
}
const WA = activeWords.length;
log(`calibrated threshold (cos>=${TAU_COS}, z>=${TAU_Z}, margin>=${TAU_MARGIN}): ${WA}/${W} active visual words`);

// 7. Compute per-entry SUPERSET across all photos of each entry
const entryOrder = [];
const entryMap = new Map();
for (let i = 0; i < N_IMG; i++) {
	const rec = validRecords[i];
	let e = entryMap.get(rec.key);
	if (!e) {
		e = { key: rec.key, subIndices: [], imgIndices: [], tagMap: new Map() };
		entryMap.set(rec.key, e);
		entryOrder.push(e);
	}
	e.subIndices.push(rec.subIdx);
	e.imgIndices.push(i);
	for (const t of imageTags[i]) {
		const wNew = oldToNew[t.w];
		if (wNew < 0) continue;
		const scoreU8 = clamp(Math.round(t.s * 255), 0, 255);
		const prev = e.tagMap.get(wNew);
		if (!prev || scoreU8 > prev.scoreU8) {
			e.tagMap.set(wNew, { wNew, scoreU8, s: t.s, photoIdx: rec.subIdx });
		}
	}
}

// Audit key diagnostic terms
const AUDIT = ['claw', 'eyeball', 'talon', 'pincer', 'beak', 'tentacle', 'shell', 'horns', 'wing', 'petal', 'mushroom', 'iridescent', 'stripes'];
console.log('\n── Visual Word Superset Audit ──');
for (const word of AUDIT) {
	const oldW = VISUAL_WORDS.indexOf(word);
	if (oldW < 0) continue;
	const newW = oldToNew[oldW];
	if (newW < 0) {
		console.log(`  ${word}: 0 matches`);
		continue;
	}
	const hits = [];
	let secondaryHits = 0;
	for (const e of entryOrder) {
		const hit = e.tagMap.get(newW);
		if (!hit) continue;
		if (hit.photoIdx > 0) secondaryHits++;
		const im = manifest.images[e.key];
		const label = im.label || e.key;
		hits.push({ key: e.key, label, s: hit.s, photoIdx: hit.photoIdx });
	}
	hits.sort((a, b) => b.s - a.s);
	const top = hits.slice(0, 5).map((h) => `${h.label}(${h.s.toFixed(3)}#${h.photoIdx})`).join(', ');
	const tail = hits.slice(-3).map((h) => `${h.label}(${h.s.toFixed(3)}#${h.photoIdx})`).join(', ');
	console.log(`  ${word}: ${hits.length} entries (${secondaryHits} via extra photos) | top: ${top} | tail: ${tail}`);
}
console.log('');

// 8. Export intermediate files for build-atlas.mjs
const activeWordStrings = activeWords.map((wOld) => VISUAL_WORDS[wOld]);
const activeWordSet = new Map(activeWordStrings.map((w, i) => [w, i]));
const activeSynonyms = {};
for (const [alias, target] of Object.entries(SYNONYMS)) {
	const idx = activeWordSet.get(target);
	if (idx !== undefined) activeSynonyms[alias] = idx;
}

const outEntries = {};
for (const e of entryOrder) {
	const tags = [...e.tagMap.values()]
		.sort((a, b) => b.scoreU8 - a.scoreU8)
		.map((t) => [t.wNew, t.scoreU8, t.photoIdx]);
	outEntries[e.key] = {
		photos: e.subIndices,
		tags,
	};
}

// Pack binary vectors in exact order:
//   wordQueryVecs: Int8(WA * DIM)
//   wordNegVecs:   Int8(WA * DIM)
//   imageVecs:     Int8(N_IMG * DIM)
const binBuf = Buffer.alloc(WA * DIM * 2 + N_IMG * DIM);
let off = 0;
for (let k = 0; k < WA; k++) {
	const q = quantizeInt8(queryAll[activeWords[k]]);
	Buffer.from(q.buffer).copy(binBuf, off);
	off += DIM;
}
const negQ = quantizeInt8(queryNegVec);
for (let k = 0; k < WA; k++) {
	Buffer.from(negQ.buffer).copy(binBuf, off);
	off += DIM;
}
for (let i = 0; i < N_IMG; i++) {
	const q = quantizeInt8(validRecords[i].vec);
	Buffer.from(q.buffer).copy(binBuf, off);
	off += DIM;
}

writeFileSync(OUT_BIN_PATH, binBuf);
writeFileSync(
	OUT_META_PATH,
	JSON.stringify({
		model: MODEL_ID,
		dim: DIM,
		words: activeWordStrings,
		synonyms: activeSynonyms,
		thresholds: {
			cos: QUERY_TAU_COS,
			margin: QUERY_TAU_MARGIN,
			z: QUERY_TAU_Z,
			indexCos: TAU_COS,
			indexZ: TAU_Z,
			indexMargin: TAU_MARGIN,
		},
		imageOrder: validRecords.map((r) => [r.key, r.subIdx]),
		entries: outEntries,
	}),
);
log(`wrote ${OUT_META_PATH} and ${OUT_BIN_PATH} (${(binBuf.length / 1048576).toFixed(2)} MB raw)`);
