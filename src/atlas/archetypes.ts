export const studyGroups = [
	{
		id: 'insects', key: 'Insecta', name: 'Insects', subject: 'Yellow-winged darter',
		form: 'A wingless insect seen from above, with antennae, three body regions and six legs.',
	},
	{
		id: 'animals', key: 'Metazoa', name: 'Animals', subject: 'African lion',
		form: 'A jellyfish, fish and segmented worm show three different animal body plans.',
	},
	{
		id: 'fungi', key: 'Fungi', name: 'Fungi', subject: 'Fly agaric',
		form: 'A fruiting body, branching mycelium and budding yeast cells.',
	},
	{
		id: 'flowering-plants', key: 'Magnoliopsida', name: 'Flowering plants', subject: 'Indian lotus',
		form: 'An open flower on a leafy stem, with its reproductive structures and roots visible.',
	},
] as const;

export const studyStyles = [
	{ id: 'cyanotype', name: 'Cyanotype blueprint', note: 'Pale contours and construction lines trace the form on Prussian blue.' },
	{ id: 'copperplate', name: 'Copperplate engraving', note: 'Hatching and stipple bring out surface and volume in a single ink.' },
	{ id: 'cut-paper', name: 'Cut-paper diagram', note: 'Broad shapes and blocks of color keep each part distinct at a glance.' },
] as const;

export function plateUrl(style: string, group: string) {
	return `/tol/archetypes/${style}-${group}.webp`;
}
