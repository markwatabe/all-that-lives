// Loads the Open Tree synthetic tree and derives everything the atlas needs:
// subtree sizes, a ladderized leaf order, and per-node leaf intervals.

import { parseNewick, decodeLabel, isMrca } from './newick.mjs';

export const TREE_PATH = new URL(
	'../../opentree16.1_tree/labelled_supertree/labelled_supertree_ottnames.tre',
	import.meta.url,
).pathname;

export function loadTree(path = TREE_PATH) {
	return buildTree(newickSource(parseNewick(path)));
}

/**
 * The parsed Newick file as a tree source: node count, parents (each parent's
 * id smaller than its children's), child counts, and each node's label.
 */
export function newickSource(raw) {
	return {
		n: raw.n,
		parent: raw.parent,
		childCount: raw.childCount,
		label: (i) => decodeLabel(raw, i),
		isMrca: (i) => isMrca(raw, i),
	};
}

/**
 * Everything the atlas needs from a tree source (see newickSource; lib/time.mjs
 * makes others, with fossils added and with only the species alive at a given
 * moment).
 */
export function buildTree(src) {
	const { n, parent, childCount } = src;

	// Subtree leaf counts. Preorder ids mean children always come after parents.
	const tips = new Uint32Array(n);
	for (let i = 0; i < n; i++) if (childCount[i] === 0) tips[i] = 1;
	for (let i = n - 1; i > 0; i--) tips[parent[i]] += tips[i];

	// Children in CSR form.
	const childStart = new Uint32Array(n + 1);
	for (let i = 0; i < n; i++) childStart[i + 1] = childStart[i] + childCount[i];
	const fill = childStart.slice(0, n);
	const children = new Int32Array(n - 1);
	for (let i = 1; i < n; i++) children[fill[parent[i]]++] = i;

	// Within Metazoa, order branches from simplest lineages toward Humans so
	// complexity runs west-to-east and Mammals/Primates/Humans sit at the end.
	let metazoa = -1;
	let humans = -1;
	for (let i = 0; i < n; i++) {
		if (childCount[i] === 0 || src.isMrca(i)) continue;
		const l = src.label(i);
		if (l.ott === 691846) metazoa = i;
		else if (l.ott === 770315) humans = i;
	}
	let inMetazoa = null;
	let toHumans = null;
	if (metazoa >= 0 && humans >= 0) {
		inMetazoa = new Uint8Array(n);
		inMetazoa[metazoa] = 1;
		for (let i = metazoa + 1; i < n; i++) if (inMetazoa[parent[i]]) inMetazoa[i] = 1;
		toHumans = new Uint8Array(n);
		for (let u = humans; u >= 0; u = parent[u]) {
			toHumans[u] = 1;
			if (u === metazoa) break;
		}
	}

	// Ladderize: biggest subclade first outside Metazoa, so each clade's bulk
	// stays together and its odds and ends trail off at the far edge of its territory.
	for (let i = 0; i < n; i++) {
		const a = childStart[i];
		const b = childStart[i + 1];
		if (b - a < 2) continue;
		const slice = Array.from(children.subarray(a, b));
		if (inMetazoa?.[i]) {
			slice.sort((x, y) => (toHumans[x] - toHumans[y]) || (tips[x] - tips[y]) || (x - y));
		} else {
			slice.sort((x, y) => tips[y] - tips[x] || x - y);
		}
		children.set(slice, a);
	}

	// Depth-first walk in ladderized order: assign each leaf a rank and each
	// node the half-open rank interval [start, start + tips) it covers.
	const start = new Uint32Array(n);
	const leafAt = new Int32Array(tips[0]);
	const order = new Int32Array(n); // nodes in ladderized preorder
	const depth = new Uint16Array(n);
	const stack = new Int32Array(n);
	let sp = 0;
	let rank = 0;
	let k = 0;
	stack[sp++] = 0;
	while (sp > 0) {
		const id = stack[--sp];
		order[k++] = id;
		start[id] = rank;
		if (childCount[id] === 0) {
			leafAt[rank++] = id;
			continue;
		}
		for (let c = childStart[id + 1] - 1; c >= childStart[id]; c--) {
			const ch = children[c];
			depth[ch] = depth[id] + 1;
			stack[sp++] = ch;
		}
	}

	const mrca = new Uint8Array(n);
	for (let i = 0; i < n; i++) if (childCount[i] > 0 && src.isMrca(i)) mrca[i] = 1;

	// Nearest named ancestor (the taxonomy-style parent once unnamed nodes dissolve).
	const namedParent = new Int32Array(n).fill(-1);
	for (let i = 1; i < n; i++) {
		const p = parent[i];
		namedParent[i] = mrca[p] ? namedParent[p] : p;
	}

	return {
		n,
		nLeaves: tips[0],
		parent,
		childCount,
		childStart,
		children,
		tips,
		start,
		leafAt,
		order,
		depth,
		mrca,
		namedParent,
		isLeaf: (i) => childCount[i] === 0,
		isNamed: (i) => childCount[i] > 0 && !mrca[i],
		label: src.label,
	};
}
