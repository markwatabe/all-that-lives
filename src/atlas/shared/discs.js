// How big a group's photo disc is drawn, shared by the build (which gives every
// disc a place and a zoom level to appear at) and the page (which draws them).
//
// A disc grows with the map until it reaches its cap, then stays that size.
// Once it has appeared it never goes away again as you zoom in: the build
// places discs so that a group's photo never collides with the photos of the
// groups that contain it, from the moment it appears onward.

/** Smallest radius, in CSS pixels, at which a photo is worth showing. */
export const MIN_RADIUS = 13;

/** Clear space kept between a photo and the photos of the groups around it, in CSS pixels. */
export const GAP = 5;

/**
 * Groups holding more than this share of all species have no photo on the map:
 * from the opening view onward you are already inside them.
 */
export const CONTEXT_SHARE = 0.45;

/**
 * Largest radius a group's photo reaches, in CSS pixels on a full-size screen.
 * Bigger groups get bigger photos, so nested groups can be told apart at a glance.
 *
 * @param {number} species  how many species the group holds
 * @param {number} tier     1 = curated (has a large photo), 2 = long tail (small tile only)
 */
export function discCap(species, tier) {
	const cap = Math.max(30, Math.min(104, 24 + 8.5 * Math.log2(species / 1000)));
	return tier === 1 ? cap : Math.min(cap, 50);
}

/**
 * The zoom from which two discs stay clear of each other for good.
 *
 * Each disc has a world radius R (cells) and a cap (pixels); at zoom z (pixels
 * per cell) it is min(R * z, cap) pixels across. With their centres `d` cells
 * apart, the spare room d*z - rA(z) - rB(z) - GAP only ever turns from negative
 * to positive once as z grows, so there is a single threshold.
 */
export function clearFrom(d, Ra, capA, Rb, capB) {
	if (d <= 0) return Infinity;
	const spare = (z) => d * z - Math.min(Ra * z, capA) - Math.min(Rb * z, capB) - GAP;
	const za = capA / Ra;
	const zb = capB / Rb;
	const z1 = Math.min(za, zb);
	const z2 = Math.max(za, zb);
	const s1 = spare(z1);
	if (s1 >= 0) return GAP / (d - Ra - Rb);
	const s2 = spare(z2);
	if (s2 >= 0) return z2 > z1 ? z1 + ((z2 - z1) * -s1) / (s2 - s1) : z2;
	return (capA + capB + GAP) / d;
}
