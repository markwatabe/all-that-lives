// GLSL for the atlas. Three programs: the map itself (one full-screen pass that
// resolves 2.4M hexagonal cells straight from textures), the photo medallions,
// and the fine lines that join a medallion to its parent's in the web style.

import { PROFILE_SIZE, WEB_DIP } from './edge';

export const QUAD_VS = /* glsl */ `#version 300 es
in vec2 aPos;
void main() {
	gl_Position = vec4(aPos, 0.0, 1.0);
}`;

export const MAP_FS = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;

uniform vec2 uRes;       // drawing buffer size
uniform vec2 uCenter;    // world position at the middle of the screen (cells)
uniform float uZoom;     // device pixels per cell
uniform vec2 uGrid;      // texture size in cells
uniform sampler2D uColor;   // territory tint, premultiplied, mipmapped
uniform sampler2D uBorder;  // rgb: importance of the E / NE / NW edge, a: their max (max-mipmapped)
uniform usampler2D uIdx;    // species index + 1, 0 over ocean
uniform vec4 uHover;     // species interval under the pointer (xy) and the one it just left (zw), as index + 1
uniform vec4 uHoverAmt;  // how strongly each is highlighted (xy) and how far the rest of the map recedes for each (zw)
uniform vec4 uSelect;    // species interval that is selected (xy, as index + 1), outline strength (z), and background focus desaturation (w)
uniform float uPx;       // device pixel ratio
uniform float uLayerDim; // subtle dimming when an ecological layer is active (0..1)

out vec4 outColor;

const float S3 = 0.8660254037844386;

// Which hexagon a world position falls in (offset coordinates: col, row).
ivec2 cellAt(vec2 w) {
	float rf = w.y / S3;
	float qf = w.x - 0.5 * rf;
	float sf = -qf - rf;
	float rq = round(qf), rr = round(rf), rs = round(sf);
	float dq = abs(rq - qf), dr = abs(rr - rf), ds = abs(rs - sf);
	if (dq > dr && dq > ds) rq = -rr - rs;
	else if (dr > ds) rr = -rq - rs;
	int row = int(rr);
	return ivec2(int(rq) + (row >> 1), row);
}

bool inGrid(ivec2 c) {
	return c.x >= 0 && c.y >= 0 && c.x < int(uGrid.x) && c.y < int(uGrid.y);
}

float idAt(vec2 w) {
	ivec2 c = cellAt(w);
	return inGrid(c) ? float(texelFetch(uIdx, c, 0).r) : 0.0;
}

// An edge's stored value is 12*log2(species in the largest clade it bounds).
// Turn that into how big that clade is on screen right now, in CSS pixels.
float cladePx(float s) {
	return s > 254.5 ? 1.0e5 : (uZoom / uPx) * exp2(s / 24.0);
}

// Outlines appear once the clade they enclose is big enough to read, and get
// heavier as it grows: a cartographer's hierarchy of borders.
float lineAlpha(float s) {
	if (s < 0.5) return 0.0;
	float d = cladePx(s);
	return smoothstep(14.0, 52.0, d) * mix(0.42, 0.9, smoothstep(60.0, 900.0, d));
}

float lineHalfWidth(float s) {
	return uPx * mix(0.5, 1.35, smoothstep(70.0, 1100.0, cladePx(s)));
}

float edge(float s, float distPx) {
	float w = lineHalfWidth(s);
	return lineAlpha(s) * (1.0 - smoothstep(w - 0.55, w + 0.55, distPx));
}

float hash(float n) {
	return fract(sin(n * 12.9898) * 43758.5453);
}

// x: 1 inside the species interval, y: 1 along its outline
vec2 highlight(vec2 range, float id, vec4 around) {
	if (range.y <= range.x) return vec2(0.0);
	float inside = step(range.x, id) * step(id, range.y - 0.5);
	vec4 near4 = step(vec4(range.x), around) * step(around, vec4(range.y - 0.5));
	float rim = step(0.5, dot(abs(near4 - inside), vec4(1.0)));
	return vec2(inside, rim);
}

void main() {
	vec2 px = gl_FragCoord.xy - 0.5 * uRes;
	vec2 w = uCenter + vec2(px.x, -px.y) / uZoom;
	vec2 uv = vec2((w.x + 0.25) / uGrid.x, (w.y / S3 + 0.5) / uGrid.y);
	float inside = step(0.0, uv.x) * step(uv.x, 1.0) * step(0.0, uv.y) * step(uv.y, 1.0);
	float lod = max(0.0, -log2(uZoom));
	float near = smoothstep(1.3, 2.8, uZoom);

	// ── far: cells are smaller than pixels, so let the mip chains do the work
	vec4 land = texture(uColor, uv) * inside;
	float sFar = textureLod(uBorder, uv, lod).a * 255.0 * inside;
	float line = min(1.0, lineAlpha(sFar) * 1.7);

	// ── near: resolve the actual hexagon under this pixel
	float cellShade = 1.0;
	if (near > 0.0) {
		ivec2 c = cellAt(w);
		vec4 nLand = vec4(0.0);
		float nLine = 0.0;
		if (inGrid(c)) {
			int odd = c.y & 1;
			vec2 centre = vec2(float(c.x) + 0.5 * float(odd), float(c.y) * S3);
			vec2 d = w - centre;
			nLand = texelFetch(uColor, c, 0);
			bool detailed = textureSize(uBorder, 0).x > 1;
			vec3 b0 = detailed ? texelFetch(uBorder, c, 0).rgb * 255.0 : vec3(0.0);
			float bW = detailed && inGrid(c + ivec2(-1, 0)) ? texelFetch(uBorder, c + ivec2(-1, 0), 0).r * 255.0 : 0.0;
			ivec2 cSW = c + ivec2(odd - 1, -1);
			ivec2 cSE = c + ivec2(odd, -1);
			float bSW = detailed && inGrid(cSW) ? texelFetch(uBorder, cSW, 0).g * 255.0 : 0.0;
			float bSE = detailed && inGrid(cSE) ? texelFetch(uBorder, cSE, 0).b * 255.0 : 0.0;

			// distance (in device px) from this pixel to each of the six edges
			float e0 = (0.5 - d.x) * uZoom;
			float e1 = (0.5 - dot(d, vec2(0.5, S3))) * uZoom;
			float e2 = (0.5 - dot(d, vec2(-0.5, S3))) * uZoom;
			float e3 = (0.5 + d.x) * uZoom;
			float e4 = (0.5 + dot(d, vec2(0.5, S3))) * uZoom;
			float e5 = (0.5 + dot(d, vec2(-0.5, S3))) * uZoom;
			nLine = max(max(edge(b0.r, e0), edge(b0.g, e1)), edge(b0.b, e2));
			nLine = max(nLine, max(edge(bW, e3), max(edge(bSW, e4), edge(bSE, e5))));

			// once cells are large, give each species its own bead
			float eMin = min(min(min(e0, e1), min(e2, e3)), min(e4, e5));
			float bead = smoothstep(5.0, 13.0, uZoom / uPx);
			float gap = 1.0 - smoothstep(0.0, 1.1 * uPx, eMin);
			cellShade = 1.0 - bead * (0.2 * gap) + bead * 0.07 * (eMin / (0.5 * uZoom) - 0.45);
			float id = float(texelFetch(uIdx, c, 0).r);
			cellShade *= 1.0 + smoothstep(2.5, 7.0, uZoom / uPx) * 0.075 * (hash(id) - 0.5);
		}
		land = mix(land, nLand, near);
		line = mix(line, nLine, near);
	}

	// ── land shading: soft shelf toward the coast, faint trough along major borders
	float interior = textureLod(uColor, uv, lod + 3.5).a * inside;
	float trough = lineAlpha(textureLod(uBorder, uv, lod + 2.0).a * 255.0 * inside);
	vec3 rgb = land.rgb * cellShade;
	rgb *= mix(0.84, 1.0, smoothstep(0.45, 0.98, interior));
	rgb *= 1.0 - 0.09 * trough * (1.0 - near * 0.6);
	rgb *= 1.0 - 0.72 * line;

	// ── ocean
	vec2 sp = gl_FragCoord.xy / uRes - 0.5;
	vec3 ocean = mix(vec3(0.043, 0.058, 0.094), vec3(0.022, 0.03, 0.052), smoothstep(0.1, 0.75, length(sp)));
	float halo = textureLod(uColor, uv, lod + 4.5).a * inside;
	ocean += vec3(0.035, 0.07, 0.11) * halo * halo * 1.5;

	float id = 0.0;
	bool needId = max(max(uHoverAmt.x, uHoverAmt.y), max(uSelect.z, uSelect.w)) > 0.002;
	if (needId) {
		id = idAt(w);
		if (uSelect.w > 0.002) {
			float inSel = uSelect.y > uSelect.x ? step(uSelect.x, id) * step(id, uSelect.y - 0.5) : 0.0;
			float luma = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
			rgb = mix(rgb, vec3(luma), uSelect.w * (1.0 - inSel));
		}
	}
	if (uLayerDim > 0.002) {
		float luma = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
		rgb = mix(rgb, vec3(luma), 0.28 * uLayerDim) * (1.0 - 0.12 * uLayerDim);
	}

	vec3 col = ocean * (1.0 - land.a) + rgb;

	// ── hover: a quiet lift for the territory under the pointer, a fine outline,
	// and the rest of the map receding a touch. Two territories are tracked so
	// that moving from one to the next cross-fades instead of jumping.
	//
	// The selected territory keeps a firmer outline for as long as it is
	// selected, so that the card beside the map has a place on it.
	if (max(max(uHoverAmt.x, uHoverAmt.y), uSelect.z) > 0.002) {
		float o = 1.2 * uPx / uZoom;
		vec4 around = vec4(idAt(w + vec2(o, 0.0)), idAt(w - vec2(o, 0.0)), idAt(w + vec2(0.0, o)), idAt(w - vec2(0.0, o)));
		vec2 hNow = highlight(uHover.xy, id, around) * uHoverAmt.x;
		vec2 hOld = highlight(uHover.zw, id, around) * uHoverAmt.y;
		float lift = max(hNow.x, hOld.x);
		float rim = max(hNow.y, hOld.y);
		float recede = max(uHoverAmt.x * uHoverAmt.z, uHoverAmt.y * uHoverAmt.w) * (1.0 - lift);
		col *= 1.0 - 0.1 * recede;
		col = col * (1.0 + 0.045 * lift) + 0.01 * lift;
		col = mix(col, vec3(1.0, 0.98, 0.93), rim * mix(0.3, 0.52, near));
		if (uSelect.z > 0.002) {
			// a white line cased in shadow, so that it tells on any colour
			float q = 1.6 * o;
			vec4 wide = vec4(idAt(w + vec2(q, q)), idAt(w + vec2(-q, q)), idAt(w + vec2(q, -q)), idAt(w - vec2(q, q)));
			float line = highlight(uSelect.xy, id, around).y;
			float casing = highlight(uSelect.xy, id, wide).y * (1.0 - line);
			col *= 1.0 - 0.38 * casing * uSelect.z;
			col = mix(col, vec3(1.0, 0.99, 0.96), line * uSelect.z * mix(0.82, 0.95, near));
		}
	}

	// ── vignette
	col *= 1.0 - 0.22 * smoothstep(0.35, 0.85, length(sp));
	outColor = vec4(col, 1.0);
}`;

// Puts the copy kept of the map back on screen, pixel for pixel (see frame in app.ts).
export const COPY_FS = /* glsl */ `#version 300 es
precision highp float;
uniform sampler2D uMap;
out vec4 outColor;
void main() {
	outColor = texelFetch(uMap, ivec2(gl_FragCoord.xy), 0);
}`;

export const MEDAL_VS = /* glsl */ `#version 300 es
in vec2 aCorner;   // unit quad corner, -1..1
in vec4 aPlace;    // centre x, centre y (device px, origin top-left), radius px, alpha
in vec4 aUv;       // u0, v0, u size, v size
in vec4 aStyle;    // tint rgb (used when the photo has not loaded), has-photo flag
in vec4 aEdge;     // by depth: ripples round the edge, how far they dip in (fraction of the radius); shadow reach px; selected
in float aRow;     // as a web: which row of uProfile holds the heights round this photo's edge (across all pages)
in float aDesat;   // 1 when another item is selected and this photo is not on its path
uniform vec2 uRes;
uniform vec4 uPulse; // the selected species' own photo (see MEDAL_FS): y, how far its ring of light spreads past the edge, px
out vec2 vLocal;
out float vRadius;
out float vAlpha;
out vec4 vUv;
out vec4 vStyle;
out vec4 vEdge;
flat out float vRow;
out float vDesat;
void main() {
	// room for the shadow, which falls a little below the photo, and for a pulse's ring of light
	float ext = aPlace.z + max(1.3 * aEdge.z, uPulse.y) + 1.5;
	vec2 p = aPlace.xy + aCorner * ext;
	vLocal = aCorner * ext;
	vRadius = aPlace.z;
	vAlpha = aPlace.w;
	vUv = aUv;
	vStyle = aStyle;
	vEdge = aEdge;
	vRow = aRow;
	vDesat = aDesat;
	gl_Position = vec4(p.x / uRes.x * 2.0 - 1.0, 1.0 - p.y / uRes.y * 2.0, 0.0, 1.0);
}`;

export const MEDAL_FS = /* glsl */ `#version 300 es
precision highp float;
uniform sampler2D uTex;
uniform highp sampler2DArray uProfile;  // as a web: how high the edge stands round each photo (0 the plain edge, 1 a crest), a row apiece
uniform vec2 uWeb;           // how far the web style is in force (0: ripples by depth), and how far its lines have come in
uniform float uPx;
uniform vec4 uRimTint;       // a partner of the selection: its rim takes the colour of their link (rgb, amount)
uniform vec4 uPulse;         // the selected species' own photo: how far round its pulse is (0..1), how far its ring spreads past the edge (px), how strongly it pulses (0 on every other photo)
in vec2 vLocal;
in float vRadius;
in float vAlpha;
in vec4 vUv;
in vec4 vStyle;
in vec4 vEdge;
flat in float vRow;
in float vDesat;
out vec4 outColor;

const float PI = 3.141592653589793;
const float WEB_DIP = ${WEB_DIP};
const float PROFILE = ${PROFILE_SIZE}.0;

// How far inside the photo's edge a point is, in pixels (negative outside).
//
// The edge is a circle let in a little everywhere but at its crests, which
// touch the full radius. Drawn by depth, the crests are ripples all the way
// round (one of them at the top), more of them the deeper the group is nested.
// Drawn as a web, there is a crest wherever a line leaves for another photo, at
// the heights laid out in uProfile. edge.ts holds the rules for both, and cuts
// the photos shown off the map to match.
float inEdge(vec2 p, float r) {
	float d = length(p);
	// (well inside either edge: no need to work out where it runs)
	if (d < 0.5 * r) return r * (1.0 - max(vEdge.y, WEB_DIP)) - d;
	float at = atan(p.y, p.x);
	// by depth: how far in the edge lies here, and how fast that changes round it
	float turn = vEdge.x * (at + 0.5 * PI);
	float inset = vEdge.y * 0.5 * (1.0 - cos(turn));
	float slope = vEdge.y * 0.5 * vEdge.x * sin(turn);
	if (uWeb.x > 0.0) {
		float u = at / (2.0 * PI);
		float rows = float(textureSize(uProfile, 0).y);
		vec2 rowPage = vec2((mod(vRow, rows) + 0.5) / rows, floor(vRow / rows));
		float here = textureLod(uProfile, vec3(u, rowPage), 0.0).r;
		float next = textureLod(uProfile, vec3(u + 1.0 / PROFILE, rowPage), 0.0).r;
		inset = mix(inset, WEB_DIP * uWeb.y * (1.0 - here), uWeb.x);
		slope = mix(slope, WEB_DIP * uWeb.y * (here - next) * PROFILE / (2.0 * PI), uWeb.x);
	}
	// where the edge runs at a slant, measure across it, not along the radius
	float slant = r * slope / d;
	return (r * (1.0 - inset) - d) / sqrt(1.0 + slant * slant);
}

void main() {
	float d = length(vLocal);
	float r = vRadius;
	float e = inEdge(vLocal, r);
	float disc = smoothstep(0.0, 1.2, e);
	vec2 uv01 = clamp(vLocal / r * 0.5 + 0.5, 0.0, 1.0);
	vec3 photo = texture(uTex, vUv.xy + uv01 * vUv.zw).rgb;
	// before the photo arrives: a quiet tinted disc
	vec3 blank = vStyle.rgb * (0.75 + 0.35 * (0.5 - uv01.y));
	vec3 col = mix(blank, photo, vStyle.a);
	if (vDesat > 0.001) {
		float luma = dot(col, vec3(0.2126, 0.7152, 0.0722));
		col = mix(col, vec3(luma), vDesat);
	}
	col *= mix(1.0, 0.86, smoothstep(0.72, 1.0, d / r));
	// a pulse: the rim swells and brightens quickly, then settles while a ring of light spreads from it and fades
	float t = uPulse.x;
	float swell = smoothstep(0.0, 0.12, t) * (1.0 - smoothstep(0.12, 0.75, t));
	float beat = uPulse.z * swell;
	// pale rim, like a mounted specimen: it follows the ripples, and is whiter and heavier on the selected photo
	float rim = clamp(r * 0.055, 1.25 * uPx, 3.5 * uPx) * (1.0 + 0.6 * vEdge.w + 0.5 * uRimTint.a + 0.8 * beat);
	float onRim = 1.0 - smoothstep(rim, rim + 1.0, e);
	vec3 rimCol = mix(mix(vec3(0.96, 0.94, 0.9), vec3(1.0), vEdge.w), uRimTint.rgb, uRimTint.a);
	rimCol = mix(rimCol, vec3(1.0, 0.97, 0.86), 0.6 * beat);
	col = mix(col, rimCol, onRim * mix(0.92, 1.0, vEdge.w));
	// soft shadow, cast a little downward: the closer a photo lies to the map, the less of it there is
	float reach = vEdge.z;
	float sh = smoothstep(-reach, 1.0, inEdge(vLocal - vec2(0.0, 0.3 * reach), r));
	sh = sh * sh * 0.6 * (1.0 - disc);
	// round a pulsing photo, a glow that swells with each beat and the ring it sends out
	float glow = 0.0;
	if (uPulse.z > 0.0) {
		float beyond = max(-e, 0.0);
		float spread = max(uPulse.y, 1.0);
		float at = t * spread;
		float width = 1.5 * uPx + 0.1 * at;
		float ring = exp(-((beyond - at) * (beyond - at)) / (width * width)) * (1.0 - t) * (1.0 - t) * smoothstep(0.0, 0.08, t);
		float halo = exp(-beyond / (0.16 * spread)) * (0.3 + 0.45 * swell);
		glow = clamp(max(0.85 * ring, halo), 0.0, 1.0) * uPulse.z * (1.0 - disc);
	}
	vec3 glowCol = mix(uRimTint.rgb, vec3(1.0, 0.95, 0.8), 0.3);
	outColor = vec4((glowCol * glow + col * disc * (1.0 - glow)) * vAlpha, (glow + (disc + sh) * (1.0 - glow)) * vAlpha);
}`;

export const LINK_VS = /* glsl */ `#version 300 es
in vec2 aCorner;   // unit quad corner: x along the line, y across it, -1..1
in vec4 aEnds;     // from the parent's photo (x, y) to the child's (x, y), in device px from the top left
in vec4 aLook;     // opacity; half the width at the parent's end and at the child's, px; how far it is lit, as part of the selection's lineage
uniform vec2 uRes;
uniform float uPx;
out float vAcross;
out vec2 vEnds;
out vec4 vLook;
void main() {
	vec2 along = aEnds.zw - aEnds.xy;
	float len = length(along);
	vec2 across = vec2(-along.y, along.x) / max(len, 1e-4);
	// (room for the swell at the parent's end, the casing of a lit line and the soft edge)
	float reach = max(aLook.y, aLook.z) * 2.0 + 2.0 * uPx + 1.0;
	float t = aCorner.x * 0.5 + 0.5;
	vec2 p = aEnds.xy + along * t + across * aCorner.y * reach;
	vAcross = aCorner.y * reach;
	vEnds = vec2(t, 1.0 - t) * len;
	vLook = aLook;
	gl_Position = vec4(p.x / uRes.x * 2.0 - 1.0, 1.0 - p.y / uRes.y * 2.0, 0.0, 1.0);
}`;

export const LINK_FS = /* glsl */ `#version 300 es
precision highp float;
uniform float uPx;
uniform float uFlow;   // how far the dashes of a lit line have run, px
uniform float uMotion; // 0 when movement is to be kept down: a lit line is then solid
in float vAcross;  // distance from the middle of the line, px
in vec2 vEnds;     // distance along it from the parent's end and from the child's, px
in vec4 vLook;
out vec4 outColor;
void main() {
	// thick at the parent's end and fine at the child's: the line shows which way the tree runs
	float half_ = mix(vLook.y, vLook.z, vEnds.x / max(vEnds.x + vEnds.y, 1e-3));
	// and it swells where it leaves the parent, as though drawn out of the rim
	// (not a line that starts out fine, for want of room among its neighbours)
	float swell = 1.0 - smoothstep(0.0, 14.0 * uPx, vEnds.x);
	half_ *= 1.0 + swell * swell * clamp((vLook.y - vLook.z) / (0.9 * uPx), 0.0, 1.0);
	float away = abs(vAcross);
	float body = 1.0 - smoothstep(half_ - 0.5, half_ + 0.5, away);
	// Lit, it is all but solid and cased in shadow, so as to tell on any colour,
	// and dashes of light run down it from the parent.
	float lit = vLook.w;
	float turn = fract((vEnds.x - uFlow) / (18.0 * uPx));
	float dash = mix(1.0, smoothstep(0.0, 0.14, turn) * (1.0 - smoothstep(0.52, 0.66, turn)), uMotion);
	float a = body * mix(vLook.x, 0.42 + 0.58 * dash, lit);
	float casing = 0.45 * lit * (1.0 - smoothstep(half_ + 0.5, half_ + 0.5 + 1.8 * uPx, away));
	outColor = vec4(mix(vec3(0.96, 0.94, 0.9), vec3(1.0, 0.99, 0.96), lit) * a, a + casing * (1.0 - a));
}`;

/**
 * Colour of a relationship by type code (src/atlas/shared/relations.js):
 * symbiosis by kind, every kind of parasitism red, diet green.
 */
const RELATION_COLOR = /* glsl */ `
vec3 typeColor(float tc) {
	if (tc < 0.5) return vec3(0.43, 0.91, 0.66);  // mutualism
	if (tc < 1.5) return vec3(0.36, 0.88, 0.90);  // endosymbiosis
	if (tc < 2.5) return vec3(0.95, 0.79, 0.41);  // mycorrhiza
	if (tc < 3.5) return vec3(0.46, 0.93, 0.85);  // lichen
	if (tc < 5.5) return vec3(0.65, 0.71, 0.99);  // commensalism / epibiosis
	if (tc < 11.5) return vec3(0.98, 0.29, 0.26); // parasitism, pathogens
	return vec3(0.38, 0.88, 0.30);                // diet
}`;

export const REL_VS = /* glsl */ `#version 300 es
in vec2 aRibbon;     // x: t in 0..1 along quadratic Bezier, y: -1..+1 across width
in vec4 aEnds;       // world coords (ax, ay, bx, by) in cells
in vec4 aMeta;       // rankA, rankB, typeCode, weightNorm
uniform vec2 uRes;
uniform vec2 uCenter;
uniform float uZoom;
uniform float uPx;
uniform float uPass;        // 0.0: ambient unfocused arcs, 1.0: hovered/selected arcs
uniform vec2 uHoverRange;   // [a, b) species rank interval, or (0, 0)
uniform vec2 uSelectRange;  // [a, b) species rank interval, or (0, 0)
out float vAcross;
out float vHalf;
out float vT;
out vec4 vMeta;
out float vFocus;

bool inRange(float r, vec2 rg) {
	return rg.y > rg.x && r >= rg.x - 0.25 && r < rg.y - 0.25;
}

void main() {
	bool selHit = inRange(aMeta.x, uSelectRange) || inRange(aMeta.y, uSelectRange);
	bool hovHit = inRange(aMeta.x, uHoverRange) || inRange(aMeta.y, uHoverRange);
	bool focused = selHit || hovHit;
	if ((uPass > 0.5) != focused) {
		gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
		return;
	}
	vec2 sA = (aEnds.xy - uCenter) * uZoom + 0.5 * uRes;
	vec2 sB = (aEnds.zw - uCenter) * uZoom + 0.5 * uRes;
	vec2 chord = sB - sA;
	float len = length(chord);
	if (len < 0.75 * uPx) {
		gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
		return;
	}
	vec2 dir = chord / len;
	vec2 perp = vec2(-dir.y, dir.x);
	float bendSign = chord.x >= 0.0 ? -1.0 : 1.0;
	float sag = min(len * (0.11 + 0.06 * fract(aMeta.x * 0.0173 + aMeta.y * 0.0091)), 210.0 * uPx);
	vec2 sC = 0.5 * (sA + sB) + perp * (bendSign * sag);
	vec2 bbMin = min(min(sA, sB), sC) - vec2(12.0 * uPx);
	vec2 bbMax = max(max(sA, sB), sC) + vec2(12.0 * uPx);
	if (bbMax.x < 0.0 || bbMin.x > uRes.x || bbMax.y < 0.0 || bbMin.y > uRes.y) {
		gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
		return;
	}
	float t = aRibbon.x;
	float mt = 1.0 - t;
	vec2 p = mt * mt * sA + 2.0 * mt * t * sC + t * t * sB;
	vec2 tang = 2.0 * mt * (sC - sA) + 2.0 * t * (sB - sC);
	float tLen = length(tang);
	vec2 tDir = tLen > 1e-4 ? tang / tLen : dir;
	vec2 nrm = vec2(-tDir.y, tDir.x);
	float zoomCss = uZoom / uPx;
	float zoomT = smoothstep(0.35, 10.0, zoomCss);
	float halfW = (focused ? mix(1.25, 2.25, zoomT) : mix(0.55, 1.25, zoomT) * (0.85 + 0.35 * aMeta.w)) * uPx;
	float reach = halfW + 1.2 * uPx;
	vec2 pos = p + nrm * (aRibbon.y * reach);
	vAcross = aRibbon.y * reach;
	vHalf = halfW;
	vT = t;
	vMeta = aMeta;
	vFocus = focused ? 1.0 : 0.0;
	gl_Position = vec4(pos.x / uRes.x * 2.0 - 1.0, 1.0 - pos.y / uRes.y * 2.0, 0.0, 1.0);
}`;

export const REL_FS = /* glsl */ `#version 300 es
precision highp float;
uniform float uPx;
uniform float uAlpha;
uniform float uFlow;
uniform float uMotion;
uniform float uZoom;
uniform float uAnyFocus;
in float vAcross;
in float vHalf;
in float vT;
in vec4 vMeta;
in float vFocus;
out vec4 outColor;
${RELATION_COLOR}

void main() {
	float body = 1.0 - smoothstep(max(0.0, vHalf - 0.6 * uPx), vHalf + 0.85 * uPx, abs(vAcross));
	if (body <= 0.002) discard;
	float endFade = smoothstep(0.0, 0.05, vT) * smoothstep(1.0, 0.95, vT);
	float zoomCss = uZoom / uPx;
	float ambientA = mix(0.036, 0.44, smoothstep(0.35, 12.0, zoomCss)) * (0.75 + 0.55 * vMeta.w) * (1.0 - 0.74 * uAnyFocus);
	float focusA = 0.84 + 0.14 * vMeta.w;
	float phase = fract(vT * 2.0 - uFlow);
	float pulse = uMotion * vFocus * smoothstep(0.0, 0.14, phase) * (1.0 - smoothstep(0.14, 0.42, phase));
	vec3 col = mix(typeColor(vMeta.z), vec3(1.0, 0.99, 0.95), 0.22 * vFocus + 0.55 * pulse);
	float a = body * mix(ambientA, focusA, vFocus) * mix(endFade, 1.0, 0.55 * vFocus) * uAlpha;
	outColor = vec4(col * a, a * mix(0.55, 0.85, vFocus));
}`;

// The relationships of what is selected, and nothing else: each edge a ribbon
// from source to target (parasite to host, eater to food) that is widest where
// it starts and tapers to a point where it arrives, with light running along it
// the same way. Symmetric kinds (mutualism, commensalism) keep an even width.
export const SEL_REL_VS = /* glsl */ `#version 300 es
in vec2 aRibbon;     // x: t in 0..1 along quadratic Bezier, y: -1..+1 across width
in vec4 aEnds;       // world coords (sx, sy, tx, ty) in cells, source first
in vec4 aMeta;       // sourceRank, targetRank, typeCode, strength 0..1
uniform vec2 uRes;
uniform vec2 uCenter;
uniform float uZoom;
uniform float uPx;
out float vAcross;
out float vHalf;
out float vT;
out vec4 vMeta;

void main() {
	vec2 sA = (aEnds.xy - uCenter) * uZoom + 0.5 * uRes;
	vec2 sB = (aEnds.zw - uCenter) * uZoom + 0.5 * uRes;
	vec2 chord = sB - sA;
	float len = length(chord);
	if (len < 0.75 * uPx) {
		gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
		return;
	}
	vec2 dir = chord / len;
	vec2 perp = vec2(-dir.y, dir.x);
	float bendSign = chord.x >= 0.0 ? -1.0 : 1.0;
	float sag = min(len * (0.11 + 0.06 * fract(aMeta.x * 0.0173 + aMeta.y * 0.0091)), 210.0 * uPx);
	vec2 sC = 0.5 * (sA + sB) + perp * (bendSign * sag);
	vec2 bbMin = min(min(sA, sB), sC) - vec2(12.0 * uPx);
	vec2 bbMax = max(max(sA, sB), sC) + vec2(12.0 * uPx);
	if (bbMax.x < 0.0 || bbMin.x > uRes.x || bbMax.y < 0.0 || bbMin.y > uRes.y) {
		gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
		return;
	}
	float t = aRibbon.x;
	float mt = 1.0 - t;
	vec2 p = mt * mt * sA + 2.0 * mt * t * sC + t * t * sB;
	vec2 tang = 2.0 * mt * (sC - sA) + 2.0 * t * (sB - sC);
	float tLen = length(tang);
	vec2 tDir = tLen > 1e-4 ? tang / tLen : dir;
	vec2 nrm = vec2(-tDir.y, tDir.x);
	float zoomT = smoothstep(0.35, 10.0, uZoom / uPx);
	float tc = aMeta.z;
	bool symmetric = tc < 0.5 || abs(tc - 4.0) < 0.5; // mutualism, commensalism
	float wide = mix(1.7, 3.3, zoomT) * (0.75 + 0.35 * aMeta.w);
	float taper = symmetric ? 0.5 : t;
	float halfW = mix(wide, 0.35, taper) * uPx;
	float reach = halfW + 1.2 * uPx;
	vec2 pos = p + nrm * (aRibbon.y * reach);
	vAcross = aRibbon.y * reach;
	vHalf = halfW;
	vT = t;
	vMeta = aMeta;
	gl_Position = vec4(pos.x / uRes.x * 2.0 - 1.0, 1.0 - pos.y / uRes.y * 2.0, 0.0, 1.0);
}`;

export const SEL_REL_FS = /* glsl */ `#version 300 es
precision highp float;
uniform float uPx;
uniform float uAlpha;
uniform float uFlow;
uniform float uMotion;
in float vAcross;
in float vHalf;
in float vT;
in vec4 vMeta;
out vec4 outColor;
${RELATION_COLOR}

void main() {
	float body = 1.0 - smoothstep(max(0.0, vHalf - 0.6 * uPx), vHalf + 0.85 * uPx, abs(vAcross));
	if (body <= 0.002) discard;
	float ends = smoothstep(0.0, 0.025, vT) * smoothstep(1.0, 0.985, vT);
	float phase = fract(vT * 2.5 - uFlow);
	float pulse = uMotion * smoothstep(0.0, 0.12, phase) * (1.0 - smoothstep(0.12, 0.4, phase));
	vec3 col = mix(typeColor(vMeta.z), vec3(1.0, 0.98, 0.93), 0.38 * pulse);
	float a = clamp(body * ends * vMeta.w * (0.82 + 0.35 * pulse), 0.0, 1.0) * uAlpha;
	outColor = vec4(col * a, a);
}`;

export const HEX_PIN_VS = /* glsl */ `#version 300 es
in vec2 aCorner; // -1..1 quad
in vec4 aPin;    // wx, wy, rank, typeCode
uniform vec2 uRes;
uniform vec2 uCenter;
uniform float uZoom;
uniform float uPx;
uniform float uMinRad; // minimum apothem in device px (0 for ambient, ~4*uPx for focused beacons)
out vec2 vLocal;
out float vApothem;
out float vType;
void main() {
	float apothem = max(uMinRad, 0.48 * uZoom);
	float ext = apothem * 1.2 + 2.5 * uPx;
	vec2 sc = (aPin.xy - uCenter) * uZoom + 0.5 * uRes;
	if (sc.x < -ext || sc.x > uRes.x + ext || sc.y < -ext || sc.y > uRes.y + ext) {
		gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
		return;
	}
	vec2 pos = sc + aCorner * ext;
	vLocal = aCorner * ext;
	vApothem = apothem;
	vType = aPin.w;
	gl_Position = vec4(pos.x / uRes.x * 2.0 - 1.0, 1.0 - pos.y / uRes.y * 2.0, 0.0, 1.0);
}`;

export const HEX_PIN_FS = /* glsl */ `#version 300 es
precision highp float;
uniform float uPx;
uniform float uAlpha;
uniform float uBeacon; // 1.0 for focused partner beacons, 0.0 for ambient hex rings
in vec2 vLocal;
in float vApothem;
in float vType;
out vec4 outColor;

const float S3 = 0.8660254037844386;
${RELATION_COLOR}

void main() {
	vec2 d = abs(vLocal);
	// Pointy-top hexagon signed distance from center
	float hexD = max(d.x, 0.5 * d.x + S3 * d.y);
	float stroke = max(1.1 * uPx, min(2.2 * uPx, vApothem * 0.16));
	float ring = 1.0 - smoothstep(stroke * 0.45, stroke * 0.45 + 0.9 * uPx, abs(hexD - vApothem));
	float fill = (1.0 - smoothstep(vApothem - 0.5 * uPx, vApothem + 0.5 * uPx, hexD)) * mix(0.14, 0.24, uBeacon);
	vec3 col = mix(typeColor(vType), vec3(1.0, 0.99, 0.95), 0.35 * uBeacon);
	float a = clamp(ring * mix(0.82, 0.96, uBeacon) + fill, 0.0, 1.0) * uAlpha;
	if (a <= 0.002) discard;
	outColor = vec4(col * a, a * 0.88);
}`;
