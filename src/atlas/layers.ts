// The map's layers: things drawn over the map that can each be turned on or
// off from the bar at the top of the page. The bar is built from this list
// (src/pages/index.astro), so a new layer starts with an entry here.

export type LayerId = 'relationships' | 'symbiosis';

export interface LayerInfo {
	id: LayerId;
	/** its name on the bar */
	label: string;
	/** what it shows, for the button's tooltip */
	title: string;
	/** on unless the visitor has turned it off */
	on: boolean;
	/** the colours of what it draws, for its legend under the bar */
	legend: { color: string; label: string }[];
	/** the dot beside its name: a CSS background */
	dot: string;
}

export const LAYERS: readonly LayerInfo[] = [
	{
		id: 'relationships',
		label: 'Relationships',
		title: 'For what is selected: what it eats, what lives on it and its symbiotic partners, drawn as links to their photos',
		on: true,
		legend: [
			{ color: '#61e04d', label: 'Food' },
			{ color: '#fa4a42', label: 'Parasites & pathogens' },
			{ color: '#6ee7a8', label: 'Symbiotic partners' },
		],
		dot: 'linear-gradient(135deg, #61e04d 50%, #fa4a42 50%)',
	},
	{
		id: 'symbiosis',
		label: 'Symbiosis web',
		title: 'Every known symbiotic link between species, across the whole map',
		on: false,
		legend: [
			{ color: '#6ee7a8', label: 'Mutualism' },
			{ color: '#f3c969', label: 'Mycorrhiza' },
			{ color: '#5ce1e6', label: 'Endosymbiosis & lichen' },
			{ color: '#a5b4fc', label: 'Commensal & epiphyte' },
		],
		dot: 'radial-gradient(circle at 35% 35%, #a7f3d0, #4ade80 60%, #0ea5e9)',
	},
];

const isLayer = (v: string): v is LayerId => LAYERS.some((l) => l.id === v);
const defaults = () => new Set(LAYERS.filter((l) => l.on).map((l) => l.id));

/**
 * Which layers are on: as the address says (`?layers=relationships,symbiosis`,
 * or `?layers=` for none; the older `?layer=symbiosis` adds that one to the
 * defaults), else as the visitor last left them, else the defaults.
 */
export function readLayers(search: string, stored: string | null): Set<LayerId> {
	const params = new URLSearchParams(search);
	const listed = params.get('layers');
	if (listed !== null) return new Set(listed.split(',').filter(isLayer));
	const legacy = params.get('layer');
	if (legacy !== null && isLayer(legacy)) return defaults().add(legacy);
	if (stored !== null) {
		try {
			const list = JSON.parse(stored);
			if (Array.isArray(list)) return new Set(list.filter((v): v is LayerId => typeof v === 'string' && isLayer(v)));
		} catch {
			// (not ours, or from an older page: fall back to the defaults)
		}
	}
	return defaults();
}

/** The `layers` value for the address, or null when the layers on are just the defaults. */
export function layersParam(on: ReadonlySet<LayerId>): string | null {
	const d = defaults();
	if (d.size === on.size && [...d].every((id) => on.has(id))) return null;
	return LAYERS.filter((l) => on.has(l.id))
		.map((l) => l.id)
		.join(',');
}
