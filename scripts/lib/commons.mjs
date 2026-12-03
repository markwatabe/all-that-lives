// Minimal Wikimedia Commons / Wikidata client used to find and licence-check images.
//
// Wikimedia asks scripts to say who runs them (https://w.wiki/4wJS): those that
// do are allowed 200 API requests a minute, anonymous ones 10. This one gives
// the site's address. Every call is serialized, paced and cached on disk.
// TOL_USER_AGENT replaces the whole header; TOL_USER_AGENT=anonymous sends no
// contact at all (and slows down to match).

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const ANONYMOUS = process.env.TOL_USER_AGENT === 'anonymous';
const UA = ANONYMOUS
	? 'AllLivingThings/0.1 (static visualization build script)'
	: process.env.TOL_USER_AGENT || 'AllLivingThings/1.0 (https://markwatabe.onrender.com/)';
const API_INTERVAL_MS = ANONYMOUS ? 6400 : 400;
const COMMONS = 'https://commons.wikimedia.org/w/api.php';
const WIKIDATA_SPARQL = 'https://query.wikidata.org/sparql';

export const CACHE_DIR = new URL('../.cache/', import.meta.url).pathname;
mkdirSync(join(CACHE_DIR, 'api'), { recursive: true });
mkdirSync(join(CACHE_DIR, 'img'), { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hash = (s) => createHash('sha1').update(s).digest('hex');

/** One-at-a-time queue with a minimum gap between calls. */
function limiter(intervalMs) {
	let chain = Promise.resolve();
	let last = 0;
	return (fn) => {
		const run = chain.then(async () => {
			const wait = last + intervalMs - Date.now();
			if (wait > 0) await sleep(wait);
			try {
				return await fn();
			} finally {
				last = Date.now();
			}
		});
		chain = run.catch(() => {});
		return run;
	};
}

const apiLimit = limiter(API_INTERVAL_MS);
const sparqlLimit = limiter(1500);
const uploadLimit = limiter(ANONYMOUS ? 500 : 150);

async function fetchRetry(url, init = {}, tries = 8) {
	let lastErr;
	for (let i = 0; i < tries; i++) {
		try {
			const res = await fetch(url, { ...init, headers: { 'User-Agent': UA, ...(init.headers || {}) } });
			if (res.status === 429 || res.status >= 500) {
				const retryAfter = Number(res.headers.get('retry-after'));
				const wait = (retryAfter > 0 ? retryAfter + 2 : 6 * (i + 1)) * 1000;
				process.stderr.write(`  [${res.status}] waiting ${Math.round(wait / 1000)}s\n`);
				await sleep(wait);
				lastErr = new Error(`HTTP ${res.status} for ${url}`);
				continue;
			}
			if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status} for ${url}`), { fatal: true });
			return res;
		} catch (err) {
			if (err.fatal) throw err;
			lastErr = err;
			await sleep(2000 * (i + 1));
		}
	}
	throw lastErr;
}

async function cachedJson(key, producer) {
	const file = join(CACHE_DIR, 'api', hash(key) + '.json');
	if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'));
	const value = await producer();
	writeFileSync(file, JSON.stringify(value));
	return value;
}

/** The English Wikipedia's API, paced and cached like the rest. */
export async function wikipediaApi(params) {
	const qs = new URLSearchParams({ format: 'json', formatversion: '2', ...params });
	const url = `https://en.wikipedia.org/w/api.php?${qs}`;
	return cachedJson(url, () => apiLimit(async () => (await fetchRetry(url)).json()));
}

export async function commonsApi(params) {
	const qs = new URLSearchParams({ format: 'json', formatversion: '2', ...params });
	const url = `${COMMONS}?${qs}`;
	return cachedJson(url, () => apiLimit(async () => (await fetchRetry(url)).json()));
}

const stripHtml = (s) =>
	(s || '')
		.replace(/<[^>]*>/g, '')
		.replace(/&amp;/g, '&')
		.replace(/&quot;/g, '"')
		.replace(/&#0?39;/g, "'")
		.replace(/&nbsp;/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();

const II_PARAMS = {
	prop: 'imageinfo',
	iiprop: 'url|size|mime|extmetadata',
	iiextmetadatafilter:
		'LicenseShortName|License|LicenseUrl|Artist|Credit|AttributionRequired|Assessments|Restrictions',
};

function toInfo(page) {
	const ii = page.imageinfo?.[0];
	if (!ii) return null;
	const md = ii.extmetadata || {};
	return {
		title: page.title,
		width: ii.width,
		height: ii.height,
		mime: ii.mime,
		url: ii.url,
		thumb: ii.thumburl,
		page: ii.descriptionurl,
		license: stripHtml(md.LicenseShortName?.value),
		licenseUrl: md.LicenseUrl?.value || '',
		artist: stripHtml(md.Artist?.value),
		credit: stripHtml(md.Credit?.value),
		assessments: md.Assessments?.value || '',
		restrictions: md.Restrictions?.value || '',
	};
}

/**
 * Full-text file search that returns licence metadata in the same request.
 * @returns {Promise<ReturnType<typeof toInfo>[]>} results in relevance order
 */
export async function searchFiles(query, limit = 20, thumbWidth = 330) {
	const data = await commonsApi({
		action: 'query',
		generator: 'search',
		gsrsearch: query,
		gsrnamespace: '6',
		gsrlimit: String(limit),
		iiurlwidth: String(thumbWidth),
		...II_PARAMS,
	});
	return (data.query?.pages || [])
		.sort((a, b) => a.index - b.index)
		.map(toInfo)
		.filter(Boolean);
}

/** Size, thumbnail URL and licence metadata for a batch of "File:..." titles. */
export async function imageInfo(titles, thumbWidth = 330) {
	const out = new Map();
	const unique = [...new Set(titles)];
	for (let i = 0; i < unique.length; i += 50) {
		const batch = unique.slice(i, i + 50);
		const data = await commonsApi({
			action: 'query',
			titles: batch.join('|'),
			iiurlwidth: String(thumbWidth),
			...II_PARAMS,
		});
		const from = new Map();
		for (const x of data.query?.normalized || []) from.set(x.to, x.from);
		for (const page of data.query?.pages || []) {
			const info = toInfo(page);
			if (!info) continue;
			out.set(page.title, info);
			if (from.has(page.title)) out.set(from.get(page.title), info);
		}
	}
	return out;
}

/**
 * Who first uploaded each file. Older Commons uploads often carry no
 * machine-readable author; the original uploader is then the name to credit.
 * @param {string[]} titles "File:…" titles
 * @returns {Promise<Map<string, string>>}
 */
export async function originalUploaders(titles) {
	const out = new Map();
	const unique = [...new Set(titles)];
	for (let i = 0; i < unique.length; i += 50) {
		const data = await commonsApi({
			action: 'query',
			prop: 'imageinfo',
			iiprop: 'user|timestamp',
			iilimit: '50', // per file, newest first: the last entry is the first upload
			titles: unique.slice(i, i + 50).join('|'),
		});
		const from = new Map();
		for (const x of data.query?.normalized || []) from.set(x.to, x.from);
		for (const page of data.query?.pages || []) {
			const first = page.imageinfo?.at(-1);
			if (!first?.user) continue;
			out.set(page.title, first.user);
			if (from.has(page.title)) out.set(from.get(page.title), first.user);
		}
	}
	return out;
}

/**
 * Licences we accept: public domain, licences that ask only for credit, and the
 * Creative Commons family except its "no derivatives" members (every photo
 * here is cropped). Non-commercial licences are fine: the site is not commercial.
 */
export function licenseOk(info) {
	const l = (info.license || '').toLowerCase().trim();
	if (/\bnd\b/.test(l)) return false;
	return /^(cc0|cc by(-nc)?(-sa)? \d|cc by(-nc)?-sa|public domain|pdm|pd\b|no restrictions|attribution$|copyrighted free use)/.test(l);
}

/** Wikimedia only serves a fixed set of thumbnail widths; pick the smallest that fits. */
const STANDARD_WIDTHS = [120, 250, 330, 500, 960, 1280, 1920, 3840];
export function thumbUrl(info, minWidth) {
	const width = STANDARD_WIDTHS.find((w) => w >= minWidth) || 3840;
	if (!info.thumb || info.width <= width) return info.url;
	// The size is in the last path segment, sometimes behind a prefix ("lossy-page1-" for TIFFs).
	return info.thumb.replace(/\/((?:lossy-)?(?:page\d+-)?)\d+px-([^/]*)$/, `/$1${width}px-$2`);
}

const extOf = (name) => (name.split('?')[0].match(/\.([a-z0-9]{2,5})$/i)?.[1] || 'bin').toLowerCase();

/**
 * Where Wikimedia serves a rendition of a Commons file, worked out from the
 * file name alone (the path is keyed on the MD5 of the name). Lets thumbnails
 * be fetched without spending an API call on each one.
 */
export function guessThumbUrl(title, width) {
	const name = title.replace(/^File:/, '').replaceAll(' ', '_');
	const h = createHash('md5').update(name).digest('hex');
	const enc = encodeURIComponent(name);
	const ext = extOf(name);
	const base = `https://upload.wikimedia.org/wikipedia/commons`;
	const suffix = ext === 'tif' || ext === 'tiff' ? `lossy-page1-${width}px-${enc}.jpg` : `${width}px-${enc}`;
	return {
		thumb: `${base}/thumb/${h[0]}/${h.slice(0, 2)}/${enc}/${suffix}`,
		original: `${base}/${h[0]}/${h.slice(0, 2)}/${enc}`,
	};
}

/** Where a rendition of a Commons file sits in the cache, whether or not it has been fetched yet. */
export function renditionPath(title, minWidth) {
	const width = STANDARD_WIDTHS.find((w) => w >= minWidth) || 3840;
	return join(CACHE_DIR, 'img', `${hash(`${title}@${width}`)}.${extOf(title) === 'png' ? 'png' : 'jpg'}`);
}

/**
 * Downloads a rendition of a Commons file (cached by file title and width, so
 * it does not matter which URL it was first fetched from).
 * @param {string} title  "File:…"
 * @param {number} minWidth
 * @param {object} [info] imageInfo record, if we have one
 */
export async function fetchRendition(title, minWidth, info) {
	const width = STANDARD_WIDTHS.find((w) => w >= minWidth) || 3840;
	const file = renditionPath(title, minWidth);
	if (existsSync(file)) return file;
	const guess = guessThumbUrl(title, width);
	const urls = info ? [thumbUrl(info, width)] : [guess.thumb, guess.original];
	let lastErr;
	for (const url of urls) {
		try {
			await uploadLimit(async () => {
				const res = await fetchRetry(url);
				writeFileSync(file, Buffer.from(await res.arrayBuffer()));
			});
			return file;
		} catch (err) {
			lastErr = err; // a file narrower than the rendition has no thumbnail: fall through to the original
		}
	}
	throw lastErr;
}

/**
 * Looks up Wikidata items by Open Tree taxonomy id (property P9157).
 *
 * The inner SELECT makes the query service find the items first and only then
 * fetch their details; written flat, the same query took 30 to 40 seconds a
 * batch instead of 2, and the service allows a client only 60 seconds of work
 * a minute.
 *
 * @param {number[]} otts
 * @returns {Promise<Map<number, {item: string, label: string, image?: string, common?: string}>>}
 */
export async function wikidataByOtt(otts, onProgress) {
	const out = new Map();
	for (let i = 0; i < otts.length; i += 150) {
		const batch = otts.slice(i, i + 150);
		const query = `SELECT ?ott ?item ?itemLabel ?img ?common WHERE {
  { SELECT ?ott ?item WHERE { VALUES ?ott { ${batch.map((o) => `"${o}"`).join(' ')} } ?item wdt:P9157 ?ott. } }
  OPTIONAL { ?item wdt:P18 ?img }
  OPTIONAL { ?item wdt:P1843 ?common. FILTER(LANG(?common) = "en") }
  OPTIONAL { ?item rdfs:label ?itemLabel. FILTER(LANG(?itemLabel) = "en") }
}`;
		const data = await cachedJson('sparql:' + query, () =>
			sparqlLimit(async () => {
				const res = await fetchRetry(`${WIKIDATA_SPARQL}?${new URLSearchParams({ query, format: 'json' })}`, {
					headers: { Accept: 'application/sparql-results+json' },
				});
				return res.json();
			}),
		);
		for (const b of data.results.bindings) {
			const ott = Number(b.ott.value);
			const rec = out.get(ott) || { item: b.item.value.split('/').pop(), label: b.itemLabel?.value || '' };
			if (b.img) {
				const title = 'File:' + decodeURIComponent(b.img.value.split('/Special:FilePath/')[1]).replaceAll('_', ' ');
				if (!rec.images) rec.images = [];
				if (rec.images.length < 4 && !rec.images.includes(title)) rec.images.push(title);
				if (!rec.image) rec.image = rec.images[0];
			}
			if (b.common && !rec.common) rec.common = b.common.value;
			out.set(ott, rec);
		}
		onProgress?.(Math.min(i + 150, otts.length), otts.length);
	}
	return out;
}
