// Shared by fetch-common-names.mjs (which gathers the everyday names) and
// build-atlas.mjs (which files them for the search): where on the map a species
// lies that the tree has no node for.

/**
 * The longest stretch of consecutive numbers in an ascending list.
 * @param {number[]} list
 * @returns {[first: number, count: number]}
 */
export function longestRun(list) {
	let best = [list[0], 1];
	let from = 0;
	for (let k = 1; k <= list.length; k++) {
		if (k < list.length && list[k] === list[k - 1] + 1) continue;
		if (k - from > best[1]) best = [list[from], k - from];
		from = k;
	}
	return best;
}

/**
 * Species the tree splits into subspecies or strains without a node of their
 * own (Escherichia coli, the barn owl): each is taken to be wherever the most
 * of the leaves that begin with its two-word name lie side by side.
 *
 * @param {number} leaves how many leaves the tree has
 * @param {(rank: number) => string | null} leafName the name of the leaf at a place in map order
 * @param {{ has(name: string): boolean }} wanted the two-word names asked about
 * @returns {Map<string, [first: number, count: number]>}
 */
export function splitSpecies(leaves, leafName, wanted) {
	const ranks = new Map();
	for (let rank = 0; rank < leaves; rank++) {
		const name = leafName(rank);
		if (!name) continue;
		const cut = name.indexOf(' ', name.indexOf(' ') + 1);
		if (cut < 0) continue;
		const two = name.slice(0, cut);
		if (!wanted.has(two)) continue;
		const list = ranks.get(two);
		if (list) list.push(rank);
		else ranks.set(two, [rank]);
	}
	const out = new Map();
	for (const [two, list] of ranks) out.set(two, longestRun(list));
	return out;
}
