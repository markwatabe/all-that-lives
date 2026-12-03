// Streaming-ish Newick parser for the Open Tree of Life synthetic tree.
//
// The file is a single ~86 MB line, so we parse straight off the byte buffer and
// keep every per-node field in a typed array (≈2.7M nodes; objects would be slow
// and memory hungry). Nodes are numbered in preorder: a parent always has a
// smaller id than any of its descendants, which makes bottom-up passes a simple
// reverse loop.

import { readFileSync } from 'node:fs';

const OPEN = 0x28; // (
const CLOSE = 0x29; // )
const COMMA = 0x2c; // ,
const SEMI = 0x3b; // ;
const COLON = 0x3a; // :
const QUOTE = 0x27; // '

/**
 * @param {string} path
 * @returns {{
 *   n: number, buf: Buffer,
 *   parent: Int32Array, labelStart: Uint32Array, labelEnd: Uint32Array,
 *   childCount: Uint32Array,
 * }}
 */
export function parseNewick(path) {
	const buf = readFileSync(path);
	const len = buf.length;

	// Upper bound on node count: every node is introduced by '(' or follows '(' / ','.
	let cap = 1;
	for (let i = 0; i < len; i++) {
		const c = buf[i];
		if (c === OPEN || c === COMMA) cap++;
	}
	const parent = new Int32Array(cap).fill(-1);
	const labelStart = new Uint32Array(cap);
	const labelEnd = new Uint32Array(cap);
	const childCount = new Uint32Array(cap);

	let n = 0;
	const stack = new Int32Array(4096);
	let sp = 0;
	let i = 0;
	let lastClosed = -1;

	const newNode = () => {
		const id = n++;
		if (sp > 0) {
			const p = stack[sp - 1];
			parent[id] = p;
			childCount[p]++;
		}
		return id;
	};

	// Reads a label starting at i; returns [start, end) of the label bytes with
	// surrounding quotes excluded, and leaves i just past the label.
	const readLabel = (id) => {
		if (buf[i] === QUOTE) {
			const start = ++i;
			while (i < len) {
				if (buf[i] === QUOTE) {
					if (buf[i + 1] === QUOTE) {
						i += 2; // escaped quote
						continue;
					}
					break;
				}
				i++;
			}
			labelStart[id] = start;
			labelEnd[id] = i;
			i++; // closing quote
		} else {
			const start = i;
			while (i < len) {
				const c = buf[i];
				if (c === COMMA || c === CLOSE || c === OPEN || c === SEMI || c === COLON) break;
				i++;
			}
			labelStart[id] = start;
			labelEnd[id] = i;
		}
		// Skip a branch length if present.
		if (buf[i] === COLON) {
			i++;
			while (i < len) {
				const c = buf[i];
				if (c === COMMA || c === CLOSE || c === SEMI) break;
				i++;
			}
		}
	};

	while (i < len) {
		const c = buf[i];
		if (c === OPEN) {
			const id = newNode();
			stack[sp++] = id;
			i++;
		} else if (c === CLOSE) {
			lastClosed = stack[--sp];
			i++;
			readLabel(lastClosed);
		} else if (c === COMMA) {
			i++;
		} else if (c === SEMI) {
			break;
		} else if (c === 0x0a || c === 0x0d || c === 0x20) {
			i++;
		} else {
			const id = newNode();
			readLabel(id);
		}
	}

	return {
		n,
		buf,
		parent: parent.subarray(0, n),
		labelStart: labelStart.subarray(0, n),
		labelEnd: labelEnd.subarray(0, n),
		childCount: childCount.subarray(0, n),
	};
}

const LABEL_RE = /^(.*)[_ ]ott(\d+)$/;

/** Splits an Open Tree label into a display name and OTT id. */
export function decodeLabel(tree, id) {
	const raw = tree.buf.toString('utf8', tree.labelStart[id], tree.labelEnd[id]).replaceAll("''", "'");
	if (raw.startsWith('mrcaott')) return { name: null, ott: 0, raw };
	const m = LABEL_RE.exec(raw);
	if (!m) return { name: raw.replaceAll('_', ' '), ott: 0, raw };
	return { name: m[1].replaceAll('_', ' '), ott: Number(m[2]), raw };
}

/** True when the node is an unnamed "most recent common ancestor" node. */
export function isMrca(tree, id) {
	const s = tree.labelStart[id];
	const b = tree.buf;
	// "mrcaott"
	return (
		b[s] === 0x6d && b[s + 1] === 0x72 && b[s + 2] === 0x63 && b[s + 3] === 0x61 &&
		b[s + 4] === 0x6f && b[s + 5] === 0x74 && b[s + 6] === 0x74
	);
}
