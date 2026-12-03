// Reads curated.txt and pins each entry to a node of the tree.

import { readFileSync } from 'node:fs';

const CURATED_PATH = new URL('../curated.txt', import.meta.url).pathname;

/** @returns {{ spec: string, label: string, terms: string, outside: boolean, continents: boolean, span: boolean }[]} */
export function parseCurated(path = CURATED_PATH) {
	const out = [];
	for (const line of readFileSync(path, 'utf8').split('\n')) {
		const t = line.trim();
		if (!t || t.startsWith('#')) continue;
		const [spec, label, terms, flag] = t.split('|').map((s) => s.trim());
		if (!spec || !label) throw new Error(`Bad curated line: ${line}`);
		if (flag && flag !== 'outside' && flag !== 'continents' && flag !== 'span') throw new Error(`Unknown flag "${flag}" in curated line: ${line}`);
		out.push({ spec, label, terms: terms || label, outside: flag === 'outside', continents: flag === 'continents', span: flag === 'span' });
	}
	return out;
}

/** Index of the tree by name, OTT id and raw unnamed-node label. */
export function indexTree(tree) {
	const byName = new Map();
	const byOtt = new Map();
	const byRaw = new Map();
	for (let id = 0; id < tree.n; id++) {
		if (tree.mrca[id]) {
			byRaw.set(tree.label(id).raw, id);
			continue;
		}
		const l = tree.label(id);
		if (l.ott) byOtt.set(l.ott, id);
		if (l.name) {
			const prev = byName.get(l.name);
			if (prev === undefined || tree.tips[id] > tree.tips[prev]) byName.set(l.name, id);
		}
	}
	const find = (spec) => {
		if (spec.startsWith('mrcaott')) return byRaw.get(spec);
		if (/^ott\d+$/.test(spec)) return byOtt.get(Number(spec.slice(3)));
		return byName.get(spec);
	};
	return { byName, byOtt, byRaw, find };
}

/**
 * @returns {{ spec: string, label: string, terms: string, outside: boolean, continents: boolean, span: boolean, id: number, tips: number, ott: number, name: string|null }[]}
 * With `optional`, entries the tree lacks are left out instead of being an error.
 */
export function resolveCurated(tree, index = indexTree(tree), entries = parseCurated(), { optional = false } = {}) {
	const out = [];
	const missing = [];
	const seen = new Map();
	for (const e of entries) {
		const id = index.find(e.spec);
		if (id === undefined) {
			missing.push(e.spec);
			continue;
		}
		if (seen.has(id)) throw new Error(`Curated entries "${seen.get(id)}" and "${e.spec}" are the same node`);
		seen.set(id, e.spec);
		const l = tree.label(id);
		out.push({ ...e, id, tips: tree.tips[id], ott: l.ott, name: l.name });
	}
	// (a map of the past lacks many groups: those are simply left out)
	if (missing.length && !optional) throw new Error(`Curated entries not found in the tree: ${missing.join(', ')}`);
	return out;
}
