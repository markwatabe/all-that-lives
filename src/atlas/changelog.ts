// In-app changelog shown from the top-right Changelog button in src/pages/index.astro.
// Keep days sorted newest first (YYYY-MM-DD).
// Same day, related feature: edit today's existing entry rather than adding another.
// Earlier days are left as they are.

export interface ChangelogEntry {
	title: string;
	details: string;
}

export interface ChangelogDay {
	date: string;
	label: string;
	entries: ChangelogEntry[];
}

export const CHANGELOG: readonly ChangelogDay[] = [
	{
		date: '2026-12-12',
		label: 'December 12, 2026',
		entries: [
			{
				title: 'Explore before the whole map loads',
				details: 'You can pan, zoom and select while photos and borders fill in. The map now works on more graphics chips, and relationship photos load in smaller batches for the area you are looking at.',
			},
			{
				title: 'Faster search, with photo descriptions on demand',
				details: 'Names and indexed traits appear without waiting for visual search or other eras. Choose “Search photos by description” to download the model for a custom description. Pressing Enter while typing now waits for the new search.',
			},
			{
				title: 'More reliable species cards',
				details: 'If a name cannot load, the card offers a retry instead of showing the previous selection. Reopening a group also restores its relationship legend.',
			},
		],
	},
	{
		date: '2026-12-04',
		label: 'December 4, 2026',
		entries: [
			{
				title: 'Gentler zoom when opening a species',
				details:
					'Opening a species (from search, Cool species, or a double-click) no longer dives all the way in. The map centres on it and zooms in only far enough to keep the photos of the groups it belongs to, and its links to other species, in view.',
			},
			{
				title: 'A selected species shows its photo and its family line on the map',
				details:
					'A selected species now shows its own photo on its cell, large and with a gently pulsing gold rim so it stands out, and the photos of every group it belongs to stay on the map at any zoom. More photos of the species it is linked to are shown, smaller, so more of them fit.',
			},
			{
				title: 'Cool species to discover',
				details:
					'A "Cool species" list under the search box (five rows tall, scrolling) has 20 fun facts about remarkable species, from the jabuticaba, whose fruit grows straight out of its trunk, to the immortal jellyfish and a microbe that grows at 122 °C. Pick one to fly to it on the map; its card shows the fact too, and for nearly all of them a YouTube video about the species, linked under Wikipedia. The list can be folded away, and on smaller screens it appears when the search is open.',
			},
			{
				title: 'Improved search across everyday and scientific names',
				details:
					'Search now covers around 278,000 English common names and aliases across 164,000 species and groups. Queries match across plurals, spacing differences, and small misspellings, and better-known taxa rank higher while visual-trait matching still works. Species whose genus is split across several branches of the tree (roughly a fifth of all species) can now be found by scientific name, and results and info cards show everyday names alongside scientific ones.',
			},
			{
				title: 'Changelog',
				details: 'A new Changelog button at the top right lists what has changed on the map, grouped by day.',
			},
		],
	},
	{
		date: '2026-12-03',
		label: 'December 3, 2026',
		entries: [
			{
				title: 'Deep-time timeline and past maps',
				details:
					'Explore the map across four eras along the bottom bar (Now, 50 ka Ice Age, 66 Ma End of the dinosaurs, and 508 Ma Cambrian seas), bringing back extinct fossil lineages and showing clade divergence ages on cards.',
			},
			{
				title: 'Ecological map layers',
				details:
					'Toggle Relationships (what a selected group eats, hosts, or partners with) and the global Symbiosis web overlay from the top Layers bar.',
			},
			{
				title: 'Stacked Animals band and stepped map labels',
				details:
					'Added the spanning Animals bar above Complex-celled life and stepped H1–H4 typography across regions, kingdoms, clades, and sub-clades.',
			},
			{
				title: 'Live site launch',
				details:
					'Deployed All That Lives, an interactive WebGL map of 2.38 million species from the Open Tree of Life with hybrid name and CLIP visual-trait search.',
			},
		],
	},
];
