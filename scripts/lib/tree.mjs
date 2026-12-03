// Loads the Open Tree synthetic tree and derives everything the atlas needs:
// subtree sizes, a ladderized leaf order, and per-node leaf intervals.

import { parseNewick, decodeLabel, isMrca } from './newick.mjs';

export const TREE_PATH = new URL(
	'../../opentree16.1_tree/labelled_supertree/labelled_supertree_ottnames.tre',
	import.meta.url,
).pathname;

export function loadTree(path = TREE_PATH) {
	const raw = parseNewick(path);
	const { n, parent, childCount } = raw;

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

	// Ladderize: biggest subclade first, so each clade's bulk stays together and
	// its odds and ends trail off at the far edge of its territory.
	for (let i = 0; i < n; i++) {
		const a = childStart[i];
		const b = childStart[i + 1];
		if (b - a < 2) continue;
		const slice = Array.from(children.subarray(a, b));
		slice.sort((x, y) => tips[y] - tips[x] || x - y);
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
	for (let i = 0; i < n; i++) if (childCount[i] > 0 && isMrca(raw, i)) mrca[i] = 1;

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
		label: (i) => decodeLabel(raw, i),
	};
}
