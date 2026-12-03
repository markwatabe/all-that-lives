// The outline of a group's photo, which says where the group stands in the tree.
//
// Every photo used to be the same plain disc, whether it stood for a kingdom
// or for a genus nine groups down. There are now two ways of drawing its edge,
// and the page can switch between them to compare:
//
//   by depth  Each level of nesting adds ripples all round the edge, like the
//             milled edge of a coin: none for an outermost group, a great many
//             for one deep in the tree.
//
//   as a web  A fine line joins every photo to the photo of the group around
//             it, thicker at the parent's end than at the child's, and the
//             edge rises into a crest wherever a line leaves it. A group with
//             nothing inside it has one crest, toward its parent; a group
//             with dozens of groups inside it is rippled all round. Crests
//             come with their lines, as zooming in brings a child's photo
//             onto the map. The lines that lead down to whatever is selected
//             are lit, with dashes of light running down them.
//
// Either way, each level down also sets the photo closer to the map, so that
// its shadow shrinks.
//
// On the map the photo shader draws the edge (MEDAL_FS in shaders.ts): by depth
// from edgeWaves and edgeDip, as a web from the heights that webProfile lays
// out round the edge. Off the map (trail, tooltip, jump list) photos are cut by
// CSS clip-paths from edgeStyles: to their level's outline by depth, to a plain
// disc as a web, where an edge would have no lines to meet.

export type EdgeStyle = 'depth' | 'web';

/** How far a photo's shadow reaches, in CSS pixels: every level down sets the photo closer to the map. */
export function shadowReach(depth: number): number {
	return Math.max(2, 16 * 0.81 ** depth);
}

// ───────────────────────── by depth ─────────────────────────

/** The deepest level with an outline of its own: anything nested deeper shares it. */
export const MAX_LEVEL = 10;

/** Ripples round the edge of a photo whose group lies inside `depth` other photo groups: none for the outermost. */
export function edgeWaves(depth: number): number {
	return depth <= 0 ? 0 : 10 + 2 * Math.min(depth, MAX_LEVEL);
}

/** How far each ripple dips in, as a fraction of the radius. Finer ripples are a little shallower. */
export function edgeDip(waves: number): number {
	return waves ? 0.085 - 0.02 * Math.max(0, Math.min(1, (waves - 12) / 16)) : 0;
}

/**
 * Distance from the centre to the edge at angle `a` (radians from the top), as
 * a fraction of the full radius. Crests touch the full radius, one of them at
 * the top; troughs dip in. The photo shader computes the same.
 */
function edgeRadius(a: number, waves: number, dip: number): number {
	return 1 - dip * 0.5 * (1 - Math.cos(waves * a));
}

/**
 * CSS for the photos shown off the map: one rule per level, setting the shape
 * that cuts the photo to that level's outline (`--edge`) and the shape of the
 * pale rim that runs along it (`--rim`). Coordinates are percentages, so a rule
 * serves a photo of any size; the rim is `rim` of the photo's width.
 *
 * @param selector  the selector for a photo at a given level
 * @param plain     the selector for photos that are to be plain discs whatever their level
 */
export function edgeStyles(selector: (level: number) => string, plain: string, rim = 0.05): string {
	const point = (a: number, radius: number) => `${(50 + 50 * radius * Math.sin(a)).toFixed(1)}% ${(50 - 50 * radius * Math.cos(a)).toFixed(1)}%`;
	const rules: string[] = [];
	for (let level = 0; level <= MAX_LEVEL; level++) {
		const waves = edgeWaves(level);
		const dip = edgeDip(waves);
		const steps = waves ? waves * 8 : 72;
		const outer: string[] = [];
		const inner: string[] = [];
		for (let i = 0; i < steps; i++) {
			const a = (i / steps) * 2 * Math.PI;
			const radius = edgeRadius(a, waves, dip);
			outer.push(point(a, radius));
			inner.push(point(a, radius - 2 * rim));
		}
		// The rim is the band between the two outlines: one path that runs round
		// the outer and then round the inner, filled where it has wound once.
		const band = [...outer, outer[0], ...inner, inner[0]];
		const shapes = `{--edge:polygon(${outer.join(',')});--rim:polygon(evenodd,${band.join(',')})}`;
		rules.push(selector(level) + shapes);
		if (level === 0) rules.push(plain + shapes);
	}
	return rules.join('\n');
}

// ───────────────────────── as a web ─────────────────────────

/** How many heights round the edge a web-style outline is laid out in. */
export const PROFILE_SIZE = 512;

/** How far inside its full radius the edge of a web-style photo lies where no line leaves it: as deep as the broadest ripples. */
export const WEB_DIP = edgeDip(12);

const TURN = 2 * Math.PI;
/** Half the width of a crest with no others near it: one ripple of the twelve-ripple edge. */
const CREST = Math.PI / 12;
/** How far along the edge, either way, other lines count toward how crowded a crest is. */
const NEAR = Math.PI / 4;

/**
 * How far the troughs beside a crest of this half-width go down. Crests that
 * stand close together are narrow, and narrow ripples are shallower, as they
 * are by depth: otherwise the edge would be cut into slits.
 */
function troughDip(half: number): number {
	const waves = Math.PI / half; // the ripples there would be, were they this wide all the way round
	return waves <= 28 ? edgeDip(waves) : (edgeDip(28) * 28) / waves;
}

/**
 * Lays out the edge of a web-style photo: how high it stands at each of
 * `out.length` points round it, from 0 (the plain edge, let in by WEB_DIP) to
 * 255 (a crest, at the full radius). Point `k` lies at angle
 * `(k + 0.5) / out.length` of a turn, measured as the lines' angles are.
 *
 * Every line makes a crest where it leaves, as strong as the line itself, so
 * that a crest swells as the photo at its other end appears. A crest on its
 * own is one broad ripple. Crests that crowd together narrow to share the edge
 * between them, and the troughs between them grow shallower: a stretch of edge
 * with many lines is a run of fine ripples that falls away at either end. How
 * crowded a crest is counts its neighbours by their strength, so a newcomer
 * elbows its way in smoothly.
 *
 * @param angles     the direction each line leaves in, in radians
 * @param strengths  how far each line has appeared, 0 to 1
 * @param count      how many lines there are
 * @param halves     if given, receives half the width of each line's crest, in radians: the stretch of edge the line has to itself
 */
export function webProfile(angles: ArrayLike<number>, strengths: ArrayLike<number>, count: number, out: Uint8Array, halves?: Float32Array): void {
	out.fill(0);
	const n = out.length;
	for (let i = 0; i < count; i++) {
		const strength = strengths[i];
		if (halves) halves[i] = CREST;
		if (strength <= 0) continue;
		// lines per radian hereabouts
		let crowd = 0;
		for (let j = 0; j < count; j++) {
			let gap = Math.abs(angles[j] - angles[i]) % TURN;
			if (gap > Math.PI) gap = TURN - gap;
			if (gap < NEAR) crowd += strengths[j] * (1 - gap / NEAR);
		}
		crowd /= NEAR;
		// Half the room there is per line: evenly spaced crests then meet trough to trough.
		const half = Math.min(CREST, 1 / (2 * crowd));
		if (halves) halves[i] = half;
		const sunk = troughDip(half) / WEB_DIP; // how far down the troughs beside it go, of the way to the plain edge
		// The crest falls to its troughs, then, if there is no neighbour to take over, on down a skirt to the plain edge.
		const reach = half + CREST;
		const first = Math.ceil(((angles[i] - reach) / TURN) * n - 0.5);
		const last = Math.floor(((angles[i] + reach) / TURN) * n - 0.5);
		for (let k = first; k <= last; k++) {
			const off = Math.abs(((k + 0.5) / n) * TURN - angles[i]);
			const height =
				off <= half
					? 1 - sunk * 0.5 * (1 - Math.cos((Math.PI * off) / half))
					: (1 - sunk) * 0.5 * (1 + Math.cos((Math.PI * (off - half)) / CREST));
			const value = Math.round(255 * strength * height);
			const at = ((k % n) + n) % n;
			if (value > out[at]) out[at] = value;
		}
	}
}
