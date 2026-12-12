import { cladeAt, DATA, fetchBytes, type Clades, type Meta } from './data';

/** An external identifier, independent of which era or map ordering is open.
 * Account records can alias these to internal IDs when the taxonomy changes. */
export type TaxonId = `ott:${number}`;

interface Subject {
	a: number;
	b: number;
	species: boolean;
	label: string;
	sci: string | null;
}

export function taxonLookup(meta: Meta, loadClades: () => Promise<Clades | null>, leafName: (rank: number) => Promise<string | null>) {
	const chunks = new Map<number, Promise<DataView>>();
	async function read(index: number): Promise<TaxonId | null> {
		const size = meta.speciesChunk;
		const chunk = Math.floor(index / size);
		let data = chunks.get(chunk);
		if (!data) {
			data = fetchBytes(`${DATA}ids/${meta.taxonIds}/${chunk}.bin.gz`).then((bytes) => {
				const count = Math.min(size, meta.species + meta.clades - chunk * size);
				if (bytes.byteLength !== count * 4) throw new Error('Invalid taxon index');
				return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
			});
			chunks.set(chunk, data);
			if (chunks.size > 12) chunks.delete(chunks.keys().next().value!);
			data.catch(() => { if (chunks.get(chunk) === data) chunks.delete(chunk); });
		}
		const id = (await data).getUint32((index % size) * 4, true);
		return id ? `ott:${id}` : null;
	}

	return async (subject: Subject): Promise<TaxonId | null> => {
		const { a, b, species, sci, label } = subject;
		const name = sci || label;
		if (!meta.taxonIds || !name || name === '…' || a < 0 || b > meta.species || a >= b) return null;
		// A single cell, its species and its genus can share the same range.
		// Validate the scientific name within the range; never search globally
		// by label, or assume that a group with one living member is that leaf.
		if (species && b === a + 1 && name === await leafName(a)) return read(a);
		const clades = await loadClades();
		if (!clades) throw new Error('Clade data unavailable');
		let match = -1;
		for (let i = cladeAt(clades, a); i >= 0; i = clades.parent[i]) {
			if (clades.start[i] !== a || clades.tips[i] > b - a) break;
			if (clades.tips[i] !== b - a || clades.names[i] !== name) continue;
			if (match !== -1) return null;
			match = i;
		}
		return match === -1 ? null : read(meta.species + match);
	};
}
