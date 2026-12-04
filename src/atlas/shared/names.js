// Everyday names in the search: how a name is cut into words, and which file
// of data/common/ holds the names with a given word. Shared by the build
// (scripts/build-atlas.mjs files each name under its words) and the page (the
// search asks for the file of the word being typed). See "Everyday names" in
// scripts/README.md.

/**
 * A name as it is compared: lower case, without accents or apostrophes
 * ("Rüppell's Vulture" is found by "ruppells vulture").
 * @param {string} s
 */
export function foldName(s) {
	return s
		.normalize('NFD')
		.replace(/\p{M}/gu, '')
		.toLowerCase()
		.replace(/['‘’ʻ`]/g, '');
}

/**
 * The words of a name, folded: anything that is not a letter or a digit parts
 * two words ("Ruby-throated Hummingbird" is ruby, throated, hummingbird).
 * @param {string} s
 * @returns {string[]}
 */
export function nameWords(s) {
	return foldName(s)
		.split(/[^a-z0-9]+/)
		.filter(Boolean);
}

/**
 * The file that holds every name with a word beginning like `word`: its first
 * two letters. A single letter has none.
 * @param {string} word a folded word
 * @returns {string | null}
 */
export function shardOf(word) {
	return word.length >= 2 ? word.slice(0, 2) : null;
}

/** Words too common to file a name under, unless the name begins with one. */
export const FILLER_WORDS = new Set(['and', 'the', 'of', 'for', 'with', 'or', 'in', 'de', 'la', 'del', 'des', 'von', 'van', 'allies']);

/**
 * A name is filed under its first word always, and under each later word only
 * for the best known names that have it: this many of them.
 */
export const NAMES_PER_WORD = 120;
