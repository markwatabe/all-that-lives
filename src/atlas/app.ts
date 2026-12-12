// All That Lives: a WebGL map of every species in the Open Tree of Life.
//
// Each species is one hexagonal cell; cells follow a space-filling curve in
// tree order, so every clade is a contiguous territory. The largest divisions
// are continents, with water between them, standing in a row from the simplest
// life in the west to the most complex in the east. The regions and the
// largest continents are named on the map; photos mark everything inside them.

import { taxonLookup } from './taxon-id';
import { speciesNames } from './species';
import { Camera, type Box, type View } from './camera';
import {
	BASE,
	cladeAt,
	DATA,
	decodeClades,
	ERA,
	fetchBytes,
	fetchJson,
	fetchText,
	type Clades,
	type Credit,
	type Medallion,
	type Meta,
} from './data';
import { edgeDip, edgeStyles, edgeWaves, MAX_LEVEL, PROFILE_SIZE, shadowReach, webProfile, type EdgeStyle } from './edge';
import { LAYERS, layersParam, readLayers, type LayerId } from './layers';
import { loadRelations, type RelationsStore, type SelectionPartner } from './relations';
import { AtlasSearch, type SearchResult } from './search';
import { COPY_FS, HEX_PIN_FS, HEX_PIN_VS, LINK_FS, LINK_VS, MAP_FS, MEDAL_FS, MEDAL_VS, QUAD_VS, REL_FS, REL_VS, SEL_REL_FS, SEL_REL_VS } from './shaders';
import { discCap } from './shared/discs.js';
import { decodeAge, ERAS } from './shared/eras.js';
import { cladeTimeText, decodeAges, speciesTime, speciesTimeText, type SpeciesTime } from './time';
import { prepareMap } from './map-loader';
import { SQRT3_2 } from './shared/gosper.js';

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const smoothstep = (a: number, b: number, v: number) => {
	const t = clamp((v - a) / (b - a), 0, 1);
	return t * t * (3 - 2 * t);
};
const fmt = new Intl.NumberFormat('en-US');

/** An external link, or plain text when the address (which comes from photo metadata) is not a web URL. */
function extLink(href: string | undefined, text: string): HTMLAnchorElement | string {
	if (!href || !/^https?:\/\//i.test(href)) return text;
	const a = document.createElement('a');
	a.href = href;
	a.target = '_blank';
	a.rel = 'noopener';
	a.textContent = text;
	return a;
}
const slug = (key: string) => key.toLowerCase().replace(/[^a-z0-9]+/g, '-');

// ───────────────────────── WebGL helpers ─────────────────────────

function compile(gl: WebGL2RenderingContext, type: number, src: string) {
	const sh = gl.createShader(type)!;
	gl.shaderSource(sh, src);
	gl.compileShader(sh);
	if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
		throw new Error('Shader compile failed: ' + gl.getShaderInfoLog(sh));
	}
	return sh;
}

function link(gl: WebGL2RenderingContext, vs: string, fs: string) {
	const p = gl.createProgram()!;
	gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, vs));
	gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, fs));
	gl.linkProgram(p);
	if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('Program link failed: ' + gl.getProgramInfoLog(p));
	return p;
}

function uniforms<T extends string>(gl: WebGL2RenderingContext, p: WebGLProgram, names: T[]) {
	const out = {} as Record<T, WebGLUniformLocation | null>;
	for (const n of names) out[n] = gl.getUniformLocation(p, n);
	return out;
}

// ───────────────────────── small geometry helpers (label placement) ─────────────────────────

interface Rect {
	x0: number;
	y0: number;
	x1: number;
	y1: number;
}

const rectsMeet = (a: Rect, b: Rect, pad = 0) => a.x0 - pad < b.x1 && a.x1 + pad > b.x0 && a.y0 - pad < b.y1 && a.y1 + pad > b.y0;

function segmentHitsCircle(x0: number, y0: number, x1: number, y1: number, cx: number, cy: number, r: number) {
	const dx = x1 - x0;
	const dy = y1 - y0;
	const len2 = dx * dx + dy * dy || 1;
	const t = clamp(((cx - x0) * dx + (cy - y0) * dy) / len2, 0, 1);
	const px = x0 + t * dx - cx;
	const py = y0 + t * dy - cy;
	return px * px + py * py < r * r;
}

function segmentsCross(a: number[], b: number[]) {
	const side = (px: number, py: number, qx: number, qy: number, rx: number, ry: number) => (qx - px) * (ry - py) - (qy - py) * (rx - px);
	const d1 = side(b[0], b[1], b[2], b[3], a[0], a[1]);
	const d2 = side(b[0], b[1], b[2], b[3], a[2], a[3]);
	const d3 = side(a[0], a[1], a[2], a[3], b[0], b[1]);
	const d4 = side(a[0], a[1], a[2], a[3], b[2], b[3]);
	return d1 * d2 < 0 && d3 * d4 < 0;
}

function segmentHitsRect(s: number[], r: Rect) {
	const inside = (x: number, y: number) => x > r.x0 && x < r.x1 && y > r.y0 && y < r.y1;
	if (inside(s[0], s[1]) || inside(s[2], s[3])) return true;
	return (
		segmentsCross(s, [r.x0, r.y0, r.x1, r.y0]) ||
		segmentsCross(s, [r.x1, r.y0, r.x1, r.y1]) ||
		segmentsCross(s, [r.x1, r.y1, r.x0, r.y1]) ||
		segmentsCross(s, [r.x0, r.y1, r.x0, r.y0])
	);
}

// ───────────────────────── types ─────────────────────────

interface Medal {
	m: Medallion;
	/** largest on-screen radius on a full-size screen, in CSS pixels */
	cap: number;
	/**
	 * How many other photo groups contain this one, and what follows from it
	 * (see edge.ts): the ripples round the photo's edge, how far they dip in,
	 * and how far its shadow reaches, in CSS pixels.
	 */
	depth: number;
	waves: number;
	dip: number;
	reach: number;
	/**
	 * The web of photos: the nearest group around this one that has a photo on
	 * the map (none for the outermost), the groups this one is that for, and
	 * which way the parent's photo lies from this one, in radians.
	 */
	parent: Medal | null;
	kids: Medal[];
	up: number;
	/** half the stretch of its parent's edge that its line has to itself, in radians, as last laid out: little, where the parent has a crowd of children that way */
	room: number;
	/** eases to 1 once the zoom reaches the level at which the photo appears, whether or not it is on screen */
	live: number;
	/** eases to 1 while the line up to its parent is one of those that lead down to the selection */
	lit: number;
	/** this photo's row in the texture of web-style outlines, and a fingerprint of the lines last laid out there */
	row: number;
	stamp: number;
	alpha: number;
	hover: number;
	/** eases to 1 while this group is the selection */
	sel: number;
	/** eases to 1 while something is selected and this photo is not on its path */
	desat: number;
	/** 0 = plain disc, 1 = photo; eases in when the texture arrives */
	photo: number;
	sx: number;
	sy: number;
	rpx: number;
	tint: [number, number, number];
}

interface Target {
	/** species interval [a, b) in map order */
	a: number;
	b: number;
	label: string;
	sci: string | null;
	medal: Medal | null;
	species: boolean;
	box: Box | null;
}

interface Tex {
	tex: WebGLTexture;
	bytes: number;
	used: number;
}
type Slot = Tex | 'loading' | 'failed';

/** One of the names written on the map. */
interface Callout {
	md: Medal;
	el: HTMLButtonElement;
	/** heading rank by nesting among named areas: 1 = region, 2 = continent, 3 = clade, 4 = sub-clade */
	level: number;
	/** bottom spanning label tier: 0 = none, 1 = region row, 2 = continent row above its region */
	span: number;
	/** a continent that is named and not pictured: its line runs to its coast */
	land: boolean;
	/** size of the name, in CSS pixels */
	w: number;
	h: number;
	/** whether it has a place (an area's name with no room on this screen is left out) */
	set: boolean;
	/** an area's name: the far end of its line, out in the water (cells), and the corner of the name from there (CSS pixels) */
	px: number;
	py: number;
	ox: number;
	oy: number;
	/** where its line starts: the middle of the area's photo or, for a continent that has none, a point of its coast (cells) */
	ax: number;
	ay: number;
	/** how long that line was at the opening view, in CSS pixels */
	reach: number;
	/** the name's box on screen as last drawn, for pointing at it */
	box: Rect | null;
	/** what it is drawn with besides: a line and a dot, or a region's rule (a tick and a length each side of the name) */
	marks: SVGElement[];
	/** the transform last written to it */
	at: string;
}

/** What Wikipedia has on a name: used for species, which have no photo of their own here. */
interface WikiHit {
	query: string;
	title: string | null;
	thumb: string | null;
	page: string | null;
	more: { src: string; alt: string }[];
}

// ───────────────────────── the app ─────────────────────────

export async function startAtlas(root: HTMLElement) {
	const canvas = root.querySelector<HTMLCanvasElement>('canvas')!;
	const tip = root.querySelector<HTMLElement>('.tip')!;
	const trail = root.querySelector<HTMLElement>('.trail')!;
	const path = root.querySelector<HTMLElement>('.path')!;
	const card = root.querySelector<HTMLElement>('.card')!;
	const callouts = root.querySelector<HTMLElement>('.callouts')!;
	const leaders = root.querySelector<SVGSVGElement>('.callouts svg')!;
	const panel = root.querySelector<HTMLElement>('.panel')!;
	const changelogBtn = root.querySelector<HTMLButtonElement>('.changelog-btn')!;
	const changelogBackdrop = root.querySelector<HTMLElement>('.changelog-backdrop')!;
	const changelogClose = root.querySelector<HTMLButtonElement>('.changelog-close')!;
	const loading = root.querySelector<HTMLElement>('.loading')!;

	// Photos come from a storage bucket (the page says which); the map data comes with the site.
	const IMG = (root.dataset.photos || `${BASE}img/`).replace(/\/*$/, '/');
	/** Where a long-tail group's own photo tile lives (its key is "ott<id>"). */
	/** Photos served from elsewhere (a fossil's, from Wikimedia), by key, with the square of each to show. */
	const tileSrc = new Map<string, { u: string; c: [number, number, number, number] }>();
	const tileUrl = (key: string) => tileSrc.get(key)?.u ?? `${IMG}t/${key.slice(3)}.webp`;

	const gl = canvas.getContext('webgl2', { antialias: false, alpha: false, powerPreference: 'high-performance' });
	if (!gl) {
		loading.dataset.state = 'error';
		loading.textContent = 'This page needs WebGL 2, which this browser does not provide.';
		return;
	}
	const aniso = gl.getExtension('EXT_texture_filter_anisotropic');

	// ── render scheduling (declared first: textures may arrive before the map data does)
	let raf = 0;
	let idleAnimation = 0;
	let last = 0;
	let ready = false;
	let frameNo = 0;
	function requestRender() {
		clearTimeout(idleAnimation);
		if (ready && !raf) raf = requestAnimationFrame(frame);
	}

	// ── photo textures
	const pages = new Map<number, Slot>();
	const heroes = new Map<string, Slot>();
	const tiles = new Map<string, Slot>();
	let heroLoads = 0;
	let tileLoads = 0;

	async function loadTexture(url: string): Promise<Tex> {
		const res = await fetch(url);
		if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
		const bmp = await createImageBitmap(await res.blob());
		const tex = gl!.createTexture()!;
		gl!.bindTexture(gl!.TEXTURE_2D, tex);
		gl!.texImage2D(gl!.TEXTURE_2D, 0, gl!.RGBA8, gl!.RGBA, gl!.UNSIGNED_BYTE, bmp);
		gl!.generateMipmap(gl!.TEXTURE_2D);
		gl!.texParameteri(gl!.TEXTURE_2D, gl!.TEXTURE_MIN_FILTER, gl!.LINEAR_MIPMAP_LINEAR);
		gl!.texParameteri(gl!.TEXTURE_2D, gl!.TEXTURE_MAG_FILTER, gl!.LINEAR);
		gl!.texParameteri(gl!.TEXTURE_2D, gl!.TEXTURE_WRAP_S, gl!.CLAMP_TO_EDGE);
		gl!.texParameteri(gl!.TEXTURE_2D, gl!.TEXTURE_WRAP_T, gl!.CLAMP_TO_EDGE);
		if (aniso) gl!.texParameterf(gl!.TEXTURE_2D, aniso.TEXTURE_MAX_ANISOTROPY_EXT, 4);
		const bytes = Math.ceil(bmp.width * bmp.height * 4 * 4 / 3); // RGBA with mip chain
		bmp.close();
		return { tex, bytes, used: frameNo };
	}

	function evict<K>(cache: Map<K, Slot>, maxMiB: number) {
		const live = [...cache.entries()].filter((e): e is [K, Tex] => typeof e[1] === 'object');
		let excess = live.reduce((sum, [, photo]) => sum + photo.bytes, 0) - maxMiB * 1024 * 1024;
		if (excess <= 0) return;
		live.sort((a, b) => a[1].used - b[1].used);
		for (const [k, t] of live) {
			if (excess <= 0 || t.used >= frameNo - 2) break;
			excess -= t.bytes;
			gl!.deleteTexture(t.tex);
			cache.delete(k);
		}
	}

	// Leave the failed slot occupied for a while: otherwise an animation
	// would start another request every frame. A later view may retry.
	function failedPhoto<K>(cache: Map<K, Slot>, key: K) {
		cache.set(key, 'failed');
		setTimeout(() => {
			if (cache.get(key) === 'failed') cache.delete(key);
		}, 30000);
	}

	function pageTex(p: number): Tex | null {
		const t = pages.get(p);
		if (t && typeof t === 'object') {
			t.used = frameNo;
			return t;
		}
		if (!t) {
			pages.set(p, 'loading');
			loadTexture(`${IMG}atlas-${p}.webp`)
				.then((tex) => {
					pages.set(p, tex);
					evict(pages, 44);
					requestRender();
				})
				.catch(() => failedPhoto(pages, p));
		}
		return null;
	}

	function heroTex(key: string): Tex | null {
		const t = heroes.get(key);
		if (t && typeof t === 'object') {
			t.used = frameNo;
			return t;
		}
		if (!t && heroLoads < 6) {
			heroes.set(key, 'loading');
			heroLoads++;
			loadTexture(`${IMG}hero/${slug(key)}.webp`)
				.then((tex) => {
					heroes.set(key, tex);
					evict(heroes, 32);
					requestRender();
				})
				.catch(() => failedPhoto(heroes, key))
				.finally(() => {
					heroLoads--;
					requestRender();
				});
		}
		return null;
	}

	function tileTex(key: string): Tex | null {
		const t = tiles.get(key);
		if (t && typeof t === 'object') {
			t.used = frameNo;
			return t;
		}
		return null;
	}

	/** Fetches as many of the wanted tiles as the connection budget allows; the rest wait for the next frame. */
	function loadTiles(wanted: string[]) {
		for (const key of wanted) {
			if (tileLoads >= 16) break;
			if (tiles.has(key)) continue;
			tiles.set(key, 'loading');
			tileLoads++;
			loadTexture(tileUrl(key))
				.then((tex) => {
					tiles.set(key, tex);
					evict(tiles, 32);
				})
				.catch(() => failedPhoto(tiles, key))
				.finally(() => {
					tileLoads--;
					requestRender();
				});
		}
	}

	// Only colours and the layout block picking. Photos and outlines fill in
	// independently, so a slow image or border file never stalls interaction.
	const [meta, medalData, colorLin] = await Promise.all([
		fetchJson<Meta>(`${DATA}meta.json`),
		fetchJson<{ atlas: { cell: number; gutter: number; pageSize: number } | null; items: Medallion[] }>(`${DATA}medallions.json`),
		fetchBytes(`${DATA}colors.bin.gz`),
	]);
	const W = meta.width;
	const H = meta.height;
	const N = meta.species;
	const maxTexture = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
	if (Math.max(W, H) > maxTexture) {
		loading.dataset.state = 'error';
		const smaller = document.createElement('a');
		smaller.href = '?era=66ma';
		smaller.textContent = 'This map is too large for this device. Explore the smaller dinosaur map instead.';
		loading.replaceChildren(smaller);
		return;
	}
	const landmasses = meta.layout.landmasses;
	const cells = prepareMap(meta, colorLin);
	pageTex(0);
	const { col, row, grid, colors: colorBytes, outlines } = await cells;
	/** The species, [from, to), that share a landmass (a continent or an island) with `rank`. */
	const landmassOf = (rank: number): [number, number] => {
		let k = landmasses.length - 1;
		while (k > 0 && landmasses[k][0] > rank) k--;
		return [landmasses[k][0], k + 1 < landmasses.length ? landmasses[k + 1][0] : N];
	};

	// ── textures
	const quadProg = link(gl, QUAD_VS, MAP_FS);
	const medalProg = link(gl, MEDAL_VS, MEDAL_FS);
	const mapU = uniforms(gl, quadProg, ['uRes', 'uCenter', 'uZoom', 'uGrid', 'uColor', 'uBorder', 'uIdx', 'uHover', 'uHoverAmt', 'uSelect', 'uPx', 'uLayerDim']);
	const linkProg = link(gl, LINK_VS, LINK_FS);
	const medalU = uniforms(gl, medalProg, ['uRes', 'uTex', 'uProfile', 'uWeb', 'uPx', 'uRimTint', 'uPulse']);
	const copyProg = link(gl, QUAD_VS, COPY_FS);
	const linkU = uniforms(gl, linkProg, ['uRes', 'uPx', 'uFlow', 'uMotion']);
	const copyU = uniforms(gl, copyProg, ['uMap']);
	const relProg = link(gl, REL_VS, REL_FS);
	const relU = uniforms(gl, relProg, ['uRes', 'uCenter', 'uZoom', 'uPx', 'uAlpha', 'uFlow', 'uMotion', 'uPass', 'uHoverRange', 'uSelectRange', 'uAnyFocus']);
	const pinProg = link(gl, HEX_PIN_VS, HEX_PIN_FS);
	const pinU = uniforms(gl, pinProg, ['uRes', 'uCenter', 'uZoom', 'uPx', 'uMinRad', 'uAlpha', 'uBeacon']);
	const selRelProg = link(gl, SEL_REL_VS, SEL_REL_FS);
	const selRelU = uniforms(gl, selRelProg, ['uRes', 'uCenter', 'uZoom', 'uPx', 'uAlpha', 'uFlow', 'uMotion']);

	const colorTex = gl.createTexture()!;
	gl.bindTexture(gl.TEXTURE_2D, colorTex);
	gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, W, H, 0, gl.RGBA, gl.UNSIGNED_BYTE, colorBytes);
	gl.generateMipmap(gl.TEXTURE_2D);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

	const borderTex = gl.createTexture()!;
	gl.bindTexture(gl.TEXTURE_2D, borderTex);
	// Zero is a valid border strength. The real texture replaces this single
	// transparent texel as soon as its mip levels are ready.
	gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, 0);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

	const idxTex = gl.createTexture()!;
	gl.bindTexture(gl.TEXTURE_2D, idxTex);
	gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32UI, W, H, 0, gl.RED_INTEGER, gl.UNSIGNED_INT, grid);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

	const blankTex = gl.createTexture()!;
	gl.bindTexture(gl.TEXTURE_2D, blankTex);
	gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));

	// ── geometry
	const quadVao = gl.createVertexArray()!;
	gl.bindVertexArray(quadVao);
	const quadBuf = gl.createBuffer()!;
	gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
	gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
	// (the same triangle serves both programs that fill the screen, wherever each looks for it)
	for (const loc of new Set([gl.getAttribLocation(quadProg, 'aPos'), gl.getAttribLocation(copyProg, 'aPos')])) {
		gl.enableVertexAttribArray(loc);
		gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
	}

	const medalVao = gl.createVertexArray()!;
	gl.bindVertexArray(medalVao);
	const cornerBuf = gl.createBuffer()!;
	gl.bindBuffer(gl.ARRAY_BUFFER, cornerBuf);
	gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
	const aCorner = gl.getAttribLocation(medalProg, 'aCorner');
	gl.enableVertexAttribArray(aCorner);
	gl.vertexAttribPointer(aCorner, 2, gl.FLOAT, false, 0, 0);
	const instBuf = gl.createBuffer()!;
	gl.bindBuffer(gl.ARRAY_BUFFER, instBuf);
	const INST = 18;
	const instAttrs: [string, number, number][] = [
		['aPlace', 4, 0],
		['aUv', 4, 16],
		['aStyle', 4, 32],
		['aEdge', 4, 48],
		['aRow', 1, 64],
		['aDesat', 1, 68],
	];
	for (const [name, size, offset] of instAttrs) {
		const loc = gl.getAttribLocation(medalProg, name);
		gl.enableVertexAttribArray(loc);
		gl.vertexAttribPointer(loc, size, gl.FLOAT, false, INST * 4, offset);
		gl.vertexAttribDivisor(loc, 1);
	}
	let instData = new Float32Array(INST * 256);

	// the lines of the web style: one thin quad each, from a parent's photo to a child's
	const linkVao = gl.createVertexArray()!;
	gl.bindVertexArray(linkVao);
	gl.bindBuffer(gl.ARRAY_BUFFER, cornerBuf);
	const lCorner = gl.getAttribLocation(linkProg, 'aCorner');
	gl.enableVertexAttribArray(lCorner);
	gl.vertexAttribPointer(lCorner, 2, gl.FLOAT, false, 0, 0);
	const linkBuf = gl.createBuffer()!;
	gl.bindBuffer(gl.ARRAY_BUFFER, linkBuf);
	const LINK = 8;
	['aEnds', 'aLook'].forEach((name, i) => {
		const loc = gl.getAttribLocation(linkProg, name);
		gl.enableVertexAttribArray(loc);
		gl.vertexAttribPointer(loc, 4, gl.FLOAT, false, LINK * 4, i * 16);
		gl.vertexAttribDivisor(loc, 1);
	});
	gl.bindVertexArray(null);
	let linkData = new Float32Array(LINK * 256);

	// relationship arcs (16-segment quadratic Bezier ribbons) + hex pins
	const RIBBON_SEGS = 16;
	const RIBBON_VERTS = (RIBBON_SEGS + 1) * 2;
	const ribbonGeom = new Float32Array(RIBBON_VERTS * 2);
	for (let s = 0; s <= RIBBON_SEGS; s++) {
		const t = s / RIBBON_SEGS;
		ribbonGeom[s * 4] = t;
		ribbonGeom[s * 4 + 1] = -1;
		ribbonGeom[s * 4 + 2] = t;
		ribbonGeom[s * 4 + 3] = 1;
	}
	const relVao = gl.createVertexArray()!;
	gl.bindVertexArray(relVao);
	const ribbonBuf = gl.createBuffer()!;
	gl.bindBuffer(gl.ARRAY_BUFFER, ribbonBuf);
	gl.bufferData(gl.ARRAY_BUFFER, ribbonGeom, gl.STATIC_DRAW);
	const aRibbon = gl.getAttribLocation(relProg, 'aRibbon');
	gl.enableVertexAttribArray(aRibbon);
	gl.vertexAttribPointer(aRibbon, 2, gl.FLOAT, false, 0, 0);
	const relInstBuf = gl.createBuffer()!;
	gl.bindBuffer(gl.ARRAY_BUFFER, relInstBuf);
	for (const [name, offset] of [['aEnds', 0], ['aMeta', 16]] as const) {
		const loc = gl.getAttribLocation(relProg, name);
		gl.enableVertexAttribArray(loc);
		gl.vertexAttribPointer(loc, 4, gl.FLOAT, false, 32, offset);
		gl.vertexAttribDivisor(loc, 1);
	}

	const setupPinVao = (buf: WebGLBuffer) => {
		const vao = gl.createVertexArray()!;
		gl.bindVertexArray(vao);
		gl.bindBuffer(gl.ARRAY_BUFFER, cornerBuf);
		const locCorner = gl.getAttribLocation(pinProg, 'aCorner');
		gl.enableVertexAttribArray(locCorner);
		gl.vertexAttribPointer(locCorner, 2, gl.FLOAT, false, 0, 0);
		gl.bindBuffer(gl.ARRAY_BUFFER, buf);
		const locPin = gl.getAttribLocation(pinProg, 'aPin');
		gl.enableVertexAttribArray(locPin);
		gl.vertexAttribPointer(locPin, 4, gl.FLOAT, false, 16, 0);
		gl.vertexAttribDivisor(locPin, 1);
		return vao;
	};
	const pinInstBuf = gl.createBuffer()!;
	const focusPinBuf = gl.createBuffer()!;
	const ambientPinVao = setupPinVao(pinInstBuf);
	const focusPinVao = setupPinVao(focusPinBuf);

	// the selection's own relationships: the same ribbon, its own instances and beacons
	const selRelVao = gl.createVertexArray()!;
	gl.bindVertexArray(selRelVao);
	gl.bindBuffer(gl.ARRAY_BUFFER, ribbonBuf);
	const aSelRibbon = gl.getAttribLocation(selRelProg, 'aRibbon');
	gl.enableVertexAttribArray(aSelRibbon);
	gl.vertexAttribPointer(aSelRibbon, 2, gl.FLOAT, false, 0, 0);
	const selRelInstBuf = gl.createBuffer()!;
	gl.bindBuffer(gl.ARRAY_BUFFER, selRelInstBuf);
	for (const [name, offset] of [['aEnds', 0], ['aMeta', 16]] as const) {
		const loc = gl.getAttribLocation(selRelProg, name);
		gl.enableVertexAttribArray(loc);
		gl.vertexAttribPointer(loc, 4, gl.FLOAT, false, 32, offset);
		gl.vertexAttribDivisor(loc, 1);
	}
	const selPinBuf = gl.createBuffer()!;
	const selPinVao = setupPinVao(selPinBuf);
	gl.bindVertexArray(null);

	// ── camera
	const cam = new Camera();
	cam.instant = matchMedia('(prefers-reduced-motion: reduce)').matches;
	const worldBox: Box = [0, 0, W + 0.5, (H - 1) * SQRT3_2];
	cam.bounds = worldBox;
	const maxSide = Math.min(maxTexture, gl.getParameter(gl.MAX_RENDERBUFFER_SIZE));
	let resolution = 2;
	let slowFrames = 0;
	function sizeBuffer() {
		// Cap the map copy and drawing buffer even on very large Retina screens.
		const ratio = Math.min(window.devicePixelRatio || 1, resolution, maxSide / Math.max(cam.vw, cam.vh), Math.sqrt(6000000 / (cam.vw * cam.vh)));
		const w = Math.max(1, Math.round(cam.vw * ratio));
		const h = Math.max(1, Math.round(cam.vh * ratio));
		if (canvas.width !== w) canvas.width = w;
		if (canvas.height !== h) canvas.height = h;
	}
	const narrow = () => cam.vw < 640;
	/** Room the on-screen chrome needs: top, right, bottom, left. */
	const inset = (): [number, number, number, number] => [narrow() ? 56 : 24, 12, narrow() ? 64 : 72, 12];
	/** The same, leaving room for the panel that describes an opened group. */
	const insetWithCard = (): [number, number, number, number] =>
		narrow() ? [56, 12, 132, 12] : cam.vw < 900 ? inset() : [24, 12, 72, 276];
	/** Room kept under the map at the opening view, where bottom spanning labels sit in stacked tiers. */
	const spanTiers = Math.max(0, ...medalData.items.map((m) => (m.label && m.span) || 0));
	const UNDER = spanTiers ? 6 + 23 * spanTiers : 0;
	const homeView = () => {
		const [top, right, bottom, left] = inset();
		return cam.fit(worldBox, 0.04, [top, right, bottom + UNDER, left]);
	};
	/** Photos are drawn smaller on small screens. */
	const discScale = () => clamp(Math.min(cam.vw, cam.vh) / 820, 0.55, 1);

	// ── medallions
	const atlasCfg = medalData.atlas;
	/** Rows of web-style outlines given out so far (row 0 is kept flat, for photos with no lines). */
	let rows = 1;
	const toMedal = (m: Medallion): Medal => {
		if (m.img && 't' in m.img && m.img.u) tileSrc.set(m.key, { u: m.img.u, c: m.img.c ?? [0, 0, 1, 1] });
		const c = Math.min(W - 1, Math.round(m.x));
		const r = Math.min(H - 1, Math.round(m.y / SQRT3_2));
		const o = (grid[r * W + c] - 1) * 3;
		return {
			m,
			cap: discCap(m.n, m.tier),
			depth: 0,
			waves: 0,
			dip: 0,
			reach: shadowReach(0),
			parent: null,
			kids: [],
			up: 0,
			room: Infinity,
			live: 0,
			lit: 0,
			row: rows++,
			stamp: -1,
			alpha: 0,
			hover: 0,
			sel: 0,
			desat: 0,
			photo: 0,
			sx: 0,
			sy: 0,
			rpx: 0,
			tint: o < 0 ? [0, 0, 0] : [colorLin[o] / 255, colorLin[o + 1] / 255, colorLin[o + 2] / 255],
		};
	};
	/** Largest group first. */
	const medals: Medal[] = medalData.items.map(toMedal);
	const medalByRange = new Map<string, Medal>();
	for (const md of medals) medalByRange.set(`${md.m.s}:${md.m.n}`, md);

	/**
	 * Works out how the photo groups nest. A group's depth is the number of
	 * other photo groups that contain it, which is also the number of steps the
	 * trail shows above it: the reach of its photo's shadow follows from that,
	 * and so do the ripples round the photo when edges are drawn by depth. Its
	 * parent is the nearest of those groups to have a photo on the map (the very
	 * largest have none): that is where its line runs when they are drawn as a web.
	 */
	function nest() {
		// parents before children, so that a group meets the ones around it first
		const order = [...medals].sort((p, q) => p.m.s - q.m.s || q.m.n - p.m.n);
		const around: Medal[] = []; // the groups containing the current one, outermost first
		for (const md of medals) md.kids = [];
		for (const md of order) {
			while (around.length && around[around.length - 1].m.s + around[around.length - 1].m.n <= md.m.s) around.pop();
			md.depth = around.length;
			md.waves = edgeWaves(md.depth);
			md.dip = edgeDip(md.waves);
			md.reach = shadowReach(md.depth);
			md.parent = null;
			md.room = Infinity;
			md.stamp = -1;
			if (md.m.b !== undefined) {
				for (let i = around.length - 1; i >= 0 && !md.parent; i--) if (around[i].m.b !== undefined) md.parent = around[i];
			}
			if (md.parent) {
				md.parent.kids.push(md);
				md.up = Math.atan2(md.parent.m.y - md.m.y, md.parent.m.x - md.m.x);
			}
			around.push(md);
		}
	}
	nest();

	// The smaller groups (a few thousand) follow once the map is up.
	const moreLoaded = fetchText(`${DATA}more.json.gz`)
		.then((text) => {
			for (const m of JSON.parse(text) as Medallion[]) {
				const key = `${m.s}:${m.n}`;
				if (medalByRange.has(key)) continue;
				const md = toMedal(m);
				medals.push(md);
				medalByRange.set(key, md);
			}
			medals.sort((a, b) => b.m.n - a.m.n);
			// A few of the smaller groups contain major ones, which now sit a level deeper.
			nest();
			findLineage();
			trailKey = '?';
			updateTrail();
			requestRender();
		})
		.catch((err) => console.warn('Photos for smaller groups unavailable', err));

	// ── clades and species names (arrive after first paint)
	let clades: Clades | null = null;
	let unnamed: Uint8Array | null = null;
	let cladesLoad: Promise<void> | null = null;
	const ensureClades = () => cladesLoad ??= Promise.all([fetchBytes(`${DATA}nodes.bin.gz`), fetchText(`${DATA}names.txt.gz`)])
		.then(([bytes, text]) => {
			const c = decodeClades(bytes, text);
			// Curated groups that are not named taxa are stored as "=Label".
			unnamed = new Uint8Array(c.count);
			for (let i = 0; i < c.count; i++) {
				if (c.names[i].charCodeAt(0) === 61) {
					unnamed[i] = 1;
					c.names[i] = c.names[i].slice(1);
				}
			}
			clades = c;
			refreshHover();
			if (!searchDrop.hidden && searchInput.value.trim()) void runSearch();
		})
		.catch((err) => {
			cladesLoad = null;
			console.warn('Clade names unavailable', err);
		});
	void ensureClades();

	// When each group arose (one uint16 per named clade, as names.txt), and when
	// each species began and ended (in chunks, like the names).
	let cladeAges: Uint16Array | null = null;
	let agesLoad: Promise<void> | null = null;
	const ensureAges = () => agesLoad ??= fetchBytes(`${DATA}clade-ages.bin.gz`)
		.then((bytes) => {
			cladeAges = new Uint16Array(bytes.slice().buffer);
		})
		.catch(() => { agesLoad = null; });
	const ageChunks = new Map<number, ReturnType<typeof decodeAges> | Promise<ReturnType<typeof decodeAges> | null>>();
	/** When the species at `rank` lived, once its chunk has arrived. */
	async function speciesTimeLoaded(rank: number): Promise<SpeciesTime | null> {
		const chunk = Math.floor(rank / meta.speciesChunk);
		let got = ageChunks.get(chunk);
		if (!got) {
			got = fetchBytes(`${DATA}ages/${chunk}.bin.gz`)
				.then((bytes) => {
					const dec = decodeAges(bytes);
					ageChunks.set(chunk, dec);
					return dec;
				})
				.catch(() => {
					ageChunks.delete(chunk);
					return null;
				});
			ageChunks.set(chunk, got);
		}
		const dec = await got;
		return dec ? speciesTime(dec, rank - chunk * meta.speciesChunk) : null;
	}
	/** How long ago the group [a, b) arose, if it is a named clade and its age is known. */
	function cladeAgeOf(a: number, b: number): number {
		if (!clades || !cladeAges) return 0;
		let i = cladeAt(clades, a);
		while (i >= 0 && !(clades.start[i] === a && clades.tips[i] === b - a)) i = clades.parent[i];
		return i >= 0 ? decodeAge(cladeAges[i]) : 0;
	}

	const getClades = () => ({ clades, unnamed });
	const { speciesName, speciesNameLoaded, loadSpeciesRange, retryName } = speciesNames(meta.speciesChunk, getClades, ensureClades, refreshHover);

	const resolveTaxon = taxonLookup(meta, async () => {
		await ensureClades();
		return clades;
	}, speciesNameLoaded);

	// ── picking
	function rankAt(wx: number, wy: number): number {
		const rf = wy / SQRT3_2;
		const qf = wx - 0.5 * rf;
		const sf = -qf - rf;
		let rq = Math.round(qf);
		let rr = Math.round(rf);
		const rs = Math.round(sf);
		const dq = Math.abs(rq - qf);
		const dr = Math.abs(rr - rf);
		const ds = Math.abs(rs - sf);
		if (dq > dr && dq > ds) rq = -rr - rs;
		else if (dr > ds) rr = -rq - rs;
		const c = rq + (rr >> 1);
		if (c < 0 || rr < 0 || c >= W || rr >= H) return -1;
		return grid[rr * W + c] - 1;
	}

	function boxOf(a: number, b: number): Box {
		let x0 = Infinity;
		let x1 = -Infinity;
		let y0 = Infinity;
		let y1 = -Infinity;
		for (let i = a; i < b; i++) {
			const x = col[i] + 0.5 * (row[i] & 1);
			const y = row[i] * SQRT3_2;
			if (x < x0) x0 = x;
			if (x > x1) x1 = x;
			if (y < y0) y0 = y;
			if (y > y1) y1 = y;
		}
		return [x0 - 0.5, y0 - 0.58, x1 + 0.5, y1 + 0.58];
	}

	/**
	 * The parts the map falls into at its largest scale, each with the box it
	 * lies in: a region of several continents (complex-celled life) as one, and
	 * each landmass outside such a region (Bacteria, Archaea) as itself. None,
	 * where the map has no such region.
	 */
	let partsKept: { from: number; to: number; box: Box }[] | null = null;
	function mapParts() {
		if (partsKept) return partsKept;
		const regions = medals.filter((md) => md.m.span === 1).map((md) => ({ from: md.m.s, to: md.m.s + md.m.n, box: md.m.box as Box }));
		const parts = [...regions];
		if (regions.length) {
			landmasses.forEach(([from], k) => {
				const to = k + 1 < landmasses.length ? landmasses[k + 1][0] : N;
				if (!regions.some((g) => g.from <= from && to <= g.to)) parts.push({ from, to, box: boxOf(from, to) });
			});
		}
		return (partsKept = parts);
	}

	let shownMedals: Medal[] = [];

	function medalAt(sx: number, sy: number): Medal | null {
		for (const md of shownMedals) {
			const dx = md.sx - sx;
			const dy = md.sy - sy;
			if (dx * dx + dy * dy <= md.rpx * md.rpx) return md;
		}
		return null;
	}

	function targetOfMedal(md: Medal): Target {
		const m = md.m;
		return { a: m.s, b: m.s + m.n, label: m.label || m.sci || '', sci: m.label ? m.sci : null, medal: md, species: false, box: m.box };
	}

	function targetAt(sx: number, sy: number): Target | null {
		// (a name stands for its group: pointing at it is pointing at that)
		const name = nameAt(sx, sy);
		if (name) return { ...targetOfMedal(name.md), medal: null };
		// (the selection's own photo stands for it, and a partner's photo, lying over the others, for its species)
		if (selected && selfDiscAt(sx, sy)) return selected;
		const pd = partnerAt(sx, sy);
		if (pd) return { a: pd.rank, b: pd.rank + 1, label: pd.name, sci: null, medal: null, species: true, box: null };
		const md = medalAt(sx, sy);
		if (md) return targetOfMedal(md);
		const [wx, wy] = cam.toWorld(sx, sy);
		const rank = rankAt(wx, wy);
		if (rank < 0) return null;
		const z = cam.view.zoom;
		const species = (): Target => ({ a: rank, b: rank + 1, label: speciesName(rank) ?? '…', sci: null, medal: null, species: true, box: null });
		if (z >= 9) return species();
		// A group is named once it is a readable patch at this zoom. A landmass is
		// readable at any zoom, with water all round it: an island is named as
		// itself however small, and never as the larger group it is only a part of.
		const [from, to] = landmassOf(rank);
		if (clades) {
			const c = clades;
			const onLand = (k: number) => c.start[k] >= from && c.start[k] + c.tips[k] <= to;
			let i = cladeAt(c, rank);
			// (a species that no named group on its own landmass holds: it stands for itself)
			if (i < 0 || !onLand(i)) return species();
			while (Math.sqrt(c.tips[i]) * z < 46) {
				const up = c.parent[i];
				if (up < 0 || !onLand(up)) break;
				i = up;
			}
			const md2 = medalByRange.get(`${c.start[i]}:${c.tips[i]}`);
			if (md2) return { ...targetOfMedal(md2), medal: null };
			return { a: c.start[i], b: c.start[i] + c.tips[i], label: c.names[i], sci: null, medal: null, species: false, box: null };
		}
		// Clade table not here yet: fall back to the photo groups.
		let best: Medal | null = null;
		for (const cand of medals) {
			if (rank < cand.m.s || rank >= cand.m.s + cand.m.n) continue;
			if (cand.m.s < from || cand.m.s + cand.m.n > to) continue; // (reaches beyond this landmass)
			if (best && Math.sqrt(cand.m.n) * z < 46) break;
			best = cand;
		}
		return best ? { ...targetOfMedal(best), medal: null } : null;
	}

	// ── what Wikipedia knows about a name (species have no photo of their own here)
	const wikiCache = new Map<string, Promise<WikiHit | null>>();

	function wikiLookup(name: string, species: boolean): Promise<WikiHit | null> {
		const key = `${species ? 's' : 'g'}:${name}`;
		let hit = wikiCache.get(key);
		if (!hit) {
			// A subspecies or strain rarely has its own article; its species usually does.
			const tries = [name];
			const words = name.split(' ');
			if (species && words.length > 2 && /^[a-z-]+$/.test(words[1])) tries.push(`${words[0]} ${words[1]}`);
			hit = (async () => {
				for (const q of tries) {
					const res = await fetch(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(q.replaceAll(' ', '_'))}?redirect=true`);
					if (!res.ok) continue;
					const data = await res.json();
					if (data.type === 'disambiguation') continue;
					const title = typeof data.title === 'string' ? data.title : null;
					const thumb: string | null = data.thumbnail?.source ?? null;
					const more: { src: string; alt: string }[] = [];
					try {
						const mediaTitle = (title || q).replaceAll(' ', '_');
						const mRes = await fetch(`https://en.wikipedia.org/api/rest_v1/page/media-list/${encodeURIComponent(mediaTitle)}`);
						if (mRes.ok) {
							const media = (await mRes.json()) as {
								items?: { type?: string; title?: string; srcset?: { src: string }[]; caption?: { text?: string } }[];
							};
							for (const item of media.items || []) {
								if (more.length >= 3) break;
								if (item.type !== 'image') continue;
								const fname = item.title || '';
								if (/\.svg$/i.test(fname) || /\b(map|range|distribution|cladogram|diagram|logo|icon|locator|status_iucn|red_list)\b/i.test(fname)) continue;
								let src = item.srcset?.[item.srcset.length - 1]?.src || item.srcset?.[0]?.src || '';
								if (!src) continue;
								if (src.startsWith('//')) src = `https:${src}`;
								if (thumb && src === thumb) continue;
								if (more.some((m) => m.src === src)) continue;
								more.push({ src, alt: item.caption?.text || q });
							}
						}
					} catch {
						// summary photo alone is fine if media-list fails
					}
					return {
						query: q,
						title,
						thumb,
						page: data.content_urls?.desktop?.page ?? null,
						more,
					};
				}
				return null;
			})();
			// offline or blocked: forget it, so a later click can try again
			hit.catch(() => wikiCache.delete(key));
			wikiCache.set(key, hit);
		}
		return hit;
	}

	// ── hover + tooltip
	let hover: Target | null = null;
	/** The territory under the pointer, and the one it just left, which fades out as the new one fades in. */
	const glow = { now: [0, 0], nowAmt: 0, nowDim: 1, old: [0, 0], oldAmt: 0, oldDim: 1 };
	let pointer: { x: number; y: number } | null = null;
	let dragging = false;
	let dwell = 0;

	let tipKey = '';

	function hideTip() {
		tip.classList.remove('on');
	}

	function showTip(t: Target | null, x: number, y: number) {
		if (!t) {
			hideTip();
			return;
		}
		const n = t.b - t.a;
		const symOn = layersOn.has('symbiosis') && relationsData ? 1 : 0;
		const key = `${t.a}:${t.b}:${t.label}:${t.medal ? 1 : 0}:${symOn}`;
		if (key !== tipKey) {
			tipKey = key;
			tip.replaceChildren();
			const md = medalByRange.get(`${t.a}:${n}`);
			// Pointing at a territory rather than at its photo: bring the photo along.
			if (md?.m.img && !t.medal) {
				const photo = document.createElement('i');
				photo.className = 'tip-photo';
				chipStyle(photo, md, 38);
				tip.append(photo);
			}
			const text = document.createElement('div');
			const title = document.createElement('strong');
			title.textContent = t.label;
			if (!t.sci && (t.species || !md)) title.className = 'sci';
			text.append(title);
			if (t.sci && t.sci !== t.label) {
				const sci = document.createElement('em');
				sci.textContent = t.sci;
				text.append(sci);
			}
			if (!t.species) {
				const count = document.createElement('span');
				count.textContent = `${fmt.format(n)} species`;
				text.append(count);
			}
			if (symOn && relationsData) {
				const symCount = relationsData.countSymbiosisInRange(t.a, t.b);
				if (symCount > 0) {
					const relSpan = document.createElement('span');
					relSpan.className = 'tip-layer';
					relSpan.textContent = `${fmt.format(symCount)} symbiotic ${symCount === 1 ? 'link' : 'links'}`;
					text.append(relSpan);
				}
			}
			tip.append(text);
		}
		tip.classList.add('on');
		const tw = tip.offsetWidth;
		const th = tip.offsetHeight;
		const tx = clamp(x + 16, 8, cam.vw - tw - 8);
		const ty = y + 22 + th > cam.vh ? y - th - 14 : y + 22;
		tip.style.transform = `translate(${Math.round(tx)}px, ${Math.round(Math.max(8, ty))}px)`;
	}

	function setHover(t: Target | null) {
		const changed = (hover?.a ?? -1) !== (t?.a ?? -1) || (hover?.b ?? -1) !== (t?.b ?? -1) || hover?.medal !== t?.medal;
		hover = t;
		if (!t) pointAt(null);
		if (t && (glow.now[0] !== t.a + 1 || glow.now[1] !== t.b + 1)) {
			// hand the outgoing highlight to the second slot, unless that one is still the stronger
			if (glow.nowAmt >= glow.oldAmt) {
				glow.old = glow.now;
				glow.oldAmt = glow.nowAmt;
				glow.oldDim = glow.nowDim;
			}
			glow.now = [t.a + 1, t.b + 1];
			glow.nowAmt = 0;
			glow.nowDim = t.species ? 0 : 1; // a single species is outlined without the map receding
		}
		canvas.style.cursor = t ? 'pointer' : dragging ? 'grabbing' : 'grab';
		// Resting on a species: ask Wikipedia now, so a click finds the answer waiting.
		clearTimeout(dwell);
		if (t?.species) {
			dwell = window.setTimeout(() => {
				const name = speciesName(t.a);
				if (name) wikiLookup(name, true).then((hit) => hit?.thumb && (new Image().src = hit.thumb), () => {});
			}, 180);
		}
		if (changed) requestRender();
	}

	function refreshHover() {
		if (!pointer || dragging) return;
		const t = targetAt(pointer.x, pointer.y);
		setHover(t);
		pointAt(nameAt(pointer.x, pointer.y));
		showTip(t, pointer.x, pointer.y);
	}

	// ── what is selected: the group or species the card describes. Selecting
	// does not move the view, so the map marks it instead: its territory keeps
	// an outline (which fades in and out), and its photo a heavier rim.
	let selected: Target | null = null;
	const mark = { range: [0, 0], amt: 0, focus: 0 };
	/**
	 * The photos whose lines lead down to the selection: its own (or, where it
	 * has none, that of the nearest group around it) and each parent's in turn.
	 * As a web, those lines are lit and set in motion. `pathMedals` includes the
	 * outermost photo on that path as well, so every photo on the path keeps its
	 * colour while the rest recede to grey.
	 */
	let lineage = new Set<Medal>();
	let pathMedals = new Set<Medal>();
	/** The nearest photo holding the selection: the one kept when the photos of its partners take over the map. */
	let ownMedal: Medal | null = null;

	function findLineage() {
		lineage = new Set();
		pathMedals = new Set();
		ownMedal = null;
		if (!selected) return;
		let at: Medal | null = null;
		// (largest first: the last one found to hold the selection is the nearest around it)
		for (const md of medals) if (md.m.b !== undefined && md.m.s <= selected.a && md.m.s + md.m.n >= selected.b) at = md;
		ownMedal = at;
		for (; at; at = at.parent) {
			pathMedals.add(at);
			if (at.parent) lineage.add(at);
		}
	}

	// ── how a photo's edge is drawn: rippled by depth, or as a web of lines to
	// its parent and children (see edge.ts). Both are kept, to compare: the
	// button among the map controls, or the E key, switches between them, and
	// "?edges=depth" or "?edges=web" in the address asks for one outright.
	const EDGES_KEY = 'atlas.edges';
	const edgesBtn = root.querySelector<HTMLButtonElement>('[data-act="edges"]');
	const asEdges = (v: string | null | undefined): EdgeStyle | null => (v === 'depth' || v === 'web' ? v : null);
	let stored: string | null = null;
	try {
		stored = localStorage.getItem(EDGES_KEY);
	} catch {
		// (storage is off limits in some private windows: the choice then lasts only for the visit)
	}
	let edges: EdgeStyle = asEdges(new URLSearchParams(location.search).get('edges')) ?? asEdges(stored) ?? 'web';
	/** How far the web style is in force (it eases over when switched), and how far its lines have come in since the page opened. */
	const web = { mix: edges === 'web' ? 1 : 0, show: 0 };

	function showEdges() {
		root.dataset.edges = edges;
		if (!edgesBtn) return;
		const label =
			edges === 'web'
				? 'Edges drawn as a web: a line joins each photo to its parent. Switch to ripples by depth'
				: 'Edges rippled by depth: the deeper a group is nested, the more ripples. Switch to a web of lines';
		edgesBtn.setAttribute('aria-label', label);
		edgesBtn.title = `${label} (E)`;
	}
	showEdges();

	function setEdges(style: EdgeStyle) {
		edges = style;
		showEdges();
		try {
			localStorage.setItem(EDGES_KEY, style);
		} catch {
			// (see above)
		}
		// an address that asked for a style goes on telling the truth
		const params = new URLSearchParams(location.search);
		if (params.has('edges')) {
			params.set('edges', style);
			history.replaceState(null, '', `${location.pathname}?${params}${location.hash}`);
		}
		requestRender();
	}

	// ── the timeline along the bottom: which moment this map shows, and the way
	// to the others. Each era is a map of its own (src/atlas/shared/eras.js), so
	// going to one loads it afresh; the view (the address's #x,y,zoom) is left
	// behind, since the same place on another era's map is somewhere else.
	const timeline = root.querySelector<HTMLElement>('.timeline');
	if (timeline) {
		root.dataset.era = ERA.id;
		timeline.querySelector<HTMLElement>('.tl-name')!.textContent = ERA.name;
		timeline.querySelector<HTMLElement>('.tl-when')!.textContent = `${ERA.at > 0 ? ERA.when : 'Today'} \u00b7 ${fmt.format(N)} species`;
		timeline.title = ERA.blurb;
		for (const b of timeline.querySelectorAll<HTMLButtonElement>('.tl-stop[data-era]')) {
			const here = b.dataset.era === ERA.id;
			if (here) b.setAttribute('aria-current', 'true');
			b.addEventListener('click', () => {
				if (!here) goToEra(b.dataset.era!);
			});
		}
		const count = root.querySelector<HTMLElement>('[data-species-count]');
		if (count) count.textContent = fmt.format(N);
	}
	/** Loads another era's map; `open` ("first:count", in that map) is selected there. */
	function goToEra(id: string, open?: string) {
		const era = ERAS.find((e) => e.id === id);
		if (!era) return;
		const params = new URLSearchParams(location.search);
		if (era.at > 0) params.set('era', era.id);
		else params.delete('era');
		if (open) params.set('open', open);
		else params.delete('open');
		const qs = params.toString().replace(/%2C/g, ',');
		root.dataset.leaving = era.id;
		window.setTimeout(() => location.assign(`${location.pathname}${qs ? `?${qs}` : ''}`), cam.instant ? 0 : 220);
	}

	// ── map layers, each switched on or off from the bar at the top (the list is in layers.ts)
	const LAYERS_KEY = 'atlas.layers';
	let storedLayers: string | null = null;
	try {
		storedLayers = localStorage.getItem(LAYERS_KEY);
	} catch {
		// (storage is off limits in some private windows: the choice then lasts only for the visit)
	}
	const layersOn = readLayers(location.search, storedLayers);
	const layerChips = [...root.querySelectorAll<HTMLButtonElement>('.layer-chip[data-layer]')];
	const layerLegends = [...root.querySelectorAll<HTMLElement>('.layer-legend[data-legend]')];
	/** how far each layer is shown: they ease in and out */
	const layerAmt = Object.fromEntries(LAYERS.map((l) => [l.id, layersOn.has(l.id) ? 1 : 0])) as Record<LayerId, number>;
	/** whether the selection has relationships to draw (set once they have been worked out) */
	const selRel = { stamp: '', edgeCount: 0, pinCount: 0 };
	let relationsData: RelationsStore | null = null;
	let relationsLoad: Promise<RelationsStore | null> | null = null;
	let relEdgeCount = 0;
	let relPinCount = 0;
	let focusPinData = new Float32Array(4 * 256);
	let focusPinStamp = '';
	let focusPinCount = 0;
	let focusEdgeHit = false;

	/**
	 * The switches, and a legend for each layer while it has something on the
	 * map: the relationships while something with relationships is selected, the
	 * symbiosis web unless those relationships have taken its place.
	 */
	function syncLayerUi() {
		for (const chip of layerChips) chip.setAttribute('aria-checked', layersOn.has(chip.dataset.layer as LayerId) ? 'true' : 'false');
		const linked = layersOn.has('relationships') && !!selected && selRel.stamp === `${selected.a}:${selected.b}` && selRel.edgeCount > 0;
		for (const el of layerLegends) {
			const id = el.dataset.legend as LayerId;
			el.hidden = !layersOn.has(id) || (id === 'relationships' ? !linked : linked);
		}
	}

	function ensureRelations(): Promise<RelationsStore | null> {
		if (relationsData) return Promise.resolve(relationsData);
		if (!relationsLoad) {
			relationsLoad = loadRelations(col, row)
				.then((store) => {
					relationsData = store;
					relEdgeCount = store.symbiosisCount;
					relPinCount = store.pinCount;
					const g = gl!;
					g.bindBuffer(g.ARRAY_BUFFER, relInstBuf);
					g.bufferData(g.ARRAY_BUFFER, store.edgeInstances, g.STATIC_DRAW);
					g.bindBuffer(g.ARRAY_BUFFER, pinInstBuf);
					g.bufferData(g.ARRAY_BUFFER, store.pinInstances, g.STATIC_DRAW);
					focusPinStamp = '';
					refreshHover();
					requestRender();
					return store;
				})
				.catch((err) => {
					console.warn('Species relationships unavailable', err);
					relationsLoad = null;
					return null;
				});
		}
		return relationsLoad;
	}

	function setLayer(id: LayerId, on: boolean) {
		if (layersOn.has(id) === on) return;
		if (on) layersOn.add(id);
		else layersOn.delete(id);
		try {
			localStorage.setItem(LAYERS_KEY, JSON.stringify([...layersOn]));
		} catch {
			// (see above)
		}
		const params = new URLSearchParams(location.search);
		params.delete('layer'); // (the older form, for the symbiosis web alone)
		const value = layersParam(layersOn);
		if (value === null) params.delete('layers');
		else params.set('layers', value);
		const qs = params.toString().replace(/%2C/g, ','); // (the list stays readable)
		history.replaceState(null, '', `${location.pathname}${qs ? `?${qs}` : ''}${location.hash}`);
		if (on && (id === 'symbiosis' || selected)) void ensureRelations();
		syncLayerUi();
		tipKey = '';
		refreshHover();
		requestRender();
	}

	for (const chip of layerChips) {
		chip.addEventListener('click', () => {
			const id = chip.dataset.layer as LayerId;
			setLayer(id, !layersOn.has(id));
		});
	}
	syncLayerUi();
	if (layersOn.has('symbiosis')) void ensureRelations();

	function drawSymbiosisLayer(ratio: number, amount: number, now: number): boolean {
		if (!relationsData || relEdgeCount === 0 || amount <= 0.004) return false;
		const g = gl!;
		const h0 = hover ? hover.a : 0;
		const h1 = hover ? hover.b : 0;
		const s0 = selected ? selected.a : 0;
		const s1 = selected ? selected.b : 0;
		const hasFocus = h1 > h0 || s1 > s0;
		const stamp = `${s0}:${s1}|${h0}:${h1}|${relEdgeCount}`;
		if (stamp !== focusPinStamp) {
			focusPinStamp = stamp;
			focusPinCount = 0;
			focusEdgeHit = false;
			if (hasFocus) {
				const edgesArr = relationsData.edgeInstances;
				const wantBeacons = (s1 > s0 && s1 - s0 <= 2000) || (h1 > h0 && h1 - h0 <= 2000);
				const seenRanks = wantBeacons ? new Set<number>() : null;
				const pushPin = (wx: number, wy: number, rank: number, tc: number) => {
					if (!seenRanks || seenRanks.has(rank) || focusPinCount >= 1024) return;
					seenRanks.add(rank);
					if ((focusPinCount + 1) * 4 > focusPinData.length) {
						const bigger = new Float32Array(focusPinData.length * 2);
						bigger.set(focusPinData);
						focusPinData = bigger;
					}
					const o = focusPinCount++ * 4;
					focusPinData[o] = wx;
					focusPinData[o + 1] = wy;
					focusPinData[o + 2] = rank;
					focusPinData[o + 3] = tc;
				};
				for (let i = 0; i < relEdgeCount; i++) {
					const o = i * 8;
					const rA = edgesArr[o + 4];
					const rB = edgesArr[o + 5];
					const hitS = s1 > s0 && ((rA >= s0 && rA < s1) || (rB >= s0 && rB < s1));
					const hitH = h1 > h0 && ((rA >= h0 && rA < h1) || (rB >= h0 && rB < h1));
					if (!hitS && !hitH) continue;
					focusEdgeHit = true;
					if (!wantBeacons) break;
					const tc = edgesArr[o + 6];
					pushPin(edgesArr[o], edgesArr[o + 1], rA, tc);
					pushPin(edgesArr[o + 2], edgesArr[o + 3], rB, tc);
				}
				if (focusPinCount > 0) {
					g.bindBuffer(g.ARRAY_BUFFER, focusPinBuf);
					g.bufferData(g.ARRAY_BUFFER, focusPinData.subarray(0, focusPinCount * 4), g.DYNAMIC_DRAW);
				}
			}
		}

		const zoomDev = cam.view.zoom * ratio;
		g.enable(g.BLEND);
		g.blendFunc(g.ONE, g.ONE_MINUS_SRC_ALPHA);

		// 1. Arcs: ambient pass, then focused pass on top
		g.useProgram(relProg);
		g.bindVertexArray(relVao);
		g.uniform2f(relU.uRes, canvas.width, canvas.height);
		g.uniform2f(relU.uCenter, cam.view.x, cam.view.y);
		g.uniform1f(relU.uZoom, zoomDev);
		g.uniform1f(relU.uPx, ratio);
		g.uniform1f(relU.uAlpha, amount);
		g.uniform1f(relU.uFlow, cam.instant ? 0 : (now * 0.00045) % 1);
		g.uniform1f(relU.uMotion, cam.instant ? 0 : 1);
		g.uniform2f(relU.uHoverRange, h0, h1);
		g.uniform2f(relU.uSelectRange, s0, s1);
		g.uniform1f(relU.uAnyFocus, focusEdgeHit ? 1 : 0);

		g.uniform1f(relU.uPass, 0);
		g.drawArraysInstanced(g.TRIANGLE_STRIP, 0, RIBBON_VERTS, relEdgeCount);
		if (focusEdgeHit) {
			g.uniform1f(relU.uPass, 1);
			g.drawArraysInstanced(g.TRIANGLE_STRIP, 0, RIBBON_VERTS, relEdgeCount);
		}

		// 2. Hex endpoint rings when zoomed near cell scale, plus partner beacons for focused species
		const ringFade = smoothstep(1.8, 4.5, cam.view.zoom) * amount;
		if (ringFade > 0.01 && relPinCount > 0) {
			g.useProgram(pinProg);
			g.bindVertexArray(ambientPinVao);
			g.uniform2f(pinU.uRes, canvas.width, canvas.height);
			g.uniform2f(pinU.uCenter, cam.view.x, cam.view.y);
			g.uniform1f(pinU.uZoom, zoomDev);
			g.uniform1f(pinU.uPx, ratio);
			g.uniform1f(pinU.uMinRad, 0);
			g.uniform1f(pinU.uAlpha, ringFade);
			g.uniform1f(pinU.uBeacon, 0);
			g.drawArraysInstanced(g.TRIANGLE_STRIP, 0, 4, relPinCount);
		}
		if (focusPinCount > 0) {
			g.useProgram(pinProg);
			g.bindVertexArray(focusPinVao);
			g.uniform2f(pinU.uRes, canvas.width, canvas.height);
			g.uniform2f(pinU.uCenter, cam.view.x, cam.view.y);
			g.uniform1f(pinU.uZoom, zoomDev);
			g.uniform1f(pinU.uPx, ratio);
			g.uniform1f(pinU.uMinRad, 3.6 * ratio);
			g.uniform1f(pinU.uAlpha, amount);
			g.uniform1f(pinU.uBeacon, 1);
			g.drawArraysInstanced(g.TRIANGLE_STRIP, 0, 4, focusPinCount);
		}

		g.disable(g.BLEND);
		g.bindVertexArray(null);
		return focusEdgeHit && !cam.instant;
	}

	// ── the selection's relationships: what it eats (green, out from it), what
	// lives on it (red, in to it), its symbiotic partners. Only these are drawn
	// while something is selected; the symbiosis layer gives way to them.

	/** Works out the selection's relationships when it changes (kept after a deselect, for the fade-out and a return). */
	function syncSelectionRelations() {
		if (!relationsData || !selected || !layersOn.has('relationships')) return;
		const stamp = `${selected.a}:${selected.b}`;
		if (stamp === selRel.stamp) return;
		selRel.stamp = stamp;
		const sel = relationsData.edgesForSelection(selected.a, selected.b);
		selRel.edgeCount = sel.edgeCount;
		selRel.pinCount = sel.pinCount;
		syncLayerUi();
		if (sel.edgeCount > 0) {
			const g = gl!;
			g.bindBuffer(g.ARRAY_BUFFER, selRelInstBuf);
			g.bufferData(g.ARRAY_BUFFER, sel.edges, g.DYNAMIC_DRAW);
			g.bindBuffer(g.ARRAY_BUFFER, selPinBuf);
			g.bufferData(g.ARRAY_BUFFER, sel.pins, g.DYNAMIC_DRAW);
		}
		void findPartnerPhotos(stamp, sel.partners);
	}

	function drawSelectionRelations(ratio: number, amount: number, now: number): boolean {
		if (!relationsData || amount <= 0.004 || selRel.edgeCount === 0) return false;
		const g = gl!;

		const zoomDev = cam.view.zoom * ratio;
		g.enable(g.BLEND);
		g.blendFunc(g.ONE, g.ONE_MINUS_SRC_ALPHA);

		g.useProgram(selRelProg);
		g.bindVertexArray(selRelVao);
		g.uniform2f(selRelU.uRes, canvas.width, canvas.height);
		g.uniform2f(selRelU.uCenter, cam.view.x, cam.view.y);
		g.uniform1f(selRelU.uZoom, zoomDev);
		g.uniform1f(selRelU.uPx, ratio);
		g.uniform1f(selRelU.uAlpha, amount);
		g.uniform1f(selRelU.uFlow, cam.instant ? 0 : (now * 0.00045) % 1);
		g.uniform1f(selRelU.uMotion, cam.instant ? 0 : 1);
		g.drawArraysInstanced(g.TRIANGLE_STRIP, 0, RIBBON_VERTS, selRel.edgeCount);

		// a beacon on every partner, smaller when there are many
		if (selRel.pinCount > 0) {
			g.useProgram(pinProg);
			g.bindVertexArray(selPinVao);
			g.uniform2f(pinU.uRes, canvas.width, canvas.height);
			g.uniform2f(pinU.uCenter, cam.view.x, cam.view.y);
			g.uniform1f(pinU.uZoom, zoomDev);
			g.uniform1f(pinU.uPx, ratio);
			g.uniform1f(pinU.uMinRad, (3.4 - 1.4 * smoothstep(40, 1200, selRel.pinCount)) * ratio);
			g.uniform1f(pinU.uAlpha, amount);
			g.uniform1f(pinU.uBeacon, 1);
			g.drawArraysInstanced(g.TRIANGLE_STRIP, 0, 4, selRel.pinCount);
		}

		g.disable(g.BLEND);
		g.bindVertexArray(null);
		return !cam.instant;
	}

	// ── photos of the selection's partners. Species have no photos of their own
	// here, so Wikipedia is asked for them, a batch at a time, as it is for a
	// species' card: only partners with room in view,
	// each time the view comes to rest.
	// Each photo sits on its partner's cell, rimmed in the colour of their link,
	// and takes the place of the usual photos while the selection lasts. They are
	// placed in the order the partners were ranked, each where it does not cover
	// one already placed, so that zooming in brings out more.
	interface PartnerDisc {
		/** its place in the ranking of the selection's partners */
		order: number;
		rank: number;
		wx: number;
		wy: number;
		typeCode: number;
		name: string;
		url: string;
		/** square crop of the photo: u0, v0, u size, v size */
		uv: [number, number, number, number];
		alpha: number;
		hover: number;
		sx: number;
		sy: number;
		r: number;
	}
	/** Request visible photos a batch at a time once the camera stops. */
	const VIEW_BATCH = 12;
	const VIEW_BATCHES = 4;
	const partnerDiscs = {
		stamp: '',
		partners: [] as SelectionPartner[],
		/** which partners have been looked up (1), by place in `partners` */
		asked: new Uint8Array(0),
		/** species looked up so far: one photo apiece, however many strains of it are linked */
		keys: new Set<string>(),
		items: [] as PartnerDisc[],
		busy: false,
		/** batches answered: the first decides whether the partners take over the photos */
		answered: 0,
		/** the view (and batch) last searched for partners with room for a photo */
		scanned: '',
		/** the view at rest, and how many batches it has asked for (a few: some names find no photo, and leave room for others) */
		restView: '',
		restBatches: 0,
	};
	const partnerPhotoOf = new Map<string, { url: string; w: number; h: number } | null>();
	const partnerTex = new Map<string, Slot>();
	let partnerTexLoads = 0;
	/** Wikipedia files a species under its binomial: a strain or subspecies is looked up as its species. */
	const lookupName = (name: string) => {
		const w = name.split(' ');
		if (w[0] === 'Candidatus' && w.length >= 3) return w.slice(0, 3).join(' ');
		return w.length >= 2 && /^[a-z-]+$/.test(w[1]) ? `${w[0]} ${w[1]}` : name;
	};
	const NOT_A_PORTRAIT = /\.svg|\b(map|range|distribution|cladogram|diagram|logo|icon|locator)\b/i;

	/** Asks Wikipedia for the lead photo of each name not asked about before, fifty names a request. */
	async function wikiPhotos(names: string[]) {
		const todo = [...new Set(names)].filter((n) => !partnerPhotoOf.has(n));
		for (let i = 0; i < todo.length; i += 50) {
			const batch = todo.slice(i, i + 50);
			const params = new URLSearchParams({
				action: 'query',
				format: 'json',
				formatversion: '2',
				origin: '*',
				redirects: '1',
				prop: 'pageimages',
				piprop: 'thumbnail',
				pithumbsize: '240',
				pilimit: '50',
				titles: batch.join('|'),
			});
			const res = await fetch(`https://en.wikipedia.org/w/api.php?${params}`);
			if (!res.ok) throw new Error(`Wikipedia: HTTP ${res.status}`);
			type Hop = { from: string; to: string };
			const data = (await res.json()) as {
				query?: { normalized?: Hop[]; redirects?: Hop[]; pages?: { title: string; thumbnail?: { source: string; width: number; height: number } }[] };
			};
			const q = data.query ?? {};
			const normalized = new Map((q.normalized ?? []).map((x) => [x.from, x.to]));
			const redirected = new Map((q.redirects ?? []).map((x) => [x.from, x.to]));
			const pages = new Map((q.pages ?? []).map((p) => [p.title, p]));
			for (const name of batch) {
				const title = normalized.get(name) ?? name;
				const th = pages.get(redirected.get(title) ?? title)?.thumbnail;
				let file = th?.source.split('?')[0] ?? '';
				try {
					file = decodeURIComponent(file);
				} catch {
					// (an odd escape: judge the name as it stands)
				}
				partnerPhotoOf.set(name, th && th.width > 0 && th.height > 0 && !NOT_A_PORTRAIT.test(file) ? { url: th.source, w: th.width, h: th.height } : null);
			}
		}
	}

	/**
	 * The selection's own photo on its cell, when it is a species the map has no
	 * photo of: looked up on Wikipedia like its partners', and shown large, with
	 * a gold rim that pulses. `key` is the selection it was looked up for.
	 */
	const selfDisc = { key: '', item: null as PartnerDisc | null };
	/** how long one pulse of the selection's own photo takes, ms; it holds still for those who prefer less motion */
	const PULSE_MS = 1800;
	const stillMotion = matchMedia('(prefers-reduced-motion: reduce)');

	async function findSelfPhoto(t: Target | null) {
		const stamp = t ? `${t.a}:${t.b}` : '';
		if (stamp === selfDisc.key) return;
		selfDisc.key = stamp;
		selfDisc.item = null;
		if (!t || !(t.species || t.b - t.a === 1) || medalByRange.has(`${t.a}:${t.b - t.a}`)) return;
		const name = t.sci ?? (t.label && t.label !== '…' ? t.label : await speciesNameLoaded(t.a));
		if (!name || selfDisc.key !== stamp) return;
		const key = lookupName(name);
		try {
			await wikiPhotos([key]);
		} catch (err) {
			console.warn('Photo of the selected species unavailable', err);
			return;
		}
		const photo = partnerPhotoOf.get(key);
		if (selfDisc.key !== stamp || !photo) return;
		const r0 = t.a;
		const uv: [number, number, number, number] =
			photo.w >= photo.h ? [(1 - photo.h / photo.w) / 2, 0, photo.h / photo.w, 1] : [0, 0.3 * (1 - photo.w / photo.h), 1, photo.w / photo.h];
		selfDisc.item = {
			order: -1,
			rank: r0,
			wx: col[r0] + 0.5 * (row[r0] & 1),
			wy: row[r0] * SQRT3_2,
			typeCode: -1,
			name,
			url: photo.url,
			uv,
			alpha: 0,
			hover: 0,
			sx: 0,
			sy: 0,
			r: 0,
		};
		requestRender();
	}

	/** Start afresh; the first batch waits for the camera to reach its destination. */
	function findPartnerPhotos(stamp: string, partners: SelectionPartner[]) {
		const st = partnerDiscs;
		st.stamp = stamp;
		st.partners = partners;
		st.asked = new Uint8Array(partners.length);
		st.keys = new Set();
		st.items = [];
		st.busy = false;
		st.answered = 0;
		st.scanned = '';
		st.restView = '';
		st.restBatches = 0;
	}

	/** Looks up photos for the partners at these places in the ranking. */
	async function askPartners(stamp: string, idxs: number[]) {
		const st = partnerDiscs;
		st.busy = true;
		for (const i of idxs) st.asked[i] = 1;
		try {
			const names = await Promise.all(idxs.map((i) => speciesNameLoaded(st.partners[i].rank)));
			if (st.stamp !== stamp) return;
			const picks: { i: number; name: string; key: string }[] = [];
			idxs.forEach((i, n) => {
				const name = names[n];
				if (!name) return;
				const key = lookupName(name);
				if (st.keys.has(key)) return;
				st.keys.add(key);
				picks.push({ i, name, key });
			});
			await wikiPhotos(picks.map((x) => x.key));
			if (st.stamp !== stamp) return;
			for (const { i, name, key } of picks) {
				const photo = partnerPhotoOf.get(key);
				if (!photo) continue;
				const p = st.partners[i];
				// the middle square of a landscape photo; of a portrait one, nearer the top, where a head usually is
				const uv: [number, number, number, number] =
					photo.w >= photo.h ? [(1 - photo.h / photo.w) / 2, 0, photo.h / photo.w, 1] : [0, 0.3 * (1 - photo.w / photo.h), 1, photo.w / photo.h];
				st.items.push({ order: i, rank: p.rank, wx: p.wx, wy: p.wy, typeCode: p.typeCode, name, url: photo.url, uv, alpha: 0, hover: 0, sx: 0, sy: 0, r: 0 });
			}
			st.items.sort((x, y) => x.order - y.order);
		} catch (err) {
			console.warn('Photos of related species unavailable', err);
		} finally {
			if (st.stamp === stamp) {
				st.busy = false;
				st.answered++;
				requestRender();
			}
		}
	}

	/**
	 * Once the view is at rest: asks for the partners on screen, best ranked
	 * first, that would have room for a photo where they are.
	 */
	function askForView(taken: [number, number, number][], size: number) {
		const st = partnerDiscs;
		if (st.busy || cam.moving || dragging || !layersOn.has('relationships') || !selected || st.stamp !== `${selected.a}:${selected.b}` || !st.partners.length) return;
		const z = cam.view.zoom;
		const view = `${cam.view.x},${cam.view.y},${z},${cam.vw},${cam.vh}`;
		const scan = `${view},${st.answered}`;
		if (scan === st.scanned) return;
		st.scanned = scan;
		if (view !== st.restView) {
			st.restView = view;
			st.restBatches = 0;
		}
		if (st.restBatches >= VIEW_BATCHES) return;
		if (st.restBatches && !st.items.length) return;
		const room = taken.slice();
		const onScreen = (x: number, y: number) => x > -size && x < cam.vw + size && y > -size && y < cam.vh + size;
		for (const d of st.items) if (onScreen(d.sx, d.sy)) room.push([d.sx, d.sy, size]);
		const picks: number[] = [];
		for (let i = 0; i < st.partners.length && picks.length < VIEW_BATCH; i++) {
			if (st.asked[i]) continue;
			const p = st.partners[i];
			const sx = (p.wx - cam.view.x) * z + cam.vw / 2;
			const sy = (p.wy - cam.view.y) * z + cam.vh / 2;
			if (!onScreen(sx, sy)) continue;
			if (room.some(([x, y, r]) => Math.hypot(sx - x, sy - y) < size + r + 3)) continue;
			room.push([sx, sy, size]);
			picks.push(i);
		}
		if (picks.length) {
			st.restBatches++;
			void askPartners(st.stamp, picks);
		} else if (!st.answered) {
			// No partners here: bring back the normal discs and try again on a new view.
			st.answered++;
			requestRender();
		}
	}

	/** Whether the selection's partners have the map's photos to themselves (from when they are asked for, unless the first batch finds none). */
	function partnerMode(): boolean {
		const st = partnerDiscs;
		return (
			layersOn.has('relationships') &&
			!!selected &&
			st.stamp === `${selected.a}:${selected.b}` &&
			st.partners.length > 0 &&
			(!st.answered || st.items.length > 0)
		);
	}

	function partnerTexOf(d: PartnerDisc): Tex | null {
		const t = partnerTex.get(d.url);
		if (t && typeof t === 'object') {
			t.used = frameNo;
			return t;
		}
		if (!t && partnerTexLoads < 8) {
			partnerTex.set(d.url, 'loading');
			partnerTexLoads++;
			loadTexture(d.url)
				.then((tex) => {
					partnerTex.set(d.url, tex);
					evict(partnerTex, 16);
				})
				.catch(() => failedPhoto(partnerTex, d.url))
				.finally(() => {
					partnerTexLoads--;
					requestRender();
				});
		}
		return null;
	}

	/** Places the partners' photos for this frame and eases each in or out. */
	function updatePartnerDiscs(dt: number): boolean {
		const on = partnerMode();
		const z = cam.view.zoom;
		const k = 1 - Math.exp(-dt / 110);
		const kMark = 1 - Math.exp(-dt / 130);
		// (smallish, so that as many fit as can)
		const size = (16 + 13 * smoothstep(1.5, 40, z)) * discScale();
		// what they must keep clear of: the photos still shown, and the selection's own cell, where its links meet
		const taken: [number, number, number][] = [];
		for (const md of shownMedals) taken.push([md.sx, md.sy, md.rpx]);
		if (selected && selected.b - selected.a <= 64) {
			const r0 = selected.a;
			taken.push([(col[r0] + 0.5 * (row[r0] & 1) - cam.view.x) * z + cam.vw / 2, (row[r0] * SQRT3_2 - cam.view.y) * z + cam.vh / 2, 6]);
		}
		let animating = false;
		// the selection's own photo, on its cell (whether or not its links are shown): large, the
		// centre of attention, and pulsing (so drawn afresh every frame while it shows)
		const self = selfDisc.item;
		if (self) {
			const r = (68 + 28 * smoothstep(1.5, 40, z)) * discScale();
			self.sx = (self.wx - cam.view.x) * z + cam.vw / 2;
			self.sy = (self.wy - cam.view.y) * z + cam.vh / 2;
			self.r = r;
			let want = !!selected && selfDisc.key === `${selected.a}:${selected.b}` && self.sx > -r && self.sx < cam.vw + r && self.sy > -r && self.sy < cam.vh + r;
			if (want) want = partnerTexOf(self) !== null;
			if (want) taken.push([self.sx, self.sy, r * 1.15]);
			const goal = want ? 1 : 0;
			if (self.alpha !== goal) {
				self.alpha += (goal - self.alpha) * k;
				if (Math.abs(goal - self.alpha) < 0.01) self.alpha = goal;
				else animating = true;
			}
		}
		for (const d of partnerDiscs.items) {
			const hGoal = hover?.species && hover.a === d.rank ? 1 : 0;
			if (d.hover !== hGoal) {
				d.hover += (hGoal - d.hover) * kMark;
				if (Math.abs(hGoal - d.hover) < 0.01) d.hover = hGoal;
				else animating = true;
			}
			d.sx = (d.wx - cam.view.x) * z + cam.vw / 2;
			d.sy = (d.wy - cam.view.y) * z + cam.vh / 2;
			d.r = size * (1 + 0.06 * d.hover);
			let want = on && d.sx > -size && d.sx < cam.vw + size && d.sy > -size && d.sy < cam.vh + size;
			if (want) want = partnerTexOf(d) !== null;
			if (want) {
				for (const [x, y, r] of taken) {
					if (Math.hypot(d.sx - x, d.sy - y) < size + r + 3) {
						want = false;
						break;
					}
				}
			}
			if (want) taken.push([d.sx, d.sy, size]);
			const goal = want ? 1 : 0;
			if (d.alpha !== goal) {
				d.alpha += (goal - d.alpha) * k;
				if (Math.abs(goal - d.alpha) < 0.01) d.alpha = goal;
				else animating = true;
			}
		}
		askForView(taken, size);
		return animating;
	}

	/** Whether the selection's own photo (see selfDisc) is at this point of the screen. */
	function selfDiscAt(sx: number, sy: number): boolean {
		const d = selfDisc.item;
		return !!d && d.alpha >= 0.5 && Math.hypot(d.sx - sx, d.sy - sy) <= d.r;
	}

	function partnerAt(sx: number, sy: number): PartnerDisc | null {
		for (let i = partnerDiscs.items.length - 1; i >= 0; i--) {
			const d = partnerDiscs.items[i];
			if (d.alpha >= 0.5 && Math.hypot(d.sx - sx, d.sy - sy) <= d.r) return d;
		}
		return null;
	}

	/** rim colour of a partner's photo: that of their link on the map */
	const rimOf = (typeCode: number): [number, number, number] =>
		typeCode < 0 ? [0.95, 0.84, 0.52] : typeCode >= 12 ? [0.38, 0.88, 0.3] : typeCode >= 6 ? [0.98, 0.29, 0.26] : [0.43, 0.91, 0.66];

	function drawPartnerDiscs(ratio: number, now: number): void {
		const g = gl!;
		const shown = partnerDiscs.items.filter((d) => d.alpha > 0.01);
		// (the selection's own photo last, on top)
		if (selfDisc.item && selfDisc.item.alpha > 0.01) shown.push(selfDisc.item);
		if (!shown.length) return;
		g.useProgram(medalProg);
		g.bindVertexArray(medalVao);
		g.enable(g.BLEND);
		g.blendFunc(g.ONE, g.ONE_MINUS_SRC_ALPHA);
		g.uniform2f(medalU.uRes, canvas.width, canvas.height);
		g.uniform1f(medalU.uPx, ratio);
		g.uniform1i(medalU.uTex, 0);
		g.uniform1i(medalU.uProfile, 1);
		g.uniform2f(medalU.uWeb, web.mix, web.show);
		g.activeTexture(g.TEXTURE1);
		g.bindTexture(g.TEXTURE_2D_ARRAY, profileTex);
		g.activeTexture(g.TEXTURE0);
		g.bindBuffer(g.ARRAY_BUFFER, instBuf);
		const one = new Float32Array(INST);
		for (const d of shown) {
			const t = partnerTex.get(d.url);
			if (!t || typeof t !== 'object') continue;
			t.used = frameNo;
			const r = d.r * (0.86 + 0.14 * d.alpha) * ratio;
			one[0] = d.sx * ratio;
			one[1] = d.sy * ratio;
			one[2] = r;
			one[3] = d.alpha;
			one.set(d.uv, 4);
			one[8] = one[9] = one[10] = 0.5;
			one[11] = 1; // (only placed once its photo is in)
			one[12] = 0; // a plain round edge
			one[13] = 0;
			one[14] = Math.min(shadowReach(2) * discScale(), 0.5 * d.r) * ratio;
			one[15] = d.typeCode < 0 ? 1 : d.hover;
			one[16] = 0; // (row 0 of the web outlines is flat)
			one[17] = 0;
			const [cr, cg, cb] = rimOf(d.typeCode);
			g.uniform4f(medalU.uRimTint, cr, cg, cb, 0.9);
			// (the selection's own photo pulses, its ring of light reaching a third of its radius past the edge)
			if (d.typeCode < 0) g.uniform4f(medalU.uPulse, stillMotion.matches ? 0 : (now % PULSE_MS) / PULSE_MS, (0.35 * d.r + 6) * ratio, d.alpha, 0);
			else g.uniform4f(medalU.uPulse, 0, 0, 0, 0);
			g.bindTexture(g.TEXTURE_2D, t.tex);
			g.bufferData(g.ARRAY_BUFFER, one, g.DYNAMIC_DRAW);
			g.drawArraysInstanced(g.TRIANGLE_STRIP, 0, 4, 1);
		}
		g.uniform4f(medalU.uRimTint, 0, 0, 0, 0);
		g.uniform4f(medalU.uPulse, 0, 0, 0, 0);
		g.disable(g.BLEND);
		g.bindVertexArray(null);
	}

	// Web-style outlines live in a texture, a row of heights round the edge for
	// each photo, laid out again only when one of the photo's lines comes or goes.
	const profileTex = gl.createTexture()!;
	// A texture array keeps every page within the WebGL 2 minimum size,
	// even with more than 10,000 photos. Row zero stays flat for partners.
	const PAGE_HEIGHT = 1024;
	let profileRows = 0;
	const profile = new Uint8Array(PROFILE_SIZE);
	// (a photo's lines while its outline is being laid out: which way each leaves, how far
	// it has appeared, the child it runs to if it is not the one up to the parent, and
	// half the stretch of edge it turns out to have to itself)
	let lineAngle = new Float32Array(128);
	let linePull = new Float32Array(128);
	let lineHalf = new Float32Array(128);
	const lineKid: (Medal | null)[] = [];
	/** Adds how far a line has appeared to the fingerprint of a photo's lines. */
	const stamped = (stamp: number, pull: number) => (Math.imul(stamp, 31) + Math.round(pull * 255) + 1) | 0;

	/** Makes room in the texture for every photo there is; leaves it bound to texture unit 1. */
	function sizeProfiles() {
		const g = gl!;
		g.activeTexture(g.TEXTURE1);
		g.bindTexture(g.TEXTURE_2D_ARRAY, profileTex);
		if (rows <= profileRows) return;
		// (a new sheet is flat until each row is laid out)
		const pages = Math.ceil(rows / PAGE_HEIGHT);
		profileRows = pages * PAGE_HEIGHT;
		g.texImage3D(g.TEXTURE_2D_ARRAY, 0, g.R8, PROFILE_SIZE, PAGE_HEIGHT, pages, 0, g.RED, g.UNSIGNED_BYTE, null);
		g.texParameteri(g.TEXTURE_2D_ARRAY, g.TEXTURE_MIN_FILTER, g.LINEAR);
		g.texParameteri(g.TEXTURE_2D_ARRAY, g.TEXTURE_MAG_FILTER, g.LINEAR);
		g.texParameteri(g.TEXTURE_2D_ARRAY, g.TEXTURE_WRAP_S, g.REPEAT);
		g.texParameteri(g.TEXTURE_2D_ARRAY, g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE);
		for (const md of medals) md.stamp = -1;
	}
	sizeProfiles();
	gl.activeTexture(gl.TEXTURE0);

	/** Brings the web-style outline of every photo being drawn up to date. */
	function updateProfiles() {
		const g = gl!;
		sizeProfiles();
		for (const md of medals) {
			if (md.alpha <= 0.01) continue;
			if (md.kids.length + 1 > lineAngle.length) {
				lineAngle = new Float32Array(md.kids.length * 2);
				linePull = new Float32Array(md.kids.length * 2);
				lineHalf = new Float32Array(md.kids.length * 2);
			}
			// its lines, and a fingerprint of how far each has appeared
			let n = 0;
			let stamp = 0;
			const up = md.parent;
			if (up) {
				stamp = stamped(stamp, up.live);
				if (up.live > 0.002) {
					lineAngle[n] = md.up;
					linePull[n] = up.live;
					lineKid[n++] = null;
				}
			}
			for (const kid of md.kids) {
				stamp = stamped(stamp, kid.live);
				if (kid.live <= 0.002) continue;
				lineAngle[n] = kid.up + Math.PI;
				linePull[n] = kid.live;
				lineKid[n++] = kid;
			}
			if (stamp === md.stamp) continue;
			md.stamp = stamp;
			webProfile(lineAngle, linePull, n, profile, lineHalf);
			g.texSubImage3D(g.TEXTURE_2D_ARRAY, 0, 0, md.row % PAGE_HEIGHT, Math.floor(md.row / PAGE_HEIGHT), PROFILE_SIZE, 1, 1, g.RED, g.UNSIGNED_BYTE, profile);
			// (each child's line is drawn no wider, where it leaves, than its crest has room for)
			for (let i = 0; i < n; i++) {
				const kid = lineKid[i];
				if (kid) kid.room = lineHalf[i];
			}
		}
		g.activeTexture(g.TEXTURE0);
	}

	/**
	 * Draws the web's lines, each from a parent's photo to a child's, as far as
	 * both have appeared. Every line is thick at the parent and fine at the
	 * child. Those that lead down to the selection are lit, and dashes of light
	 * run down them: returns true while any such line is in motion.
	 */
	function drawLinks(ratio: number, amount: number, now: number): boolean {
		const g = gl!;
		/** How far off screen a point is, in CSS pixels. */
		const outside = (x: number, y: number) => Math.hypot(Math.max(0, -x, x - cam.vw), Math.max(0, -y, y - cam.vh));
		let n = 0;
		let lit = false;
		// (the lit lines last, so that they lie over the rest)
		for (let pass = 0; pass < 2; pass++) {
			for (const md of medals) {
				const up = md.parent;
				if (!up || md.lit > 0.01 !== (pass === 1)) continue;
				const pull = md.live * up.live;
				if (pull < 0.01) continue;
				// (updateMedals has just placed both ends, on screen or off)
				const dx = md.sx - up.sx;
				const dy = md.sy - up.sy;
				const far = Math.hypot(dx, dy);
				const r0 = up.rpx * (0.86 + 0.14 * up.alpha);
				const r1 = md.rpx * (0.86 + 0.14 * md.alpha);
				if (far <= r0 + r1) continue;
				// from crest to crest, tucked just under each
				const x0 = up.sx + (dx / far) * (r0 - 1);
				const y0 = up.sy + (dy / far) * (r0 - 1);
				const x1 = md.sx - (dx / far) * (r1 - 1);
				const y1 = md.sy - (dy / far) * (r1 - 1);
				if (Math.max(x0, x1) < -8 || Math.min(x0, x1) > cam.vw + 8 || Math.max(y0, y1) < -8 || Math.min(y0, y1) > cam.vh + 8) continue;
				// A line that only passes through, both its photos far out of view, says
				// little here: it fades the further off the nearer of them is. (Not a lit one.)
				const off = Math.min(outside(x0, y0), outside(x1, y1));
				const seen = 1 - smoothstep(0, 0.45 * Math.min(cam.vw, cam.vh), off);
				if (seen <= 0.01 && pass === 0) continue;
				if ((n + 1) * LINK > linkData.length) {
					const bigger = new Float32Array(linkData.length * 2);
					bigger.set(linkData);
					linkData = bigger;
				}
				// very light; a little less so for the photo being pointed at or selected, and the ones it is joined to
				const warm = Math.max(md.hover, md.sel, up.hover, up.sel);
				const o = n++ * LINK;
				linkData[o] = x0 * ratio;
				linkData[o + 1] = y0 * ratio;
				linkData[o + 2] = x1 * ratio;
				linkData[o + 3] = y1 * ratio;
				linkData[o + 4] = pull * amount * seen * (0.3 + 0.4 * warm);
				// Half its width where it leaves the parent, and where it reaches the
				// child. Where the parent has a crowd of children that way, there is
				// room at its edge only for fine lines: they would run into one mass.
				const thick = clamp(0.3 * md.room * r0, 0.38, 1.3);
				linkData[o + 5] = (thick + 0.3 * warm + 1.4 * md.lit) * ratio;
				linkData[o + 6] = (0.38 + 0.12 * warm + 0.8 * md.lit) * ratio;
				linkData[o + 7] = md.lit * pull * amount;
				if (pass === 1) lit = true;
			}
		}
		if (!n) return false;
		g.useProgram(linkProg);
		g.bindVertexArray(linkVao);
		g.enable(g.BLEND);
		g.blendFunc(g.ONE, g.ONE_MINUS_SRC_ALPHA);
		g.uniform2f(linkU.uRes, canvas.width, canvas.height);
		g.uniform1f(linkU.uPx, ratio);
		// the dashes run at 34 CSS pixels a second, and repeat every 18
		g.uniform1f(linkU.uFlow, ((now * 0.034) % 18) * ratio);
		g.uniform1f(linkU.uMotion, cam.instant ? 0 : 1);
		g.bindBuffer(g.ARRAY_BUFFER, linkBuf);
		g.bufferData(g.ARRAY_BUFFER, linkData.subarray(0, n * LINK), g.DYNAMIC_DRAW);
		g.drawArraysInstanced(g.TRIANGLE_STRIP, 0, 4, n);
		g.disable(g.BLEND);
		g.bindVertexArray(null);
		return lit && !cam.instant;
	}

	function resize() {
		const rect = canvas.getBoundingClientRect();
		const first = cam.vw <= 1;
		const oldHome = first ? null : homeView();
		const wasHome = oldHome && Math.abs(Math.log(cam.view.zoom / oldHome.zoom)) < 0.02;
		cam.setViewport(rect.width, rect.height);
		sizeBuffer();
		const home = homeView();
		cam.minZoom = home.zoom * 0.72;
		if (first || wasHome) cam.jump(home);
		scheduleCallouts();
		requestRender();
	}

	/** When the first frame was drawn; photos arrive one after another just after it. */
	let firstFrame = 0;
	/** Tiles still to fetch: for discs on screen without their photo, and for discs about to appear. */
	let tilesNow: Medal[] = [];
	let tilesSoon: Medal[] = [];
	/** Tiles for the view a flight is heading to: fetched while it is still in the air. */
	let tilesAhead: string[] = [];

	function fetchAhead(dest: View) {
		const z = dest.zoom;
		const ahead: Medal[] = [];
		for (const md of medals) {
			const m = md.m;
			if (m.b === undefined || !m.img || !('t' in m.img) || z < m.b || tiles.has(m.key)) continue;
			const sx = (m.x - dest.x) * z + cam.vw / 2;
			const sy = (m.y - dest.y) * z + cam.vh / 2;
			if (sx > -60 && sx < cam.vw + 60 && sy > -60 && sy < cam.vh + 60) ahead.push(md);
		}
		tilesAhead = ahead.map((md) => md.m.key); // `medals` runs largest group first: so do these
		loadTiles(tilesAhead);
	}

	/** The least radius, in CSS pixels on a full-size screen, of a photo on the selection's path shown before its zoom. */
	const FORCED_MIN = 15;

	function updateMedals(dt: number, now: number): boolean {
		const z = cam.view.zoom;
		const scale = discScale();
		const k = 1 - Math.exp(-dt / 110);
		const kMark = 1 - Math.exp(-dt / 130);
		const chosen = selected ? medalByRange.get(`${selected.a}:${selected.b - selected.a}`) : undefined;
		// while the photos of the selection's partners are on the map, the usual ones make way (all but those on its path)
		const partnersOn = partnerMode();
		// The photos on the way down to the selection are shown whatever the zoom.
		// Before its own zoom one may overlap others, which then make way for it
		// (and it is drawn at least FORCED_MIN across, so that it can be made out).
		const early: [number, number, number][] = [];
		if (selected) {
			for (const md of pathMedals) {
				const m = md.m;
				if (m.b === undefined || z >= m.b) continue;
				const rpx = Math.max(Math.min(m.r * z, md.cap * scale), Math.min(md.cap, FORCED_MIN) * scale);
				early.push([(m.x - cam.view.x) * z + cam.vw / 2, (m.y - cam.view.y) * z + cam.vh / 2, rpx]);
			}
		}
		let animating = false;
		const shown: Medal[] = [];
		tilesNow = [];
		tilesSoon = [];
		for (const md of medals) {
			const m = md.m;
			if (m.b === undefined) continue; // too large to have a disc of its own
			const forced = !!selected && pathMedals.has(md);
			if (!forced && z < m.b * 0.7 && md.alpha === 0) {
				md.sel = 0; // (out of sight: it takes its mark afresh when it next appears)
				md.desat = selected && !pathMedals.has(md) ? 1 : 0;
				md.live = 0;
				md.lit = 0;
				continue;
			}
			// (its lines in the web run to photos that may be off screen: this is its part in them)
			const lGoal = z >= m.b || forced ? 1 : 0;
			if (md.live !== lGoal) {
				md.live += (lGoal - md.live) * k;
				if (Math.abs(lGoal - md.live) < 0.01) md.live = lGoal;
				else animating = true;
			}
			let rpx = Math.min(m.r * z, md.cap * scale);
			if (forced && z < m.b) rpx = Math.max(rpx, Math.min(md.cap, FORCED_MIN) * scale);
			const sx = (m.x - cam.view.x) * z + cam.vw / 2;
			const sy = (m.y - cam.view.y) * z + cam.vh / 2;
			md.sx = sx;
			md.sy = sy;
			md.rpx = rpx;
			// Once the zoom reaches the level a disc was given, it is clear of every
			// other disc from there on: it appears, and stays.
			const onScreen = sx > -rpx - 24 && sx < cam.vw + rpx + 24 && sy > -rpx - 24 && sy < cam.vh + rpx + 24;
			const want =
				onScreen &&
				(forced || (z >= m.b && !partnersOn && !early.some(([x, y, r]) => Math.hypot(sx - x, sy - y) < rpx + r + 3)));
			if (want) shown.push(md);
			// Fetch a tile a little before its disc is due, and a little beyond the screen's edge.
			if (m.img && 't' in m.img && !tiles.has(m.key) && (!partnersOn || forced)) {
				const margin = 260;
				if (want) tilesNow.push(md);
				else if (sx > -margin && sx < cam.vw + margin && sy > -margin && sy < cam.vh + margin) tilesSoon.push(md);
			}
			// opening flourish: biggest groups first, a beat apart
			const waiting = want && now - firstFrame < shown.length * 14;
			if (waiting) animating = true;
			const goal = want && !waiting ? 1 : 0;
			if (md.alpha !== goal) {
				md.alpha += (goal - md.alpha) * k;
				if (Math.abs(goal - md.alpha) < 0.01) md.alpha = goal;
				else animating = true;
			}
			const hGoal = hover?.medal === md ? 1 : 0;
			if (md.hover !== hGoal) {
				md.hover += (hGoal - md.hover) * kMark;
				if (Math.abs(hGoal - md.hover) < 0.01) md.hover = hGoal;
				else animating = true;
			}
			const sGoal = md === chosen ? 1 : 0;
			if (md.sel !== sGoal) {
				md.sel += (sGoal - md.sel) * kMark;
				if (Math.abs(sGoal - md.sel) < 0.01) md.sel = sGoal;
				else animating = true;
			}
			const litGoal = lineage.has(md) ? 1 : 0;
			if (md.lit !== litGoal) {
				md.lit += (litGoal - md.lit) * kMark;
				if (Math.abs(litGoal - md.lit) < 0.01) md.lit = litGoal;
				else animating = true;
			}
			const desatGoal = selected && !pathMedals.has(md) ? 1 : 0;
			if (md.desat !== desatGoal) {
				md.desat += (desatGoal - md.desat) * kMark;
				if (Math.abs(desatGoal - md.desat) < 0.01) md.desat = desatGoal;
				else animating = true;
			}
		}
		shownMedals = shown;
		return animating;
	}

	/** Draws the photo discs. Returns true while a photo is still fading in. */
	function drawMedals(ratio: number, dt: number): boolean {
		const g = gl!;
		let fading = false;
		g.useProgram(medalProg);
		g.bindVertexArray(medalVao);
		g.enable(g.BLEND);
		g.blendFunc(g.ONE, g.ONE_MINUS_SRC_ALPHA);
		g.uniform2f(medalU.uRes, canvas.width, canvas.height);
		g.uniform1f(medalU.uPx, ratio);
		g.uniform1i(medalU.uTex, 0);
		g.uniform1i(medalU.uProfile, 1);
		g.uniform2f(medalU.uWeb, web.mix, web.show);
		g.uniform4f(medalU.uRimTint, 0, 0, 0, 0);
		g.activeTexture(g.TEXTURE1);
		g.bindTexture(g.TEXTURE_2D_ARRAY, profileTex);
		g.activeTexture(g.TEXTURE0);
		const scale = discScale();

		let run = 0;
		let runTex: WebGLTexture | null = null;
		const flush = () => {
			if (!run || !runTex) return;
			g.bindTexture(g.TEXTURE_2D, runTex);
			g.bindBuffer(g.ARRAY_BUFFER, instBuf);
			g.bufferData(g.ARRAY_BUFFER, instData.subarray(0, run * INST), g.DYNAMIC_DRAW);
			g.drawArraysInstanced(g.TRIANGLE_STRIP, 0, 4, run);
			run = 0;
		};
		// Smallest first, so that the larger groups sit on top; then the photos on
		// the way down to the selection, outermost first, so that each (shown
		// before its zoom, it may overlap) sits on the one around it.
		const order: Medal[] = [];
		for (let i = medals.length - 1; i >= 0; i--) if (medals[i].alpha > 0.01 && !pathMedals.has(medals[i])) order.push(medals[i]);
		for (const md of medals) if (md.alpha > 0.01 && pathMedals.has(md)) order.push(md);
		for (const md of order) {
			const m = md.m;
			const r = md.rpx * (0.86 + 0.14 * md.alpha) * (1 + 0.035 * md.hover) * ratio;
			let tex: WebGLTexture = blankTex;
			let u0 = 0;
			let v0 = 0;
			let us = 1;
			let vs = 1;
			let has = 0;
			if (m.img && 't' in m.img) {
				const tile = tileTex(m.key);
				if (tile) {
					tex = tile.tex;
					has = 1;
					if (m.img.c) [u0, v0, us, vs] = m.img.c;
				}
			} else if (m.img) {
				const hero = m.img.hero && r > 56 ? heroTex(m.key) : null;
				const oldHero = m.img.hero ? heroes.get(m.key) : undefined;
				if (hero) {
					tex = hero.tex;
					has = 1;
				} else if (oldHero && typeof oldHero === 'object') {
					tex = oldHero.tex;
					has = 1;
				} else if (atlasCfg) {
					const page = pageTex(m.img.a);
					if (page) {
						const pitch = atlasCfg.cell + atlasCfg.gutter * 2;
						const per = Math.floor(atlasCfg.pageSize / pitch);
						tex = page.tex;
						u0 = ((m.img.i % per) * pitch + atlasCfg.gutter) / atlasCfg.pageSize;
						v0 = (Math.floor(m.img.i / per) * pitch + atlasCfg.gutter) / atlasCfg.pageSize;
						us = vs = atlasCfg.cell / atlasCfg.pageSize;
						has = 1;
					}
				}
			}
			if (tex !== runTex) {
				flush();
				runTex = tex;
			}
			if ((run + 1) * INST > instData.length) {
				const bigger = new Float32Array(instData.length * 2);
				bigger.set(instData);
				instData = bigger;
			}
			const o = run * INST;
			instData[o] = md.sx * ratio;
			instData[o + 1] = md.sy * ratio;
			instData[o + 2] = r;
			instData[o + 3] = md.alpha;
			instData[o + 4] = u0;
			instData[o + 5] = v0;
			instData[o + 6] = us;
			instData[o + 7] = vs;
			instData[o + 8] = md.tint[0];
			instData[o + 9] = md.tint[1];
			instData[o + 10] = md.tint[2];
			if (has && md.photo < 1) {
				md.photo = Math.min(1, md.photo + dt / 160);
				if (md.photo < 1) fading = true;
			} else if (!has) {
				md.photo = 0;
			}
			instData[o + 11] = md.photo;
			instData[o + 12] = md.waves;
			instData[o + 13] = md.dip;
			// (a photo that is still small keeps its shadow in proportion)
			instData[o + 14] = Math.min(md.reach * scale, 0.5 * md.rpx) * ratio;
			instData[o + 15] = md.sel;
			instData[o + 16] = md.row;
			instData[o + 17] = md.desat;
			run++;
		}
		flush();
		g.disable(g.BLEND);
		g.bindVertexArray(null);
		// Missing tiles: where a flight is heading first, then what is on screen
		// (largest first), then what is about to appear.
		if (!cam.moving) tilesAhead = [];
		if (tilesAhead.length || tilesNow.length || tilesSoon.length) {
			tilesNow.sort((a, b) => b.rpx - a.rpx);
			loadTiles([...tilesAhead, ...[...tilesNow, ...tilesSoon].map((md) => md.m.key)]);
		}
		return fading;
	}

	/** A copy of the map as last drawn, and what it was drawn showing (see frame). */
	const mapCopy = { frame: gl.createFramebuffer()!, tex: gl.createTexture()!, w: 0, h: 0, ok: false, shows: '' };

	void outlines.then((detail) => {
		if (!detail) return;
		const { borders, mips } = detail;
		gl.activeTexture(gl.TEXTURE0);
		gl.bindTexture(gl.TEXTURE_2D, borderTex);
		gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, W, H, 0, gl.RGBA, gl.UNSIGNED_BYTE, borders);
		mips.forEach((lv, i) => gl.texImage2D(gl.TEXTURE_2D, i + 1, gl.RGBA8, lv.w, lv.h, 0, gl.RGBA, gl.UNSIGNED_BYTE, lv.data));
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, mips.length);
		mapCopy.shows = '';
		requestRender();
	});

	function frame(now: number) {
		raf = 0;
		frameNo++;
		const dt = last ? Math.min(64, now - last) : 16;
		last = now;
		const g = gl!;
		// Ignore loading, decorative frames, isolated stalls and background tabs.
		slowFrames = (cam.moving || dragging) && dt > 36 && !document.hidden ? slowFrames + 1 : 0;
		if (slowFrames >= 12 && canvas.width > cam.vw) {
			resolution = Math.max(1, canvas.width / cam.vw - 0.5);
			sizeBuffer();
			slowFrames = 0;
		}
		const ratio = canvas.width / cam.vw;

		let animating = cam.update(now, dt);
		if (animating) {
			onViewChange();
			if (pointer && !dragging) refreshHover();
		}
		if (!firstFrame) firstFrame = now;
		syncSelectionRelations();
		if (updateMedals(dt, now)) animating = true;
		if (updatePartnerDiscs(dt)) animating = true;
		// the highlight under the pointer eases in; the one left behind eases out
		const ease = 1 - Math.exp(-dt / 140);
		const nowGoal = hover ? 1 : 0;
		if (glow.nowAmt !== nowGoal) {
			glow.nowAmt += (nowGoal - glow.nowAmt) * ease;
			if (Math.abs(nowGoal - glow.nowAmt) < 0.004) glow.nowAmt = nowGoal;
			else animating = true;
		}
		if (glow.oldAmt !== 0) {
			glow.oldAmt -= glow.oldAmt * ease;
			if (glow.oldAmt < 0.004) glow.oldAmt = 0;
			else animating = true;
		}
		// so does the outline of what is selected (a new selection starts afresh)
		if (selected && (mark.range[0] !== selected.a + 1 || mark.range[1] !== selected.b + 1)) {
			mark.range = [selected.a + 1, selected.b + 1];
			mark.amt = 0;
		}
		const markGoal = selected ? 1 : 0;
		if (mark.amt !== markGoal) {
			mark.amt += (markGoal - mark.amt) * ease;
			if (Math.abs(markGoal - mark.amt) < 0.004) mark.amt = markGoal;
			else animating = true;
		}
		if (mark.focus !== markGoal) {
			mark.focus += (markGoal - mark.focus) * ease;
			if (Math.abs(markGoal - mark.focus) < 0.004) mark.focus = markGoal;
			else animating = true;
		}
		// the web style eases over when it is switched to or from, and its lines
		// come in once the opening photos have settled
		const webGoal = edges === 'web' ? 1 : 0;
		if (web.mix !== webGoal) {
			web.mix += (webGoal - web.mix) * ease;
			if (Math.abs(webGoal - web.mix) < 0.004) web.mix = webGoal;
			else animating = true;
		}
		web.show = smoothstep(0, 600, now - firstFrame - 700);
		if (web.show < 1 && web.mix > 0) animating = true;
		for (const l of LAYERS) {
			const goal = layersOn.has(l.id) ? 1 : 0;
			if (layerAmt[l.id] !== goal) {
				layerAmt[l.id] += (goal - layerAmt[l.id]) * ease;
				if (Math.abs(goal - layerAmt[l.id]) < 0.004) layerAmt[l.id] = goal;
				else animating = true;
			}
		}

		// The map is worked out afresh only when what it shows has changed: the
		// view, the highlight under the pointer or the selection's outline.
		// Otherwise (a photo fading in, a lit line in motion) the frame starts from
		// the copy kept of it, which costs next to nothing.
		g.viewport(0, 0, canvas.width, canvas.height);
		if (mapCopy.w !== canvas.width || mapCopy.h !== canvas.height) {
			mapCopy.w = canvas.width;
			mapCopy.h = canvas.height;
			mapCopy.shows = '';
			g.activeTexture(g.TEXTURE0);
			g.bindTexture(g.TEXTURE_2D, mapCopy.tex);
			g.texImage2D(g.TEXTURE_2D, 0, g.RGBA8, mapCopy.w, mapCopy.h, 0, g.RGBA, g.UNSIGNED_BYTE, null);
			g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, g.NEAREST);
			g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAG_FILTER, g.NEAREST);
			g.bindFramebuffer(g.FRAMEBUFFER, mapCopy.frame);
			g.framebufferTexture2D(g.FRAMEBUFFER, g.COLOR_ATTACHMENT0, g.TEXTURE_2D, mapCopy.tex, 0);
			// (should a copy that size be refused, the map is simply drawn straight to the screen every time)
			mapCopy.ok = g.checkFramebufferStatus(g.FRAMEBUFFER) === g.FRAMEBUFFER_COMPLETE;
		}
		const shows = `${cam.view.x},${cam.view.y},${cam.view.zoom},${glow.now},${glow.old},${glow.nowAmt},${glow.oldAmt},${glow.nowDim},${glow.oldDim},${mark.range},${mark.amt},${mark.focus},${layerAmt.symbiosis.toFixed(3)}`;
		if (!mapCopy.ok || shows !== mapCopy.shows) {
			mapCopy.shows = shows;
			g.bindFramebuffer(g.FRAMEBUFFER, mapCopy.ok ? mapCopy.frame : null);
			g.useProgram(quadProg);
			g.bindVertexArray(quadVao);
			g.uniform2f(mapU.uRes, canvas.width, canvas.height);
			g.uniform2f(mapU.uCenter, cam.view.x, cam.view.y);
			g.uniform1f(mapU.uZoom, cam.view.zoom * ratio);
			g.uniform1f(mapU.uPx, ratio);
			g.uniform1f(mapU.uLayerDim, layerAmt.symbiosis * (1 - mark.focus));
			g.uniform2f(mapU.uGrid, W, H);
			g.uniform4f(mapU.uHover, glow.now[0], glow.now[1], glow.old[0], glow.old[1]);
			g.uniform4f(mapU.uHoverAmt, glow.nowAmt, glow.oldAmt, glow.nowDim, glow.oldDim);
			g.uniform4f(mapU.uSelect, mark.range[0], mark.range[1], mark.amt, mark.focus);
			g.activeTexture(g.TEXTURE0);
			g.bindTexture(g.TEXTURE_2D, colorTex);
			g.uniform1i(mapU.uColor, 0);
			g.activeTexture(g.TEXTURE1);
			g.bindTexture(g.TEXTURE_2D, borderTex);
			g.uniform1i(mapU.uBorder, 1);
			g.activeTexture(g.TEXTURE2);
			g.bindTexture(g.TEXTURE_2D, idxTex);
			g.uniform1i(mapU.uIdx, 2);
			g.drawArrays(g.TRIANGLES, 0, 3);
		}
		if (mapCopy.ok) {
			// (drawn rather than blitted across: in Chrome a blit onto the screen did
			// not survive the first draw that followed it, leaving the map black)
			g.bindFramebuffer(g.FRAMEBUFFER, null);
			g.useProgram(copyProg);
			g.bindVertexArray(quadVao);
			g.activeTexture(g.TEXTURE0);
			g.bindTexture(g.TEXTURE_2D, mapCopy.tex);
			g.uniform1i(copyU.uMap, 0);
			g.drawArrays(g.TRIANGLES, 0, 3);
		}

		// the web's lines lie on the map, under the photos they join
		let decorative = !!selfDisc.item && selfDisc.item.alpha > 0.01 && !stillMotion.matches;
		const webAmt = web.mix * web.show * (1 - 0.78 * layerAmt.symbiosis);
		if (web.mix > 0) {
			updateProfiles();
			if (webAmt > 0.004 && drawLinks(ratio, webAmt, now)) decorative = true;
		}
		// (the symbiosis web gives way to a selection's own relationships, where those are shown)
		const ambientAmt = layerAmt.symbiosis * (1 - mark.focus * layerAmt.relationships);
		if (ambientAmt > 0.004 && drawSymbiosisLayer(ratio, ambientAmt, now)) decorative = true;
		if (drawSelectionRelations(ratio, mark.amt * layerAmt.relationships, now)) decorative = true;
		if (drawMedals(ratio, dt)) animating = true;
		drawPartnerDiscs(ratio, now);
		if (updateCallouts(now)) animating = true;

		if (frameNo === 1) performance.mark('atlas:first-frame');
		if (animating) requestRender();
		else if (decorative) idleAnimation = window.setTimeout(requestRender, 25);
		else last = 0;
	}

	// ── photo chips (tooltip, trail, keyboard jump list): cut by rules made once
	// for every level. By depth they take the same outline as the group's photo
	// on the map; as a web they are plain discs, having no lines to meet.
	const edgeRules = document.createElement('style');
	edgeRules.textContent = edgeStyles((level) => `.atlas .photo[data-level="${level}"]`, '.atlas[data-edges="web"] .photo[data-level]');
	document.head.append(edgeRules);

	function chipStyle(el: HTMLElement, md: Medal, size: number) {
		const m = md.m;
		el.classList.add('photo');
		el.dataset.level = String(Math.min(md.depth, MAX_LEVEL));
		if (m.img && 't' in m.img) {
			el.style.backgroundImage = `url(${tileUrl(m.key)})`;
			el.style.backgroundSize = 'cover';
			el.style.backgroundPosition = 'center';
		} else if (m.img && atlasCfg) {
			const pitch = atlasCfg.cell + atlasCfg.gutter * 2;
			const per = Math.floor(atlasCfg.pageSize / pitch);
			const k = size / atlasCfg.cell;
			const x = ((m.img.i % per) * pitch + atlasCfg.gutter) * k;
			const y = (Math.floor(m.img.i / per) * pitch + atlasCfg.gutter) * k;
			el.style.backgroundImage = `url(${IMG}atlas-${m.img.a}.webp)`;
			el.style.backgroundSize = `${atlasCfg.pageSize * k}px`;
			el.style.backgroundPosition = `-${x}px -${y}px`;
		} else {
			el.style.backgroundColor = `rgb(${md.tint.map((v) => Math.round(v * 255)).join(' ')})`;
		}
	}

	// ── the trail: the groups that lead to what is selected (or, with nothing
	// selected, the groups that fill the view), one photo per step, ending in
	// the card for the selection itself.
	let trailKey = '?'; // not yet drawn
	let trailOpen = false; // a long trail shows all its steps
	let trailTimer = 0;
	let hashTimer = 0;
	const CHIP = 30;

	/** The photo groups that fill most of the view: the ones you would say you are "in". */
	function groupsInView(): Medal[] {
		const ins = inset();
		const COLS = 6;
		const ROWS = 4;
		const ranks: number[] = [];
		for (let j = 0; j < ROWS; j++) {
			for (let i = 0; i < COLS; i++) {
				const sx = ins[3] + ((i + 0.5) / COLS) * (cam.vw - ins[1] - ins[3]);
				const sy = ins[0] + ((j + 0.5) / ROWS) * (cam.vh - ins[0] - ins[2]);
				const [wx, wy] = cam.toWorld(sx, sy);
				ranks.push(rankAt(wx, wy));
			}
		}
		const need = Math.ceil(ranks.length * 0.7);
		const out: Medal[] = [];
		for (const md of medals) {
			const a = md.m.s;
			const b = a + md.m.n;
			let hits = 0;
			for (const r of ranks) if (r >= a && r < b) hits++;
			if (hits >= need) out.push(md);
		}
		return out;
	}

	function updateTrail() {
		const chain = selected
			? medals.filter((md) => md.m.s <= selected!.a && md.m.s + md.m.n >= selected!.b && md.m.n > selected!.b - selected!.a)
			: groupsInView();
		const key = `${selected ? `${selected.a}:${selected.b}` : ''}|${trailOpen ? 1 : 0}|${chain.map((c) => c.m.key).join('|')}`;
		if (key === trailKey) return;
		trailKey = key;
		path.replaceChildren();

		const step = (name: string, chip: HTMLElement, onClick: () => void, target?: Medal) => {
			const li = document.createElement('li');
			const b = document.createElement('button');
			b.type = 'button';
			b.className = 'crumb';
			b.setAttribute('aria-label', name); // (on a phone the name itself is not shown)
			const text = document.createElement('span');
			text.textContent = name;
			b.append(chip, text);
			b.addEventListener('click', onClick);
			if (target) {
				// point at a step to see its territory on the map
				b.addEventListener('pointerenter', (e) => e.pointerType === 'mouse' && setHover({ ...targetOfMedal(target), medal: null }));
				b.addEventListener('pointerleave', () => setHover(null));
			}
			li.append(b);
			path.append(li);
			return b;
		};

		const homeChip = document.createElement('i');
		homeChip.className = 'chip';
		homeChip.innerHTML =
			'<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M15.4 9.27C14.86 10.01 15.18 11.95 15.02 12.04C14.87 12.13 13.35 10.89 12.44 10.98A4.2 4.2 0 1 1 15.4 9.27ZM14.16 18.9C13.79 18.07 11.95 17.37 11.95 17.2C11.95 17.02 13.79 16.32 14.16 15.49A4.2 4.2 0 1 1 14.16 18.9ZM6.44 13.02C7.35 13.11 8.87 11.87 9.02 11.96C9.18 12.05 8.86 13.99 9.4 14.73A4.2 4.2 0 1 1 6.44 13.02Z"/></svg>';
		step('All', homeChip, goHome).classList.add('home');

		// A long lineage is folded in the middle until asked for.
		const fold = !trailOpen && chain.length > 7;
		const rows: (Medal | null)[] = fold ? [...chain.slice(0, 2), null, ...chain.slice(-4)] : chain;
		for (const md of rows) {
			const chip = document.createElement('i');
			chip.className = 'chip';
			if (!md) {
				chip.textContent = '⋯';
				const hidden = chain.length - 6;
				step(`${hidden} more`, chip, () => {
					trailOpen = true;
					updateTrail();
				}).classList.add('more');
				continue;
			}
			chipStyle(chip, md, CHIP);
			const b = step(md.m.label || md.m.sci || '', chip, () => open(targetOfMedal(md)), md);
			if (!md.m.label) b.classList.add('sci');
		}
		trail.classList.toggle('has-card', !!selected);
	}

	function onViewChange() {
		lastPick = null; // a double-click is two clicks on the same view
		clearTimeout(trailTimer);
		trailTimer = window.setTimeout(updateTrail, 90);
		clearTimeout(hashTimer);
		hashTimer = window.setTimeout(() => {
			const v = cam.view;
			const home = homeView();
			const atHome = Math.abs(Math.log(v.zoom / home.zoom)) < 0.02 && Math.hypot(v.x - home.x, v.y - home.y) * v.zoom < 4;
			const hash = atHome ? '' : `#${v.x.toFixed(1)},${v.y.toFixed(1)},${v.zoom.toFixed(3)}`;
			if (hash !== location.hash) history.replaceState(null, '', location.pathname + location.search + hash);
		}, 400);
	}

	// ── the card: the end of the trail, describing what is selected
	let creditsLoad: Promise<Record<string, Credit> | null> | null = null;
	const getCredits = () =>
		(creditsLoad ??= fetchText(`${DATA}credits.json.gz`)
			.then((text) => JSON.parse(text) as Record<string, Credit>)
			.catch(() => {
				creditsLoad = null;
				return null;
			}));
	let cardToken = 0;

	interface CardSlide {
		src: string;
		sharpSrc?: string;
		fallbackSrc?: string;
		alt: string;
		creditNodes: (string | Node)[];
	}
	let cardSlides: CardSlide[] = [];
	let cardSlideIdx = 0;
	let cardMatchIdx = 0;
	let cardMatchWord = '';
	let cardActiveToken = 0;

	function renderCardSlide(idx: number) {
		if (!cardSlides.length) return;
		cardSlideIdx = ((idx % cardSlides.length) + cardSlides.length) % cardSlides.length;
		const slide = cardSlides[cardSlideIdx];
		const token = cardActiveToken;
		const fig = card.querySelector<HTMLElement>('.card-photo')!;
		const img = card.querySelector<HTMLImageElement>('.card-photo img')!;
		const credit = card.querySelector<HTMLElement>('.card-credit')!;
		const relBox = card.querySelector<HTMLElement>('.card-relations');
		const prevBtn = card.querySelector<HTMLButtonElement>('.card-prev')!;
		const nextBtn = card.querySelector<HTMLButtonElement>('.card-next')!;
		const dots = card.querySelector<HTMLElement>('.card-dots')!;
		const jumpBtn = card.querySelector<HTMLButtonElement>('.card-match-jump')!;

		img.onload = () => {
			if (token === cardActiveToken) fig.hidden = false;
		};
		img.onerror = () => {
			if (token === cardActiveToken && slide.fallbackSrc && img.src !== slide.fallbackSrc) {
				img.src = slide.fallbackSrc;
			}
		};
		img.alt = slide.alt;
		img.src = slide.src;
		if (slide.sharpSrc) {
			const wantedIdx = cardSlideIdx;
			const sharp = new Image();
			sharp.onload = () => {
				if (token === cardActiveToken && cardSlideIdx === wantedIdx) {
					img.src = sharp.src;
					fig.hidden = false;
				}
			};
			sharp.src = slide.sharpSrc;
		}
		credit.replaceChildren(...slide.creditNodes);

		const multi = cardSlides.length > 1;
		prevBtn.hidden = !multi;
		nextBtn.hidden = !multi;
		dots.hidden = !multi;
		if (multi) {
			dots.replaceChildren();
			for (let i = 0; i < cardSlides.length; i++) {
				const dot = document.createElement('button');
				dot.type = 'button';
				dot.className = 'card-dot';
				if (i === cardSlideIdx) dot.classList.add('on');
				if (cardMatchIdx > 0 && i === cardMatchIdx) dot.classList.add('match');
				dot.setAttribute('aria-label', `Photo ${i + 1} of ${cardSlides.length}`);
				dot.addEventListener('click', (e) => {
					e.stopPropagation();
					renderCardSlide(i);
				});
				dots.append(dot);
			}
		}
		if (multi && cardMatchIdx > 0 && cardMatchIdx < cardSlides.length && cardSlideIdx !== cardMatchIdx) {
			jumpBtn.hidden = false;
			jumpBtn.textContent = `Matched${cardMatchWord ? ` “${cardMatchWord}”` : ''} · photo ${cardMatchIdx + 1}/${cardSlides.length} →`;
		} else {
			jumpBtn.hidden = true;
		}
	}

	function deselect() {
		cardToken++;
		cardActiveToken = cardToken;
		cardSlides = [];
		cardSlideIdx = 0;
		cardMatchIdx = 0;
		cardMatchWord = '';
		card.hidden = true;
		if (!selected) return;
		selected = null;
		markFact();
		syncLayerUi();
		findLineage();
		trailOpen = false;
		updateTrail();
		requestRender();
	}

	/**
	 * What a collage is made of: a line for each piece, naming the group it
	 * stands for and crediting its photo. Folded away until asked for: seven
	 * credits are a lot to set under one picture.
	 */
	function collageCredits(parts: string[], credits: Record<string, Credit>): HTMLElement {
		const box = document.createElement('details');
		const summary = document.createElement('summary');
		summary.textContent = `Collage of ${parts.length} photos`;
		const list = document.createElement('ul');
		for (const key of parts) {
			const rec = credits[key];
			const piece = medals.find((md) => md.m.key === key);
			if (!rec || !piece) continue;
			const li = document.createElement('li');
			li.append(`${piece.m.label || piece.m.sci || key}: `, extLink(rec.page, rec.artist || 'Wikimedia Commons'), ' · ', extLink(rec.licenseUrl, rec.license ?? ''));
			list.append(li);
		}
		box.append(summary, list);
		return box;
	}

	async function populateCardRelations(target: Target, token: number) {
		const box = card.querySelector<HTMLElement>('.card-relations');
		if (!box || target.b - target.a > 64) return;
		const store = await ensureRelations();
		if (!store || token !== cardToken) return;
		const groups = store.partnersForRange(target.a, target.b, 8);
		if (!groups.length || token !== cardToken) return;
		const shown = groups.flatMap((grp) => grp.items);
		const names = await Promise.all(shown.map((p) => speciesNameLoaded(p.partnerRank)));
		if (token !== cardToken) return;
		const nameOf = new Map(shown.map((p, i) => [p, names[i]]));
		const head = document.createElement('div');
		head.className = 'rel-heading';
		head.textContent = 'Relationships';
		const scroller = document.createElement('div');
		scroller.className = 'rel-groups';
		for (const grp of groups) {
			const groupHead = document.createElement('div');
			groupHead.className = 'rel-group-head';
			const dot = document.createElement('i');
			dot.className = `rel-dot ${grp.role}`;
			const count = document.createElement('span');
			count.className = 'rel-count';
			count.textContent = fmt.format(grp.total);
			groupHead.append(dot, grp.label, count);
			const list = document.createElement('ul');
			list.className = 'rel-list';
			for (const p of grp.items) {
				const partnerName = nameOf.get(p) || `Species #${p.partnerRank}`;
				const li = document.createElement('li');
				const btn = document.createElement('button');
				btn.type = 'button';
				btn.className = 'rel-item';
				const partnerEl = document.createElement('span');
				partnerEl.className = 'rel-partner';
				partnerEl.textContent = partnerName;
				btn.append(partnerEl);
				// the kind of link, where the group heading does not already say it
				if (grp.role === 'parasite' || grp.role === 'host' || grp.role === 'partner') {
					const kind = document.createElement('span');
					kind.className = 'rel-kind';
					kind.textContent = p.phrase;
					btn.append(kind);
				}
				const partnerTarget: Target = {
					a: p.partnerRank,
					b: p.partnerRank + 1,
					label: partnerName,
					sci: null,
					medal: null,
					species: true,
					box: null,
				};
				btn.addEventListener('pointerenter', (e) => {
					if (e.pointerType === 'mouse') setHover(partnerTarget);
				});
				btn.addEventListener('pointerleave', () => setHover(null));
				btn.addEventListener('click', (e) => {
					e.stopPropagation();
					open(partnerTarget);
				});
				li.append(btn);
				list.append(li);
			}
			if (grp.total > grp.items.length) {
				const more = document.createElement('li');
				more.className = 'rel-more';
				more.textContent = `and ${fmt.format(grp.total - grp.items.length)} more on the map`;
				list.append(more);
			}
			scroller.append(groupHead, list);
		}
		box.replaceChildren(head, scroller);
		box.hidden = false;
	}

	async function showCard(target: Target, matchedPhotoIdx = 0, matchedWord = '') {
		const token = ++cardToken;
		cardActiveToken = token;
		cardSlides = [];
		cardSlideIdx = 0;
		cardMatchIdx = matchedPhotoIdx;
		cardMatchWord = matchedWord;
		let t = target;
		const n = t.b - t.a;
		const md = medalByRange.get(`${t.a}:${n}`) ?? null;
		const fig = card.querySelector<HTMLElement>('.card-photo')!;
		const img = card.querySelector<HTMLImageElement>('.card-photo img')!;
		const title = card.querySelector<HTMLElement>('.card-title')!;
		const sub = card.querySelector<HTMLElement>('.card-sub')!;
		const credit = card.querySelector<HTMLElement>('.card-credit')!;
		const relBox = card.querySelector<HTMLElement>('.card-relations');
		const prevBtn = card.querySelector<HTMLButtonElement>('.card-prev')!;
		const nextBtn = card.querySelector<HTMLButtonElement>('.card-next')!;
		const dots = card.querySelector<HTMLElement>('.card-dots')!;
		const jumpBtn = card.querySelector<HTMLButtonElement>('.card-match-jump')!;
		title.textContent = t.label;
		title.classList.toggle('sci', !t.sci && (t.species || !md));
		sub.replaceChildren();
		void fillCardTime(t, token);
		fillCardFact(t);
		credit.replaceChildren();
		if (relBox) {
			relBox.replaceChildren();
			relBox.hidden = true;
		}
		fig.hidden = true;
		prevBtn.hidden = true;
		nextBtn.hidden = true;
		dots.hidden = true;
		jumpBtn.hidden = true;
		img.onload = null;
		img.onerror = null;
		img.removeAttribute('src');
		card.hidden = false;
		if (t.species && t.label === '…') {
			// Never leave the previous card visible while a different species loads.
			title.textContent = 'Loading species…';
			const name = await speciesNameLoaded(t.a);
			if (token !== cardToken) return;
			if (!name) {
				title.textContent = 'Species name unavailable';
				const retry = document.createElement('button');
				retry.type = 'button';
				retry.className = 'word-chip';
				retry.textContent = 'Try again';
				retry.onclick = () => {
					if (token !== cardToken) return;
					retryName(t.a);
					void showCard(t);
				};
				sub.append(retry);
				return;
			}
			t = { ...t, label: name };
			selected = t;
			title.textContent = name;
			void findSelfPhoto(t);
		}
		if (t.sci && t.sci !== t.label) {
			const em = document.createElement('em');
			em.textContent = t.sci;
			sub.append(em);
		}
		if (!t.species) sub.append(`${sub.childNodes.length ? ' · ' : ''}${fmt.format(n)} species`);
		if (n <= 64) void populateCardRelations(t, token);

		if (md?.m.img) {
			// Photo #0 is always the cover photo (shown immediately on map and card).
			const own = md.m.img;
			const coverSrc = 't' in own ? tileUrl(md.m.key) : own.hero ? `${IMG}hero/${slug(md.m.key)}.webp` : '';
			if (coverSrc) {
				cardSlides = [{ src: coverSrc, alt: t.label, creditNodes: [] }];
				renderCardSlide(0);
			}
			const credits = await getCredits();
			const rec = credits?.[md.m.key];
			if (token !== cardToken || !credits || !rec) return;
			const coverCredits: (string | Node)[] = rec.parts
				? [collageCredits(rec.parts, credits)]
				: ['Photo: ', extLink(rec.page, rec.artist || 'Wikimedia Commons'), ' · ', extLink(rec.licenseUrl, rec.license ?? '')];
			const built: CardSlide[] = [];
			if (coverSrc) {
				built.push({
					src: coverSrc,
					sharpSrc: !rec.parts && ('t' in own || !own.hero) ? rec.thumb : undefined,
					fallbackSrc: rec.parts ? undefined : rec.thumb,
					alt: t.label,
					creditNodes: coverCredits,
				});
			}
			for (const subPhoto of rec.more || []) {
				if (!subPhoto.local) continue;
				built.push({
					src: `${IMG}${subPhoto.local}`,
					sharpSrc: subPhoto.local.startsWith('t/') ? subPhoto.thumb : undefined,
					fallbackSrc: subPhoto.thumb,
					alt: t.label,
					creditNodes: ['Photo: ', extLink(subPhoto.page, subPhoto.artist || 'Wikimedia Commons'), ' · ', extLink(subPhoto.licenseUrl, subPhoto.license ?? '')],
				});
			}
			if (built.length) {
				cardSlides = built;
				renderCardSlide(0);
			}
			return;
		}
		// Anything else: ask Wikipedia whether it has a picture (and gallery) of it.
		const name = t.sci || t.label;
		if (!name) return;
		const hit = await wikiLookup(name, t.species).catch(() => null);
		if (token !== cardToken) return;
		// Wikipedia often files a species under its everyday name: show that too
		// (unless the card is headed by one already).
		if (hit?.title && t.species && !t.sci && hit.title.toLowerCase() !== name.toLowerCase()) sub.replaceChildren(hit.title);
		const wikiCredit: (string | Node)[] = hit?.page
			? [extLink(hit.page, 'Wikipedia')]
			: [extLink(`https://www.gbif.org/species/search?q=${encodeURIComponent(name)}`, 'Look up on GBIF')];
		if (hit?.thumb) {
			cardSlides = [{ src: hit.thumb, alt: hit.query, creditNodes: wikiCredit }];
			for (const m of hit.more) {
				cardSlides.push({ src: m.src, alt: m.alt, creditNodes: wikiCredit });
			}
			renderCardSlide(0);
		} else {
			credit.replaceChildren(...wikiCredit);
		}
	}

	/** The card's fun fact, when there is one about its subject (see scripts/fun-facts.txt), and its video, linked under the credits. */
	function fillCardFact(t: Target) {
		const f = factByRange.get(`${t.a}:${t.b - t.a}`);
		const el = card.querySelector<HTMLElement>('.card-fact');
		if (el) {
			el.textContent = f?.fact ?? '';
			el.hidden = !f;
		}
		const video = card.querySelector<HTMLElement>('.card-video');
		if (video) {
			const link = f?.video ? extLink(f.video, 'Watch on YouTube') : '';
			if (typeof link !== 'string') {
				link.prepend(youtubeIcon());
				if (f?.videoBy) link.title = `A video by ${f.videoBy}, on YouTube`;
			}
			video.replaceChildren(link, ...(link && f?.videoBy ? [' · ', f.videoBy] : []));
			video.hidden = !link;
		}
		markFact();
	}

	/** YouTube's play button, in its red. */
	function youtubeIcon(): SVGSVGElement {
		const NS = 'http://www.w3.org/2000/svg';
		const svg = document.createElementNS(NS, 'svg');
		svg.setAttribute('viewBox', '0 0 20 14');
		svg.setAttribute('width', '16');
		svg.setAttribute('height', '11');
		svg.setAttribute('aria-hidden', 'true');
		const back = document.createElementNS(NS, 'rect');
		for (const [k, v] of Object.entries({ width: '20', height: '14', rx: '3.6', fill: '#ff0033' })) back.setAttribute(k, v);
		const play = document.createElementNS(NS, 'path');
		play.setAttribute('d', 'M8 4v6l5.2-3z');
		play.setAttribute('fill', '#fff');
		svg.append(back, play);
		return svg;
	}

	/** The card's line about when its subject lived. */
	async function fillCardTime(t: Target, token: number) {
		const el = card.querySelector<HTMLElement>('.card-time');
		if (!el) return;
		el.hidden = true;
		el.textContent = '';
		let text = '';
		if (t.species || t.b - t.a === 1) {
			// (a group of one species, a genus known from one: that species' dates)
			const time = await speciesTimeLoaded(t.a);
			if (time && time.start > 0) text = speciesTimeText(time);
		} else {
			await Promise.all([ensureClades(), ensureAges()]);
			const age = cladeAgeOf(t.a, t.b);
			if (age > 0) text = cladeTimeText(age);
		}
		if (token !== cardToken || !text) return;
		el.textContent = text;
		el.hidden = false;
	}

	/** Makes `t` the selection: the map marks it and the card describes it. The view stays where it is. */
	function select(t: Target, opts?: { matchedPhotoIdx?: number; matchedWord?: string }) {
		panel.hidden = true;
		const same = selected && selected.a === t.a && selected.b === t.b;
		if (same && selected?.label !== '…' && !opts?.matchedPhotoIdx) return; // it already is
		selected = t;
		syncLayerUi();
		if (layersOn.has('relationships')) void ensureRelations();
		findLineage();
		void findSelfPhoto(t.label === '…' ? null : t);
		trailOpen = false;
		showCard(t, opts?.matchedPhotoIdx ?? 0, opts?.matchedWord ?? '');
		updateTrail();
		requestRender();
	}

	/**
	 * The closest a flight to a species (or a group of a few) comes: near enough
	 * to make out its cell, far enough to see what it is linked to.
	 */
	const CONTEXT_ZOOM = 8;

	/**
	 * The zoom, centred on (cx, cy), that keeps on screen the photos on the way
	 * down to `t` (its own, if it has one, and its parents'), as close as
	 * CONTEXT_ZOOM and never quite as far out as the whole map.
	 */
	function contextZoom(t: Target, cx: number, cy: number, inset: [number, number, number, number]): number {
		const [top, right, bottom, left] = inset;
		const halfW = (cam.vw - left - right) / 2;
		const halfH = (cam.vh - top - bottom) / 2;
		const scale = discScale();
		let z = CONTEXT_ZOOM;
		for (const md of medals) {
			const m = md.m;
			if (m.b === undefined || m.s > t.a || m.s + m.n < t.b) continue;
			// (its photo is never larger on screen than its cap)
			const r = md.cap * scale + 8;
			const dx = Math.abs(m.x - cx);
			const dy = Math.abs(m.y - cy);
			if (dx > 0) z = Math.min(z, Math.max(0, halfW - r) / dx);
			if (dy > 0) z = Math.min(z, Math.max(0, halfH - r) / dy);
		}
		return Math.min(CONTEXT_ZOOM, Math.max(z, homeView().zoom * 1.5));
	}

	/**
	 * Flies to `t`. A group is framed whole beside the card. A species, or a
	 * group too small to frame, is centred and zoomed in only so far that the
	 * photos of the groups it belongs to, and its links, stay in sight (when it
	 * is already in sight, a little closer than before).
	 */
	function zoomTo(t: Target) {
		const inset = insetWithCard();
		const box = t.box ?? boxOf(t.a, t.b);
		let dest = cam.fit(box, 0.06, inset);
		if (dest.zoom > CONTEXT_ZOOM) {
			const cx = (box[0] + box[2]) / 2;
			const cy = (box[1] + box[3]) / 2;
			const [sx, sy] = cam.toScreen(cx, cy);
			const inSight = sx > inset[3] && sx < cam.vw - inset[1] && sy > inset[0] && sy < cam.vh - inset[2];
			const ctx = contextZoom(t, cx, cy, inset);
			const zoom = inSight ? Math.min(dest.zoom, Math.max(ctx, cam.view.zoom * 1.6)) : ctx;
			dest = { x: cx - (inset[3] - inset[1]) / 2 / zoom, y: cy - (inset[0] - inset[2]) / 2 / zoom, zoom };
		}
		setHover(null);
		hideTip();
		cam.flyTo(dest, performance.now());
		fetchAhead(dest);
		onViewChange();
		requestRender();
	}

	/** Selects `t` and flies to it in one step: for the trail and the keyboard, which are ways of getting about. */
	function open(t: Target, opts?: { matchedPhotoIdx?: number; matchedWord?: string }) {
		select(t, opts);
		zoomTo(t);
	}

	// ── clicking on the map: one click selects, a second straight after, in the
	// same spot, flies there
	const DOUBLE_MS = 450;
	/** The click that last selected something. */
	let lastPick: { x: number; y: number; t: number } | null = null;
	/** What made the latest click: a finger lands less exactly than a mouse. */
	let pointerKind = 'mouse';
	const isSecondClick = (p: { x: number; y: number }) =>
		!!lastPick && performance.now() - lastPick.t < DOUBLE_MS && Math.hypot(p.x - lastPick.x, p.y - lastPick.y) < (pointerKind === 'mouse' ? 6 : 30);

	/** A click at `p` on `t`, or on open water when there is nothing there. */
	function pick(p: { x: number; y: number }, t: Target | null) {
		if (isSecondClick(p)) {
			lastPick = null;
			if (selected) zoomTo(selected); // (the first click selected it)
			return;
		}
		lastPick = t ? { ...p, t: performance.now() } : null;
		if (t) select(t);
		else deselect();
	}

	function goHome() {
		deselect();
		cam.flyTo(homeView(), performance.now());
		onViewChange();
		requestRender();
	}

	// ── names on the map. The major areas have theirs written in the water
	// around them, joined to their photos by a fine line; a continent that is
	// named instead of pictured (animals, plants, fungi) has its line run to
	// its coast. The three regions the map falls into (Bacteria, Archaea,
	// complex-celled life) are named beneath their land, in a row under the
	// line they all stand on. The places are worked out for the opening view
	// and kept as places on the map: zoom in, or select something, and each
	// name stays in its water, the same size, however far the map has grown
	// round it.
	const named: Callout[] = [];
	let calloutHome: View | null = null;
	let calloutTimer = 0;
	let calloutsSince = 0; // when they were first laid out
	/** The name under the pointer. */
	let pointed: Callout | null = null;

	function buildCallouts() {
		for (const c of named) c.el.remove();
		named.length = 0;
		pointed = null;
		leaders.replaceChildren();
		const mark = (name: string) => {
			const el = document.createElementNS('http://www.w3.org/2000/svg', name) as SVGElement;
			el.style.display = 'none';
			leaders.append(el);
			return el;
		};
		const areas = medals.filter((md) => (md.m.out || md.m.span) && md.m.label);
		for (let idx = 0; idx < areas.length; idx++) {
			const md = areas[idx];
			const el = document.createElement('button');
			el.type = 'button';
			el.className = 'callout';
			el.tabIndex = -1; // the jump list is the keyboard's way to the same places
			el.textContent = md.m.label;
			el.hidden = true;
			const span = md.m.span ?? 0;
			const land = !span && md.m.b === undefined;
			const depth = areas.filter(
				(o, j) => j !== idx && o.m.s <= md.m.s && o.m.s + o.m.n >= md.m.s + md.m.n && (o.m.n > md.m.n || j < idx),
			).length;
			const level = Math.min(4, 1 + depth);
			el.classList.add(`h${level}`);
			if (span) el.classList.add('span');
			if (land) el.classList.add('land');
			// (The pointer goes to the map, which knows where the names are: see
			// nameAt. This is for whatever presses the button some other way.)
			el.addEventListener('click', () => open(targetOfMedal(md)));
			callouts.append(el);
			named.push({
				md,
				el,
				level,
				span,
				land,
				w: 0,
				h: 0,
				set: false,
				px: 0,
				py: 0,
				ox: 0,
				oy: 0,
				ax: md.m.x,
				ay: md.m.y,
				reach: 0,
				box: null,
				marks: span ? [mark('line'), mark('line'), mark('line'), mark('line')] : [mark('line'), mark('circle')],
				at: '',
			});
		}
	}

	/** The name at a point of the screen, if there is one: pointing at a name is pointing at its group. */
	function nameAt(sx: number, sy: number): Callout | null {
		const pad = pointerKind === 'mouse' ? 2 : 8;
		for (const c of named) {
			const b = c.box;
			if (b && sx >= b.x0 - pad && sx <= b.x1 + pad && sy >= b.y0 - pad && sy <= b.y1 + pad) return c;
		}
		return null;
	}

	function pointAt(c: Callout | null) {
		if (c === pointed) return;
		pointed?.el.classList.remove('on');
		pointed = c;
		c?.el.classList.add('on');
	}

	function scheduleCallouts() {
		clearTimeout(calloutTimer);
		calloutTimer = window.setTimeout(layoutCallouts, 140);
	}

	/**
	 * Where the regions' names go in a view: in one row beneath the line all the
	 * regions stand on, each under the middle of its region. A name that would
	 * run into another (on a small screen Archaea's, under an island narrower
	 * than the word) drops to a second row. Where a region is wide enough, a rule
	 * runs under it from end to end, turned up at its ends and broken for the
	 * name; when only part of that rule is on screen, the name keeps to the part
	 * that is. `s` is the scale the names are drawn at.
	 */
	function spanPlaces(v: View, s: number) {
		const sx = (wx: number) => (wx - v.x) * v.zoom + cam.vw / 2;
		const spans = named.filter((c) => c.span > 0 && c.w > 0);
		const out: { c: Callout; box: Rect; x0: number; x1: number; y: number; rule: boolean }[] = [];
		if (!spans.length) return out;
		// (they stand on one line; were one not to, the lowest would say where the rows go)
		const floor = Math.max(...spans.map((c) => (c.md.m.box[3] - v.y) * v.zoom + cam.vh / 2));
		const maxTier = Math.max(...spans.map((c) => c.span));
		const width = (c: Callout) => c.md.m.box[2] - c.md.m.box[0];
		// upper tiers first, and within each tier the widest first so its name keeps the main row
		for (const c of [...spans].sort((a, b) => b.span - a.span || width(b) - width(a))) {
			const y = Math.round(floor + (14 + 23 * (maxTier - c.span)) * s) + 0.5;
			const x0 = sx(c.md.m.box[0]);
			const x1 = sx(c.md.m.box[2]);
			const w = c.w * s;
			const h = c.h * s;
			// (on screen, and clear of the controls in its corners)
			const lo = Math.max(x0, 56) + w / 2 + 14;
			const hi = Math.min(x1, cam.vw - 56) - w / 2 - 14;
			// (a land narrower than its name, as on the small maps of the past: the name still stays on screen)
			const mid = hi >= lo ? clamp((x0 + x1) / 2, lo, hi) : clamp((x0 + x1) / 2, 56 + w / 2 + 14, cam.vw - 56 - w / 2 - 14);
			let box: Rect = { x0: mid - w / 2, y0: y - h / 2, x1: mid + w / 2, y1: y + h / 2 };
			let rule = x1 - x0 >= w + 48;
			if (out.some((o) => o.c.span === c.span && rectsMeet(box, o.box, 8))) {
				box = { x0: box.x0, y0: box.y0 + h + 3, x1: box.x1, y1: box.y1 + h + 3 };
				rule = false;
			}
			out.push({ c, box, x0, x1, y, rule });
		}
		return out;
	}

	/**
	 * Finds each area's name a place in the open water, as close to its photo
	 * (or, for a continent with none, to its coast) as it can get without
	 * covering land, photos, controls or another name. Worked out for the
	 * opening view, then kept as places on the map.
	 */
	function layoutCallouts() {
		if (!named.length || cam.vw <= 1) return;
		const home = homeView();
		const zh = home.zoom;
		const vw = cam.vw;
		const vh = cam.vh;
		const toHome = (wx: number, wy: number): [number, number] => [(wx - home.x) * zh + vw / 2, (wy - home.y) * zh + vh / 2];
		const fromHome = (hx: number, hy: number): [number, number] => [home.x + (hx - vw / 2) / zh, home.y + (hy - vh / 2) / zh];
		/** The species under a point of the opening view (-1 over water). */
		const under = (hx: number, hy: number) => rankAt(home.x + (hx - vw / 2) / zh, home.y + (hy - vh / 2) / zh);
		const isLand = (hx: number, hy: number) => under(hx, hy) >= 0;
		const openWater = (r: Rect) => {
			for (let y = r.y0; y <= r.y1 + 0.01; y += Math.max(3, (r.y1 - r.y0) / Math.ceil((r.y1 - r.y0) / 7))) {
				for (let x = r.x0; x <= r.x1 + 0.01; x += Math.max(3, (r.x1 - r.x0) / Math.ceil((r.x1 - r.x0) / 7))) {
					if (isLand(x, y)) return false;
				}
			}
			return true;
		};
		const scale = discScale();
		const discs = medals
			.filter((md) => md.m.b !== undefined && md.m.b <= zh)
			.map((md) => {
				const [x, y] = toHome(md.m.x, md.m.y);
				return { md, x, y, r: Math.min(md.m.r * zh, md.cap * scale) };
			});
		// The controls already on screen. Of the trail, only its first step: at the
		// opening view, the one these places are worked out for, that is all there is of it.
		const origin = root.getBoundingClientRect();
		const taken: Rect[] = [];
		for (const el of root.querySelectorAll<HTMLElement>('.path li:first-child, .controls, .info-btn, .changelog-btn, .search-bar, .layers-bar, .timeline')) {
			const r = el.getBoundingClientRect();
			if (r.width && r.height) taken.push({ x0: r.left - origin.left - 8, y0: r.top - origin.top - 8, x1: r.right - origin.left + 8, y1: r.bottom - origin.top + 8 });
		}
		const lines: number[][] = [];
		const [midX, midY] = toHome((worldBox[0] + worldBox[2]) / 2, (worldBox[1] + worldBox[3]) / 2);
		const DIRS = 48;
		// A name that cannot be set near its photo is left out (on a phone, most of
		// those in the middle of the map): a line right across the map says little.
		// How far is too far goes by the size of the map on screen: the continents
		// lie close together, so on a large screen open water can be some way off.
		const reach = clamp(0.48 * Math.min(worldBox[2] - worldBox[0], worldBox[3] - worldBox[1]) * zh, 110, 380);

		// every name at its own size, to be measured
		for (const c of named) {
			c.el.hidden = false;
			c.el.style.transform = '';
			c.at = '';
			c.el.classList.remove('left', 'right', 'mid');
			c.w = c.el.offsetWidth;
			c.h = c.el.offsetHeight;
			c.set = false;
			c.box = null;
		}
		// The regions' names have the water under the map to themselves: nothing
		// else is written there, and no line runs through it.
		const rows = spanPlaces(home, 1);
		for (const p of rows) {
			p.c.set = true;
			taken.push(p.box);
		}
		if (rows.length) taken.push({ x0: 0, y0: Math.min(...rows.map((p) => p.box.y0)) - 4, x1: vw, y1: vh });
		// A name keeps to its own part of the map: its middle is never as near to
		// another region as to the one its area lies in (each taken as its box).
		// Otherwise, where the regions are small on screen, a name from the east
		// would find its open water beside Bacteria and seem to name that.
		const parts = mapParts().map((p) => {
			const [x0, y0] = toHome(p.box[0], p.box[1]);
			const [x1, y1] = toHome(p.box[2], p.box[3]);
			return { ...p, rect: { x0, y0, x1, y1 } };
		});
		/** How far a point is from a box (0 inside it). */
		const away = (x: number, y: number, r: Rect) => Math.hypot(Math.max(0, r.x0 - x, x - r.x1), Math.max(0, r.y0 - y, y - r.y1));
		// The continents first, then the areas in them, then the ones nested in those; within each, the largest first.
		const order = named.filter((c) => !c.span).sort((a, b) => a.level - b.level || Number(b.land) - Number(a.land) || b.md.m.n - a.md.m.n);
		for (const c of order) {
			const w = c.w;
			const h = c.h;
			const disc = discs.find((d) => d.md === c.md);
			const [ax, ay] = toHome(c.md.m.x, c.md.m.y);
			const ar = c.land ? 0 : disc ? disc.r : 2.5;
			const outward = Math.atan2(ay - midY, ax - midX);
			const [from, to] = landmassOf(c.md.m.s);
			const own = parts.find((p) => p.from <= c.md.m.s && c.md.m.s + c.md.m.n <= p.to);
			let best: { cost: number; box: Rect; line: number[]; side: string } | null = null;
			for (let k = 0; k < DIRS; k++) {
				const th = (k / DIRS) * Math.PI * 2;
				const dx = Math.cos(th);
				const dy = Math.sin(th);
				const sideways = Math.abs(dx) >= 0.5;
				// A continent that is not pictured is named from its coast: its line
				// starts at the last of its land on the way out, and is kept short.
				let coast = 0;
				for (let t = c.land ? 0 : ar + 16; c.land ? t < coast + 70 : t < ar + reach; t += 4) {
					const px = ax + dx * t;
					const py = ay + dy * t;
					if (px < 8 || py < 8 || px > vw - 8 || py > vh - 8) break;
					const rank = under(px, py);
					// (a line that ran over another landmass would seem to name that one)
					if (rank >= 0 && (rank < from || rank >= to)) break;
					if (rank >= 0) {
						coast = t;
						continue;
					}
					if (c.land && t < coast + 12) continue;
					const x0 = sideways ? (dx > 0 ? px + 7 : px - 7 - w) : px - w / 2;
					const y0 = sideways ? py - h / 2 : dy > 0 ? py + 5 : py - 5 - h;
					const box: Rect = { x0, y0, x1: x0 + w, y1: y0 + h };
					if (box.x0 < 10 || box.y0 < 10 || box.x1 > vw - 10 || box.y1 > vh - 10) continue;
					const mx = x0 + w / 2;
					const my = y0 + h / 2;
					if (own && parts.some((p) => p !== own && away(mx, my, p.rect) <= away(mx, my, own.rect))) continue;
					if (taken.some((r) => rectsMeet(box, r, 7))) continue;
					if (discs.some((d) => d.x + d.r + 5 > box.x0 && d.x - d.r - 5 < box.x1 && d.y + d.r + 5 > box.y0 && d.y - d.r - 5 < box.y1)) continue;
					const start = c.land ? coast : ar + 3;
					const line = [ax + dx * start, ay + dy * start, px, py];
					if (lines.some((l) => segmentHitsRect(l, { x0: box.x0 - 3, y0: box.y0 - 3, x1: box.x1 + 3, y1: box.y1 + 3 }))) continue;
					if (!openWater({ x0: box.x0 - 6, y0: box.y0 - 5, x1: box.x1 + 6, y1: box.y1 + 5 })) continue;
					// Nearest fit along this bearing. Its line must not run across another
					// photo, line or name; of the bearings that pass, the shortest wins,
					// leaning away from the middle of the map.
					if (
						!discs.some((d) => d.md !== c.md && segmentHitsCircle(line[0], line[1], line[2], line[3], d.x, d.y, d.r + 4)) &&
						!lines.some((l) => segmentsCross(line, l)) &&
						!taken.some((r) => segmentHitsRect(line, r))
					) {
						// (for a continent: the shortest line from its coast, on the nearer of its coasts)
						const cost = (c.land ? t - coast + 0.1 * t : t - ar) + 40 * (1 - Math.cos(th - outward));
						if (!best || cost < best.cost) best = { cost, box, line, side: sideways ? (dx > 0 ? 'left' : 'right') : 'mid' };
					}
					break;
				}
			}
			if (!best) continue; // no room on this screen
			c.set = true;
			c.el.classList.add(best.side);
			[c.px, c.py] = fromHome(best.line[2], best.line[3]);
			c.ox = best.box.x0 - best.line[2];
			c.oy = best.box.y0 - best.line[3];
			[c.ax, c.ay] = c.land ? fromHome(best.line[0], best.line[1]) : [c.md.m.x, c.md.m.y];
			c.reach = Math.hypot(best.line[2] - best.line[0], best.line[3] - best.line[1]);
			taken.push(best.box);
			lines.push(best.line);
		}
		calloutHome = home;
		calloutsSince ||= performance.now();
		// (set where they belong at once: they were moved aside to be measured)
		updateCallouts(performance.now());
		requestRender();
	}

	/** Sets every name where it belongs in the view. Returns true while the names are still coming in. */
	function updateCallouts(now: number): boolean {
		if (!calloutHome) return false;
		// they come in once the photos have settled
		const intro = smoothstep(0, 600, now - Math.max(firstFrame + 750, calloutsSince));
		callouts.style.visibility = intro > 0.004 ? 'visible' : 'hidden';
		callouts.style.opacity = intro.toFixed(3);
		const v = cam.view;
		const z = v.zoom;
		// (zoomed out beyond the opening view the names shrink with the map: there is no more room than there was)
		const s = Math.min(1, z / calloutHome.zoom);
		const put = (c: Callout, x: number, y: number) => {
			const at = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px)${s < 1 ? ` scale(${s.toFixed(4)})` : ''}`;
			if (at !== c.at) {
				c.at = at;
				c.el.style.transform = at;
			}
			if (c.el.hidden) c.el.hidden = false;
			c.box = { x0: x, y0: y, x1: x + c.w * s, y1: y + c.h * s };
		};
		const hide = (el: SVGElement) => {
			if (el.style.display !== 'none') el.style.display = 'none';
		};
		const show = (el: SVGElement, attrs: Record<string, number>, opacity = 1) => {
			for (const [k, n] of Object.entries(attrs)) el.setAttribute(k, n.toFixed(1));
			el.style.opacity = opacity.toFixed(3);
			if (el.style.display) el.style.display = '';
		};

		// the regions' names, in their row under the map
		const rows = spanPlaces(v, s);
		for (const p of rows) {
			put(p.c, p.box.x0, p.box.y0);
			const [tickW, west, east, tickE] = p.c.marks;
			let x0 = p.x0;
			let x1 = p.x1;
			// (the rule stops short of another name in its row)
			for (const o of rows) {
				if (o === p || o.c.span !== p.c.span || o.box.y0 > p.box.y1 || o.box.y1 < p.box.y0) continue;
				if (o.box.x0 < p.box.x0 && o.box.x1 + 6 > x0) x0 = o.box.x1 + 6;
				if (o.box.x1 > p.box.x1 && o.box.x0 - 6 < x1) x1 = o.box.x0 - 6;
			}
			const y = p.y;
			if (p.rule && p.box.x0 - 9 - x0 > 4) show(west, { x1: x0, y1: y, x2: p.box.x0 - 9, y2: y });
			else hide(west);
			if (p.rule && x1 - p.box.x1 - 9 > 4) show(east, { x1: p.box.x1 + 9, y1: y, x2: x1, y2: y });
			else hide(east);
			if (p.rule && x0 === p.x0) show(tickW, { x1: x0, y1: y - 5 * s, x2: x0, y2: y });
			else hide(tickW);
			if (p.rule && x1 === p.x1) show(tickE, { x1, y1: y, x2: x1, y2: y - 5 * s });
			else hide(tickE);
		}
		// the areas' names, each at its place in the water, and its line
		for (const c of named) {
			if (c.span) continue;
			const [line, dot] = c.marks;
			if (!c.set) {
				if (!c.el.hidden) c.el.hidden = true;
				c.box = null;
				hide(line);
				hide(dot);
				continue;
			}
			const px = (c.px - v.x) * z + cam.vw / 2;
			const py = (c.py - v.y) * z + cam.vh / 2;
			put(c, px + c.ox * s, py + c.oy * s);
			const ax = (c.ax - v.x) * z + cam.vw / 2;
			const ay = (c.ay - v.y) * z + cam.vh / 2;
			// The line runs from the rim of the area's photo; with no photo showing
			// there (yet, or ever), from a dot instead. Grown long, it says less
			// and less: it fades, and the name stands alone.
			const photo = c.land ? 0 : c.md.alpha;
			const r = (c.md.rpx + 3) * photo;
			const d = Math.hypot(px - ax, py - ay);
			const far = Math.max(360, c.reach * 1.6);
			const seen = 1 - smoothstep(far, far * 1.5, d - r);
			if (d - r < 5 || seen <= 0.01) hide(line);
			else show(line, { x1: ax + ((px - ax) * r) / d, y1: ay + ((py - ay) * r) / d, x2: px, y2: py }, seen);
			if (photo > 0.6 || seen <= 0.01) hide(dot);
			else show(dot, { cx: ax, cy: ay, r: 2.5 }, seen * (1 - photo));
		}
		return intro < 1;
	}

	// ── input
	const pointers = new Map<number, { x: number; y: number }>();
	let downAt: { x: number; y: number; t: number } | null = null;
	let moved = 0;
	let lastMove = { x: 0, y: 0, t: 0 };
	let vel = { x: 0, y: 0 };
	let pinchDist = 0;

	const local = (e: PointerEvent | WheelEvent | MouseEvent) => {
		const r = canvas.getBoundingClientRect();
		return { x: e.clientX - r.left, y: e.clientY - r.top };
	};

	canvas.addEventListener('pointerdown', (e) => {
		canvas.setPointerCapture(e.pointerId);
		const p = local(e);
		pointers.set(e.pointerId, p);
		if (pointers.size === 1) {
			downAt = { ...p, t: performance.now() };
			moved = 0;
			lastMove = { ...p, t: performance.now() };
			vel = { x: 0, y: 0 };
			cam.stop();
		} else if (pointers.size === 2) {
			const [a, b] = [...pointers.values()];
			pinchDist = Math.hypot(a.x - b.x, a.y - b.y);
			moved = 99;
		}
	});

	canvas.addEventListener('pointermove', (e) => {
		const p = local(e);
		const prev = pointers.get(e.pointerId);
		if (!prev) {
			if (e.pointerType === 'mouse') {
				pointer = p;
				refreshHover();
			}
			return;
		}
		pointers.set(e.pointerId, p);
		if (pointers.size === 1) {
			const dx = p.x - prev.x;
			const dy = p.y - prev.y;
			moved += Math.abs(dx) + Math.abs(dy);
			if (moved > 4) {
				if (!dragging) {
					dragging = true;
					setHover(null);
					hideTip();
					canvas.style.cursor = 'grabbing';
				}
				cam.panBy(dx, dy);
				const now = performance.now();
				const dtm = Math.max(1, now - lastMove.t);
				vel = { x: vel.x * 0.6 + (dx / dtm) * 0.4, y: vel.y * 0.6 + (dy / dtm) * 0.4 };
				lastMove = { ...p, t: now };
				onViewChange();
				requestRender();
			}
		} else if (pointers.size === 2) {
			const [a, b] = [...pointers.values()];
			const d = Math.hypot(a.x - b.x, a.y - b.y);
			const mx = (a.x + b.x) / 2;
			const my = (a.y + b.y) / 2;
			if (pinchDist > 0) cam.scaleAt(mx, my, d / pinchDist);
			cam.panBy((p.x - prev.x) / 2, (p.y - prev.y) / 2);
			pinchDist = d;
			onViewChange();
			requestRender();
		}
	});

	const release = (e: PointerEvent) => {
		const p = pointers.get(e.pointerId);
		pointers.delete(e.pointerId);
		if (!p) return;
		if (pointers.size === 0) {
			const wasDrag = dragging;
			dragging = false;
			canvas.style.cursor = 'grab';
			if (wasDrag) {
				if (performance.now() - lastMove.t < 60) cam.fling(vel.x, vel.y);
				requestRender();
			} else if (downAt && moved <= 4 && e.type === 'pointerup') {
				pick(p, targetAt(p.x, p.y));
			}
			if (e.pointerType === 'mouse') {
				pointer = p;
				refreshHover();
			}
		}
		pinchDist = 0;
	};
	canvas.addEventListener('pointerup', release);
	canvas.addEventListener('pointercancel', release);
	canvas.addEventListener('pointerleave', (e) => {
		if (e.pointerType !== 'mouse' || pointers.size) return;
		pointer = null;
		setHover(null);
		hideTip();
	});

	root.addEventListener('pointerdown', (e) => void (pointerKind = e.pointerType), true);
	// Selecting opens the card, sometimes right under the pointer: the second
	// click of a double-click then lands on the trail instead of the map, and
	// counts all the same.
	root.addEventListener(
		'click',
		(e) => {
			if (!(e.target instanceof Element) || !e.target.closest('.trail') || !isSecondClick(local(e))) return;
			e.preventDefault();
			e.stopPropagation();
			lastPick = null;
			if (selected) zoomTo(selected);
		},
		true,
	);

	// The wheel zooms wherever the pointer is, including over a name in the
	// margin; panels that scroll keep their own wheel.
	root.addEventListener(
		'wheel',
		(e) => {
			if (e.target instanceof Element && e.target.closest('.panel, .trail, .search, .changelog-backdrop')) return;
			e.preventDefault();
			const p = local(e);
			// Trackpad pinches arrive as ctrl+wheel with small deltas; mouse wheels as big steps.
			const unit = e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 400 : 1;
			const delta = clamp(e.deltaY * unit, -240, 240);
			cam.zoomAt(p.x, p.y, Math.exp(-delta * (e.ctrlKey ? 0.012 : 0.0022)));
			onViewChange();
			requestRender();
		},
		{ passive: false },
	);

	// ── top-right search control
	const searchRoot = root.querySelector<HTMLElement>('.search')!;
	const searchInput = root.querySelector<HTMLInputElement>('.search-input')!;
	const searchDrop = root.querySelector<HTMLElement>('.search-drop')!;
	const searchWords = root.querySelector<HTMLElement>('.search-words')!;
	const searchStatus = root.querySelector<HTMLElement>('.search-status')!;
	const searchList = root.querySelector<HTMLElement>('.search-list')!;
	const searchClear = root.querySelector<HTMLButtonElement>('.search-clear')!;

	let searchSeq = 0;
	let searchTimer = 0;
	let searchItems: SearchResult[] = [];
	let searchActive = -1;
	let enterPending = false;
	let searchStarted = 0;

	const searchEngine = new AtlasSearch(
		{
			getClades,
			loadSpeciesRange,
			speciesChunk: meta.speciesChunk,
		},
		(q) => {
			if (!searchDrop.hidden && searchInput.value === q) void runSearch();
		},
	);

	// Groups and species pictured only at other times (elsewhere.json.gz):
	// [label, scientific name, era, first species, count, photo].
	type Elsewhere = [string | null, string | null, string, number, number, string | null];
	let elsewhereLoad: Promise<Elsewhere[]> | null = null;
	async function elsewhereMatches(q: string): Promise<Elsewhere[]> {
		const needle = q.trim().toLowerCase();
		if (needle.length < 3) return [];
		elsewhereLoad ??= fetchText(`${DATA}elsewhere.json.gz`)
			.then((t) => JSON.parse(t) as Elsewhere[])
			.catch(() => {
				elsewhereLoad = null;
				return [];
			});
		const all = await elsewhereLoad;
		const scored: [number, Elsewhere][] = [];
		for (const e of all) {
			let best = 0;
			for (const name of [e[0], e[1]]) {
				if (!name) continue;
				const n = name.toLowerCase();
				const sc = n === needle ? 3 : n.startsWith(needle) ? 2 : n.includes(` ${needle}`) ? 1 : 0;
				if (sc > best) best = sc;
			}
			if (best) scored.push([best * 1e7 + Math.min(e[4], 9e6), e]);
		}
		scored.sort((x, y) => y[0] - x[0]);
		return scored.slice(0, 6).map((x) => x[1]);
	}
	function elsewhereItem(e: Elsewhere): HTMLLIElement {
		const era = ERAS.find((x) => x.id === e[2])!;
		const li = document.createElement('li');
		li.className = 'search-item elsewhere';
		li.setAttribute('role', 'option');
		li.setAttribute('aria-selected', 'false');
		const chip = document.createElement('i');
		chip.className = 'chip photo';
		const photo = e[5] ? (e[5].startsWith('t:') ? `${IMG}t/${e[5].slice(2)}.webp` : e[5]) : null;
		if (photo) {
			chip.style.backgroundImage = `url("${photo}")`;
			chip.style.backgroundSize = 'cover';
			chip.style.backgroundPosition = 'center';
		}
		const metaBox = document.createElement('div');
		metaBox.className = 'search-meta';
		const head = document.createElement('div');
		head.className = 'search-head';
		const titleEl = document.createElement('span');
		titleEl.className = 'search-title';
		if (!e[0]) titleEl.classList.add('sci');
		titleEl.textContent = e[0] ?? e[1] ?? '';
		const countEl = document.createElement('span');
		countEl.className = 'search-count';
		countEl.textContent = e[4] > 1 ? fmt.format(e[4]) : 'species';
		head.append(titleEl, countEl);
		const sub = document.createElement('div');
		sub.className = 'search-sub';
		if (e[0] && e[1] && e[1] !== e[0]) {
			const em = document.createElement('em');
			em.textContent = e[1];
			sub.append(em, ' \u00b7 ');
		}
		sub.append(`${era.name}, ${era.when.toLowerCase()}`);
		metaBox.append(head, sub);
		li.append(chip, metaBox);
		li.addEventListener('click', () => goToEra(e[2], `${e[3]}:${e[4]}`));
		return li;
	}

	function targetOfSearchResult(r: SearchResult): Target {
		const md = medalByRange.get(`${r.a}:${r.b - r.a}`) ?? null;
		if (md) {
			// (a pictured group found by an everyday name other than its label goes by the name that found it)
			const t = targetOfMedal(md);
			return r.sci && r.label !== t.label ? { ...t, label: r.label, sci: r.sci } : t;
		}
		// (found by a scientific name it used to have: it goes by the one it has now)
		if (r.latin && r.sci) return { a: r.a, b: r.b, label: r.sci, sci: null, medal: null, species: r.species, box: null };
		return { a: r.a, b: r.b, label: r.label, sci: r.sci, medal: null, species: r.species, box: null };
	}

	function openSearchResult(r: SearchResult) {
		closeSearch(true);
		open(targetOfSearchResult(r), {
			matchedPhotoIdx: r.matchedPhotoIdx,
			matchedWord: r.matchedWords[0] || '',
		});
	}

	function setSearchActive(idx: number) {
		const rows = searchList.querySelectorAll<HTMLElement>('.search-item:not(.elsewhere)');
		if (!rows.length) {
			searchActive = -1;
			return;
		}
		searchActive = clamp(idx, 0, rows.length - 1);
		rows.forEach((el, i) => {
			el.classList.toggle('on', i === searchActive);
			el.setAttribute('aria-selected', i === searchActive ? 'true' : 'false');
		});
		rows[searchActive]?.scrollIntoView({ block: 'nearest' });
		const r = searchItems[searchActive];
		if (r) setHover({ ...targetOfSearchResult(r), medal: null });
	}

	function searchMessage(text: string, action?: string, onClick?: () => void) {
		searchStatus.hidden = !text && !action;
		searchStatus.textContent = text;
		if (action && onClick) {
			const button = document.createElement('button');
			button.type = 'button';
			button.className = 'word-chip';
			button.textContent = action;
			button.onclick = onClick;
			searchStatus.append(' ', button);
		}
	}

	function resetSearch() {
		clearTimeout(searchTimer);
		searchSeq++;
		enterPending = false;
		searchStarted = 0;
		searchItems = [];
		searchActive = -1;
		searchList.replaceChildren();
		searchWords.replaceChildren();
		searchMessage('');
	}

	function applySearchWord(word: string) {
		searchInput.value = word;
		resetSearch();
		searchInput.focus();
		void runSearch();
	}

	async function runSearch() {
		if (searchDrop.hidden) return;
		clearTimeout(searchTimer);
		const seq = ++searchSeq;
		const q = searchInput.value;
		searchRoot.classList.toggle('has-q', !!q.trim());
		searchClear.hidden = !q.length;
		if (!searchItems.length) searchMessage('Searching…');
		let out;
		try {
			out = await searchEngine.search(q);
		} catch {
			if (seq !== searchSeq) return;
			enterPending = false;
			searchMessage('Search unavailable.', 'Try again', runSearch);
			return;
		}
		if (seq !== searchSeq) return;
		if (enterPending && !out.note) {
			enterPending = false;
			if (out.results.length) return openSearchResult(out.results[0]);
		}

		searchWords.replaceChildren();
		for (const chip of out.suggestedWords) {
			const b = document.createElement('button');
			b.type = 'button';
			b.className = 'word-chip';
			if (chip.hit) b.classList.add('hit');
			b.textContent = chip.word;
			b.addEventListener('click', (e) => {
				e.stopPropagation();
				applySearchWord(chip.word);
			});
			searchWords.append(b);
		}

		searchMessage(out.note ?? '');
		const mode = out.visual;
		if (mode && !out.note) {
			const load = async () => {
				searchMessage(mode === 'model' ? 'Loading visual search…' : 'Searching photos…');
				const ok = await searchEngine.loadVisual(q, mode, (percent) => {
					if (seq === searchSeq) searchMessage(`Loading visual search… ${percent}%`);
				});
				if (seq !== searchSeq) return;
				if (ok) void runSearch();
				else searchMessage('Visual search unavailable.', 'Try again', load);
			};
			if (mode === 'model') searchMessage('Large first download.', 'Search photos by description', load);
			else void load();
		}

		const active = searchItems[searchActive];
		searchItems = out.results;
		searchActive = -1;
		searchList.replaceChildren();
		for (let i = 0; i < out.results.length; i++) {
			const r = out.results[i];
			const li = document.createElement('li');
			li.className = 'search-item';
			li.setAttribute('role', 'option');
			li.setAttribute('aria-selected', 'false');

			const chip = document.createElement('i');
			chip.className = 'chip';
			const md = medalByRange.get(`${r.a}:${r.b - r.a}`);
			if (md) chipStyle(chip, md, 34);
			else {
				chip.innerHTML =
					'<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><circle cx="12" cy="12" r="5" fill="currentColor" fill-opacity="0.45"/></svg>';
			}

			const metaBox = document.createElement('div');
			metaBox.className = 'search-meta';

			const head = document.createElement('div');
			head.className = 'search-head';
			const titleEl = document.createElement('span');
			titleEl.className = 'search-title';
			// (in italics when it is a scientific name: a species or group with no everyday name, or an old name of one)
			if (r.latin || (!r.sci && (r.species || !md))) titleEl.classList.add('sci');
			titleEl.textContent = r.label;
			const countEl = document.createElement('span');
			countEl.className = 'search-count';
			countEl.textContent = r.species ? 'species' : fmt.format(r.b - r.a);
			head.append(titleEl, countEl);
			metaBox.append(head);

			if ((r.sci && r.sci !== r.label) || r.photoCount > 1) {
				const subRow = document.createElement('div');
				subRow.className = 'search-sub';
				if (r.sci && r.sci !== r.label) {
					const em = document.createElement('em');
					em.textContent = r.sci;
					subRow.append(em);
				}
				if (r.photoCount > 1) {
					const badge = document.createElement('span');
					badge.className = 'search-photo-badge';
					if (r.matchedPhotoIdx > 0) {
						badge.classList.add('match');
						badge.textContent = `photo ${r.matchedPhotoIdx + 1}/${r.photoCount}`;
					} else {
						badge.textContent = `${r.photoCount} photos`;
					}
					subRow.append(badge);
				}
				metaBox.append(subRow);
			}

			if (r.words.length) {
				const tags = document.createElement('div');
				tags.className = 'search-tags';
				for (const w of r.words) {
					const tag = document.createElement('button');
					tag.type = 'button';
					tag.className = 'word-tag';
					if (r.matchedWords.includes(w)) tag.classList.add('hit');
					tag.textContent = w;
					tag.addEventListener('click', (e) => {
						e.stopPropagation();
						applySearchWord(w);
					});
					tags.append(tag);
				}
				metaBox.append(tags);
			}

			li.append(chip, metaBox);
			li.addEventListener('pointerenter', (e) => {
				if (e.pointerType === 'mouse') setHover({ ...targetOfSearchResult(r), medal: null });
			});
			li.addEventListener('pointerleave', () => setHover(null));
			li.addEventListener('click', () => openSearchResult(r));
			searchList.append(li);
		}
		if (active) {
			const index = searchItems.findIndex((r) => r.a === active.a && r.b === active.b);
			if (index >= 0) setSearchActive(index);
		}
		if (searchStarted && searchItems.length) {
			performance.clearMeasures('atlas:search-results');
			performance.measure('atlas:search-results', { start: searchStarted });
			searchStarted = 0;
		}
		// Other eras should never hold up results on this map.
		if (!q.trim()) return;
		const far = await elsewhereMatches(q);
		if (seq !== searchSeq) return;
		if (far.length) {
			const needle = q.trim().toLowerCase();
			const exactly = (names: (string | null)[]) => names.some((n) => n?.toLowerCase() === needle);
			const farFirst = far.some((e) => exactly([e[0], e[1]])) && !out.results.some((r) => exactly([r.label, r.sci]));
			const head = document.createElement('li');
			head.className = 'search-sep';
			head.textContent = out.results.length && !farFirst ? 'At other times' : 'Not on this map, but at other times';
			if (farFirst) searchList.prepend(head, ...far.map(elsewhereItem));
			else searchList.append(head, ...far.map(elsewhereItem));
		} else if (!out.results.length && !out.note) {
			const li = document.createElement('li');
			li.className = 'search-empty';
			li.textContent = 'No matching names or indexed traits.';
			searchList.append(li);
		}
	}

	function setChangelogOpen(open: boolean) {
		changelogBackdrop.hidden = !open;
		changelogBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
		if (open) {
			panel.hidden = true;
			closeSearch(true);
			changelogClose.focus();
		} else if (document.activeElement && changelogBackdrop.contains(document.activeElement)) {
			changelogBtn.focus();
		}
	}

	changelogBackdrop.addEventListener('click', (e) => {
		if (e.target === changelogBackdrop) setChangelogOpen(false);
	});

	function openSearch() {
		if (!changelogBackdrop.hidden) setChangelogOpen(false);
		if (!searchDrop.hidden) return searchInput.focus();
		searchRoot.classList.add('open');
		searchDrop.hidden = false;
		void ensureClades();
		searchInput.focus();
		void runSearch();
	}

	function closeSearch(blur = false) {
		searchDrop.hidden = true;
		searchRoot.classList.remove('open');
		resetSearch();
		if (blur) searchInput.blur();
	}

	searchInput.addEventListener('focus', () => openSearch());
	searchInput.addEventListener('input', () => {
		resetSearch();
		searchStarted = performance.now();
		searchRoot.classList.toggle('has-q', !!searchInput.value.trim());
		searchClear.hidden = !searchInput.value.length;
		searchTimer = window.setTimeout(() => void runSearch(), 90);
	});
	searchInput.addEventListener('keydown', (e) => {
		if (e.isComposing) return;
		if (e.key === 'ArrowDown') {
			e.preventDefault();
			setSearchActive(searchActive + 1);
		} else if (e.key === 'ArrowUp') {
			e.preventDefault();
			setSearchActive(searchActive <= 0 ? searchItems.length - 1 : searchActive - 1);
		} else if (e.key === 'Enter') {
			const pickItem = searchItems[searchActive >= 0 ? searchActive : 0];
			if (pickItem) {
				e.preventDefault();
				openSearchResult(pickItem);
			} else if (searchInput.value.trim()) {
				e.preventDefault();
				enterPending = true;
				void runSearch();
			}
		} else if (e.key === 'Escape') {
			e.preventDefault();
			if (searchInput.value) {
				applySearchWord('');
			} else {
				closeSearch(true);
			}
		}
	});
	root.addEventListener('pointerdown', (e) => {
		if (!(e.target instanceof Element)) return;
		if (!e.target.closest('.search')) closeSearch();
	});

	// ── fun facts under the search (scripts/fun-facts.txt, placed on the map by build-facts.mjs)
	/** A fact about one species: where it is on this map, or (era "now") on today's, when this map lacks it. */
	interface Fact {
		title: string;
		sci: string;
		fact: string;
		s: number;
		n: number;
		era?: string;
		/** a YouTube video about the species, and the channel that made it */
		video?: string;
		videoBy?: string;
	}
	const factsBox = root.querySelector<HTMLElement>('.facts')!;
	const factsHead = factsBox.querySelector<HTMLButtonElement>('.facts-head')!;
	const factsList = factsBox.querySelector<HTMLElement>('.facts-list')!;
	const FACTS_KEY = 'atlas.facts';
	/** the facts about species on this map, by `first:count` */
	const factByRange = new Map<string, Fact>();
	const factRows = new Map<string, HTMLButtonElement>();

	function targetOfFact(f: Fact): Target {
		const md = medalByRange.get(`${f.s}:${f.n}`);
		if (md) return { ...targetOfMedal(md), label: f.title, sci: f.sci };
		return { a: f.s, b: f.s + f.n, label: f.title, sci: f.sci, medal: null, species: true, box: null };
	}

	/** Marks the row of the fact about the selection, if there is one. */
	function markFact() {
		const key = selected ? `${selected.a}:${selected.b - selected.a}` : '';
		for (const [k, row] of factRows) row.setAttribute('aria-current', k === key ? 'true' : 'false');
	}

	function setFactsOpen(on: boolean) {
		factsHead.setAttribute('aria-expanded', on ? 'true' : 'false');
		try {
			if (on) localStorage.removeItem(FACTS_KEY);
			else localStorage.setItem(FACTS_KEY, 'closed');
		} catch {
			// (storage is off limits in some private windows: the choice then lasts only for the visit)
		}
	}
	try {
		if (localStorage.getItem(FACTS_KEY) === 'closed') factsHead.setAttribute('aria-expanded', 'false');
	} catch {
		// (as above)
	}

	const factsLoaded = fetchJson<Fact[]>(`${DATA}facts.json`)
		.then((facts) => {
			factsList.replaceChildren();
			factRows.clear();
			factByRange.clear();
			for (const f of facts) {
				const key = `${f.s}:${f.n}`;
				if (!f.era) factByRange.set(key, f);
				const li = document.createElement('li');
				const row = document.createElement('button');
				row.type = 'button';
				row.className = 'fact';
				row.title = f.fact;
				const cell = document.createElement('i');
				cell.className = 'fact-cell';
				// (the colour of its territory on the map)
				if (!f.era && f.s * 3 + 2 < colorLin.length) cell.style.setProperty('--cell', `rgb(${colorLin[f.s * 3]}, ${colorLin[f.s * 3 + 1]}, ${colorLin[f.s * 3 + 2]})`);
				const metaBox = document.createElement('span');
				metaBox.className = 'fact-meta';
				const head = document.createElement('span');
				head.className = 'fact-head';
				const title = document.createElement('span');
				title.className = 'fact-title';
				title.textContent = f.title;
				const sci = document.createElement('span');
				sci.className = 'fact-sci';
				sci.textContent = f.sci;
				head.append(title, sci);
				if (f.era) {
					const badge = document.createElement('span');
					badge.className = 'fact-badge';
					badge.textContent = f.era === 'now' ? 'Today' : (ERAS.find((e) => e.id === f.era)?.short ?? f.era);
					badge.title = f.era === 'now' ? 'On today\u2019s map' : '';
					head.append(badge);
				}
				const text = document.createElement('span');
				text.className = 'fact-text';
				text.textContent = f.fact;
				metaBox.append(head, text);
				row.append(cell, metaBox);
				if (!f.era) {
					factRows.set(key, row);
					row.addEventListener('pointerenter', (e) => {
						if (e.pointerType === 'mouse') setHover({ ...targetOfFact(f), medal: null });
					});
					row.addEventListener('pointerleave', () => setHover(null));
				}
				row.addEventListener('click', () => {
					// (a species this map of the past lacks: today's map has it)
					if (f.era) return goToEra(f.era, key);
					if (searchRoot.classList.contains('open')) closeSearch(true);
					open(targetOfFact(f));
				});
				li.append(row);
				factsList.append(li);
			}
			factsBox.querySelector<HTMLElement>('.facts-count')!.textContent = fmt.format(facts.length);
			factsBox.hidden = !facts.length;
			markFact();
			// (a card opened before the facts arrived)
			if (selected) fillCardFact(selected);
		})
		.catch((err) => console.warn('Fun facts unavailable', err));

	// Card carousel interactions (buttons + horizontal touch swipe)
	card.querySelector<HTMLButtonElement>('.card-match-jump')?.addEventListener('click', (e) => {
		e.stopPropagation();
		if (cardMatchIdx > 0 && cardMatchIdx < cardSlides.length) renderCardSlide(cardMatchIdx);
	});
	const cardPhoto = card.querySelector<HTMLElement>('.card-photo')!;
	let swipeX = 0;
	let swipeY = 0;
	cardPhoto.addEventListener('pointerdown', (e) => {
		swipeX = e.clientX;
		swipeY = e.clientY;
	});
	cardPhoto.addEventListener('pointerup', (e) => {
		if (cardSlides.length <= 1) return;
		const dx = e.clientX - swipeX;
		const dy = e.clientY - swipeY;
		if (Math.abs(dx) > 28 && Math.abs(dx) > Math.abs(dy)) renderCardSlide(cardSlideIdx + (dx < 0 ? 1 : -1));
	});

	const zoomBy = (f: number) => {
		cam.zoomAt(cam.vw / 2, cam.vh / 2, f);
		onViewChange();
		requestRender();
	};
	root.querySelectorAll<HTMLButtonElement>('[data-act]').forEach((b) =>
		b.addEventListener('click', (e) => {
			const act = b.dataset.act;
			if (act === 'in') zoomBy(1.8);
			else if (act === 'out') zoomBy(1 / 1.8);
			else if (act === 'home') goHome();
			else if (act === 'info') {
				if (!changelogBackdrop.hidden) setChangelogOpen(false);
				panel.hidden = !panel.hidden;
				if (!panel.hidden) fillCredits();
			} else if (act === 'close-info') panel.hidden = true;
			else if (act === 'changelog') setChangelogOpen(changelogBackdrop.hidden);
			else if (act === 'close-changelog') setChangelogOpen(false);
			else if (act === 'close-card') deselect();
			else if (act === 'card-prev') {
				e.stopPropagation();
				renderCardSlide(cardSlideIdx - 1);
			} else if (act === 'card-next') {
				e.stopPropagation();
				renderCardSlide(cardSlideIdx + 1);
			} else if (act === 'search-open') {
				if (narrow() && !searchRoot.classList.contains('open')) openSearch();
				else searchInput.focus();
			} else if (act === 'search-clear') {
				applySearchWord('');
			} else if (act === 'facts-toggle') setFactsOpen(factsHead.getAttribute('aria-expanded') !== 'true');
			else if (act === 'edges') setEdges(edges === 'web' ? 'depth' : 'web');
		}),
	);

	window.addEventListener('keydown', (e) => {
		if (e.defaultPrevented || e.isComposing || (e.target instanceof HTMLElement && (e.target.isContentEditable || e.target.matches('textarea, select, input:not(.search-input)')))) return;
		if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
			e.preventDefault();
			openSearch();
			return;
		}
		if (!changelogBackdrop.hidden) {
			if (e.key === 'Escape') {
				e.preventDefault();
				setChangelogOpen(false);
			}
			return;
		}
		if (e.target instanceof HTMLInputElement || e.metaKey || e.ctrlKey || e.altKey) return;
		const step = 90;
		if (e.key === '/') {
			e.preventDefault();
			openSearch();
			return;
		} else if (e.key === '+' || e.key === '=') zoomBy(1.6);
		else if (e.key === '-' || e.key === '_') zoomBy(1 / 1.6);
		else if (e.key === 'ArrowLeft') cam.panBy(step, 0);
		else if (e.key === 'ArrowRight') cam.panBy(-step, 0);
		else if (e.key === 'ArrowUp') cam.panBy(0, step);
		else if (e.key === 'ArrowDown') cam.panBy(0, -step);
		else if (e.key === '0' || e.key === 'Home') cam.flyTo(homeView(), performance.now());
		else if (e.key === 'Escape') {
			if (!searchDrop.hidden) {
				closeSearch(true);
				return;
			}
			panel.hidden = true;
			deselect();
			return;
		} else if (e.key === 'e' || e.key === 'E') {
			setEdges(edges === 'web' ? 'depth' : 'web');
			return;
		} else return;
		e.preventDefault();
		onViewChange();
		requestRender();
	});

	// ── keyboard route to the biggest groups
	const jump = root.querySelector<HTMLElement>('.jump')!;
	for (const md of medals.filter((x) => x.m.tier === 1 && x.m.label).slice(0, 40)) {
		const b = document.createElement('button');
		b.type = 'button';
		const photo = document.createElement('i');
		chipStyle(photo, md, 30);
		b.append(photo, md.m.label!);
		b.addEventListener('click', () => open(targetOfMedal(md)));
		jump.append(b);
	}

	// ── credits
	let creditsFilled = false;
	async function fillCredits() {
		if (creditsFilled) return;
		creditsFilled = true;
		const list = panel.querySelector<HTMLElement>('.credits')!;
		const credits = await getCredits();
		if (!credits) {
			list.textContent = 'Photo credits could not be loaded.';
			creditsFilled = false;
			return;
		}
		const frag = document.createDocumentFragment();
		// `medals` is already ordered largest group first
		for (const md of medals) {
			const rec = credits[md.m.key];
			// (a group pictured by a collage has a line only if its own photo is shown somewhere)
			if (!rec?.page) continue;
			const li = document.createElement('li');
			li.append(
				extLink(rec.page, md.m.label || md.m.sci || md.m.key),
				` — ${rec.artist || 'author named at the source'}, `,
				extLink(rec.licenseUrl, rec.license || 'see source'),
			);
			frag.append(li);
		}
		list.replaceChildren(frag);
	}

	// A lost GPU context takes every texture with it; starting over is the simplest sound recovery.
	canvas.addEventListener('webglcontextlost', (e) => e.preventDefault());
	canvas.addEventListener('webglcontextrestored', () => location.reload());

	// ── go
	ready = true;
	new ResizeObserver(resize).observe(canvas);
	resize();
	const m = /^#(-?[\d.]+),(-?[\d.]+),([\d.]+)$/.exec(location.hash);
	if (m) cam.jump({ x: Number(m[1]), y: Number(m[2]), zoom: Number(m[3]) });
	canvas.style.cursor = 'grab';
	updateTrail();
	requestRender();
	loading.dataset.state = 'done';

	// Arriving from a search or a fun fact on another era's map (`?open=first:count`): open
	// what was asked for, once the smaller groups' photos are in.
	{
		const params = new URLSearchParams(location.search);
		const asked = /^(\d+):(\d+)$/.exec(params.get('open') ?? '');
		if (asked) {
			params.delete('open');
			const qs = params.toString().replace(/%2C/g, ',');
			history.replaceState(null, '', `${location.pathname}${qs ? `?${qs}` : ''}`);
			void Promise.all([moreLoaded, factsLoaded]).then(() => {
				const f = factByRange.get(`${asked[1]}:${asked[2]}`);
				const md = medalByRange.get(`${asked[1]}:${asked[2]}`);
				if (f) open(targetOfFact(f));
				else if (md) open(targetOfMedal(md));
			});
		}
	}

	// Names in the margin wait for the web font (their sizes depend on it) and
	// for the smaller groups (whose photos they must not cover).
	Promise.all([moreLoaded, document.fonts?.ready]).then(() => {
		buildCallouts();
		layoutCallouts();
	});
	// Photo credits are wanted the moment a card opens: fetch them once things are quiet.
	setTimeout(getCredits, 1500);

	// Handy for debugging and for scripted screenshots.
	(window as unknown as { atlas: unknown }).atlas = {
		cam,
		medals,
		get shown() {
			return shownMedals;
		},
		get selected() {
			return selected;
		},
		/** Look up a stable ID only on request, never in the drawing or search paths. */
		async selectedTaxonId() {
			const target = selected;
			if (!target) return null;
			const id = await resolveTaxon(target);
			return selected === target ? id : null;
		},
		/** the photos of the selection's partners now on the map */
		get partners() {
			return partnerDiscs.items.filter((d) => d.alpha > 0.5).map((d) => ({ name: d.name, x: d.sx, y: d.sy, r: d.r }));
		},
		flyTo: (v: View) => {
			cam.flyTo(v, performance.now());
			requestRender();
		},
		jump: (v: View) => {
			cam.jump(v);
			onViewChange();
			requestRender();
		},
		home: homeView,
		/** selects a group and flies to it, as a step of the trail does */
		open: (key: string) => {
			const md = medals.find((x) => x.m.key === key);
			if (md) open(targetOfMedal(md));
		},
		/** selects whatever is at a point of the screen, as a click there does */
		pick: (x: number, y: number) => {
			const t = targetAt(x, y);
			if (t) select(t);
			return t?.label ?? null;
		},
		/** flies to the selection, as a double-click on it does */
		zoom: () => {
			if (selected) zoomTo(selected);
		},
		/** how photo edges are drawn: 'depth' or 'web' */
		get edges() {
			return edges;
		},
		setEdges,
		/** the map layers that are on (see layers.ts) */
		get layers() {
			return [...layersOn];
		},
		setLayer,
		search: (q: string) => searchEngine.search(q),
	};
}
