import { cladeAt, DATA, fetchText, type Clades } from './data';

/** Keep decoded chunks bounded, but let overlapping hovers, cards, partners and
 * searches share an in-flight request. Consumers hold the result directly, so
 * a large batch can't evict its own inputs before it finishes. */
export function speciesNames(
	chunkSize: number,
	getClades: () => { clades: Clades | null; unnamed: Uint8Array | null },
	ensureClades: () => Promise<void>,
	onLoad: () => void,
) {
	const chunks = new Map<number, string[]>();
	const loading = new Map<number, Promise<string[] | null>>();
	const failed = new Map<number, number>();
	const chunkOf = (rank: number) => Math.floor(rank / chunkSize);

	function load(chunk: number) {
		const lines = chunks.get(chunk);
		if (lines) {
			chunks.delete(chunk);
			chunks.set(chunk, lines);
			return lines;
		}
		if ((failed.get(chunk) ?? 0) > performance.now()) return null;
		const pending = loading.get(chunk);
		if (pending) return pending;
		const request = fetchText(`${DATA}species/${chunk}.txt.gz`)
			.then((text) => {
				const lines = text.split('\n');
				chunks.set(chunk, lines);
				if (chunks.size > 24) chunks.delete(chunks.keys().next().value!);
				failed.delete(chunk);
				onLoad();
				return lines;
			})
			.catch(() => {
				failed.set(chunk, performance.now() + 15000);
				return null;
			})
			.finally(() => loading.delete(chunk));
		loading.set(chunk, request);
		return request;
	}

	function decode(rank: number, lines: string[]) {
		const line = lines[rank % chunkSize];
		if (!line) return null;
		if (!line.startsWith('~')) return line;
		const { clades, unnamed } = getClades();
		if (!clades || !unnamed) return null;
		let i = cladeAt(clades, rank);
		while (i >= 0 && unnamed[i]) i = clades.parent[i];
		return i >= 0 ? `${clades.names[i]} ${line.slice(1)}` : line.slice(1);
	}

	function speciesName(rank: number) {
		const lines = load(chunkOf(rank));
		return Array.isArray(lines) ? decode(rank, lines) : null;
	}

	async function speciesNameLoaded(rank: number) {
		const lines = await load(chunkOf(rank));
		if (!lines) return null;
		if (lines[rank % chunkSize]?.startsWith('~') && !getClades().clades) await ensureClades();
		return decode(rank, lines);
	}

	async function loadSpeciesRange(start: number, tips: number) {
		const end = start + tips;
		const first = chunkOf(start);
		const lists = await Promise.all(Array.from({ length: chunkOf(end - 1) - first + 1 }, (_, i) => load(first + i)));
		const out: { rank: number; name: string }[] = [];
		for (let rank = start; rank < end; rank++) {
			const lines = lists[chunkOf(rank) - first];
			const name = lines && decode(rank, lines);
			if (name) out.push({ rank, name });
		}
		return out;
	}

	return { speciesName, speciesNameLoaded, loadSpeciesRange, retryName: (rank: number) => failed.delete(chunkOf(rank)) };
}
