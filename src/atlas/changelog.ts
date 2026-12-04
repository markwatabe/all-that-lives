// In-app changelog shown from the top-right Changelog button in src/pages/index.astro.
// Keep days sorted newest first (YYYY-MM-DD).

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
		date: '2026-12-04',
		label: 'December 4, 2026',
		entries: [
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
