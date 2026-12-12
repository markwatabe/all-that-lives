import { DATA, fetchText } from '../data';
import { AtlasSearch, type SearchDeps, type SearchResult } from '../search';
import { ERAS } from '../shared/eras.js';

interface SearchActions {
	imageBase: string;
	goToEra: (era: string, open: string) => void;
	beforeOpen: () => void;
	photo: (chip: HTMLElement, r: SearchResult) => boolean;
	hover: (r: SearchResult | null) => void;
	select: (r: SearchResult) => void;
}

/** The search panel owns the input, keyboard selection and query lifetimes.
 * It doesn't need the WebGL context, camera, or map target representation. */
export function createSearchPanel(root: HTMLElement, deps: SearchDeps, actions: SearchActions) {
	const fmt = new Intl.NumberFormat('en-US');
	const searchRoot = root.querySelector<HTMLElement>('.search')!;
	const searchInput = root.querySelector<HTMLInputElement>('.search-input')!;
	const searchDrop = root.querySelector<HTMLElement>('.search-drop')!;
	const searchWords = root.querySelector<HTMLElement>('.search-words')!;
	const searchStatus = root.querySelector<HTMLElement>('.search-status')!;
	const searchList = root.querySelector<HTMLElement>('.search-list')!;
	const searchClear = root.querySelector<HTMLButtonElement>('.search-clear')!;

	let searchSeq = 0;
	let searchTimer = 0;
	let searchItems: SearchResult[] = [];
	let searchActive = -1;
	let enterPending = false;
	let searchStarted = 0;

	const searchEngine = new AtlasSearch(
		deps,
		(q) => {
			if (!searchDrop.hidden && searchInput.value === q) void runSearch();
		},
	);

	// Groups and species pictured only at other times (elsewhere.json.gz):
	// [label, scientific name, era, first species, count, photo].
	type Elsewhere = [string | null, string | null, string, number, number, string | null];
	let elsewhereLoad: Promise<Elsewhere[]> | null = null;
	async function elsewhereMatches(q: string): Promise<Elsewhere[]> {
		const needle = q.trim().toLowerCase();
		if (needle.length < 3) return [];
		elsewhereLoad ??= fetchText(`${DATA}elsewhere.json.gz`)
			.then((t) => JSON.parse(t) as Elsewhere[])
			.catch(() => {
				elsewhereLoad = null;
				return [];
			});
		const all = await elsewhereLoad;
		const scored: [number, Elsewhere][] = [];
		for (const e of all) {
			let best = 0;
			for (const name of [e[0], e[1]]) {
				if (!name) continue;
				const n = name.toLowerCase();
				const sc = n === needle ? 3 : n.startsWith(needle) ? 2 : n.includes(` ${needle}`) ? 1 : 0;
				if (sc > best) best = sc;
			}
			if (best) scored.push([best * 1e7 + Math.min(e[4], 9e6), e]);
		}
		scored.sort((x, y) => y[0] - x[0]);
		return scored.slice(0, 6).map((x) => x[1]);
	}
	function elsewhereItem(e: Elsewhere): HTMLLIElement {
		const era = ERAS.find((x) => x.id === e[2])!;
		const li = document.createElement('li');
		li.className = 'search-item elsewhere';
		li.setAttribute('role', 'option');
		li.setAttribute('aria-selected', 'false');
		const chip = document.createElement('i');
		chip.className = 'chip photo';
		const photo = e[5] ? (e[5].startsWith('t:') ? `${actions.imageBase}t/${e[5].slice(2)}.webp` : e[5]) : null;
		if (photo) {
			chip.style.backgroundImage = `url("${photo}")`;
			chip.style.backgroundSize = 'cover';
			chip.style.backgroundPosition = 'center';
		}
		const metaBox = document.createElement('div');
		metaBox.className = 'search-meta';
		const head = document.createElement('div');
		head.className = 'search-head';
		const titleEl = document.createElement('span');
		titleEl.className = 'search-title';
		if (!e[0]) titleEl.classList.add('sci');
		titleEl.textContent = e[0] ?? e[1] ?? '';
		const countEl = document.createElement('span');
		countEl.className = 'search-count';
		countEl.textContent = e[4] > 1 ? fmt.format(e[4]) : 'species';
		head.append(titleEl, countEl);
		const sub = document.createElement('div');
		sub.className = 'search-sub';
		if (e[0] && e[1] && e[1] !== e[0]) {
			const em = document.createElement('em');
			em.textContent = e[1];
			sub.append(em, ' \u00b7 ');
		}
		sub.append(`${era.name}, ${era.when.toLowerCase()}`);
		metaBox.append(head, sub);
		li.append(chip, metaBox);
		li.addEventListener('click', () => actions.goToEra(e[2], `${e[3]}:${e[4]}`));
		return li;
	}

	function openSearchResult(r: SearchResult) {
		closeSearch(true);
		actions.select(r);
	}

	function setSearchActive(idx: number) {
		const rows = searchList.querySelectorAll<HTMLElement>('.search-item:not(.elsewhere)');
		if (!rows.length) {
			searchActive = -1;
			return;
		}
		searchActive = Math.max(0, Math.min(idx, rows.length - 1));
		rows.forEach((el, i) => {
			el.classList.toggle('on', i === searchActive);
			el.setAttribute('aria-selected', i === searchActive ? 'true' : 'false');
		});
		rows[searchActive]?.scrollIntoView({ block: 'nearest' });
		const r = searchItems[searchActive];
		if (r) actions.hover(r);
	}

	function searchMessage(text: string, action?: string, onClick?: () => void) {
		searchStatus.hidden = !text && !action;
		searchStatus.textContent = text;
		if (action && onClick) {
			const button = document.createElement('button');
			button.type = 'button';
			button.className = 'word-chip';
			button.textContent = action;
			button.onclick = onClick;
			searchStatus.append(' ', button);
		}
	}

	function resetSearch() {
		clearTimeout(searchTimer);
		searchSeq++;
		enterPending = false;
		searchStarted = 0;
		searchItems = [];
		searchActive = -1;
		searchList.replaceChildren();
		searchWords.replaceChildren();
		searchMessage('');
	}

	function applySearchWord(word: string) {
		searchInput.value = word;
		resetSearch();
		searchInput.focus();
		void runSearch();
	}

	async function runSearch() {
		if (searchDrop.hidden) return;
		clearTimeout(searchTimer);
		const seq = ++searchSeq;
		const q = searchInput.value;
		searchRoot.classList.toggle('has-q', !!q.trim());
		searchClear.hidden = !q.length;
		if (!searchItems.length) searchMessage('Searching…');
		let out;
		try {
			out = await searchEngine.search(q);
		} catch {
			if (seq !== searchSeq) return;
			enterPending = false;
			searchMessage('Search unavailable.', 'Try again', runSearch);
			return;
		}
		if (seq !== searchSeq) return;
		if (enterPending && !out.note) {
			enterPending = false;
			if (out.results.length) return openSearchResult(out.results[0]);
		}

		searchWords.replaceChildren();
		for (const chip of out.suggestedWords) {
			const b = document.createElement('button');
			b.type = 'button';
			b.className = 'word-chip';
			if (chip.hit) b.classList.add('hit');
			b.textContent = chip.word;
			b.addEventListener('click', (e) => {
				e.stopPropagation();
				applySearchWord(chip.word);
			});
			searchWords.append(b);
		}

		searchMessage(out.note ?? '');
		const mode = out.visual;
		if (mode && !out.note) {
			const load = async () => {
				searchMessage(mode === 'model' ? 'Loading visual search…' : 'Searching photos…');
				const ok = await searchEngine.loadVisual(q, mode, (percent) => {
					if (seq === searchSeq) searchMessage(`Loading visual search… ${percent}%`);
				});
				if (seq !== searchSeq) return;
				if (ok) void runSearch();
				else searchMessage('Visual search unavailable.', 'Try again', load);
			};
			if (mode === 'model') searchMessage('Large first download.', 'Search photos by description', load);
			else void load();
		}

		const active = searchItems[searchActive];
		searchItems = out.results;
		searchActive = -1;
		searchList.replaceChildren();
		for (let i = 0; i < out.results.length; i++) {
			const r = out.results[i];
			const li = document.createElement('li');
			li.className = 'search-item';
			li.setAttribute('role', 'option');
			li.setAttribute('aria-selected', 'false');

			const chip = document.createElement('i');
			chip.className = 'chip';
			const hasPhoto = actions.photo(chip, r);
			if (!hasPhoto) {
				chip.innerHTML =
					'<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><circle cx="12" cy="12" r="5" fill="currentColor" fill-opacity="0.45"/></svg>';
			}

			const metaBox = document.createElement('div');
			metaBox.className = 'search-meta';

			const head = document.createElement('div');
			head.className = 'search-head';
			const titleEl = document.createElement('span');
			titleEl.className = 'search-title';
			// (in italics when it is a scientific name: a species or group with no everyday name, or an old name of one)
			if (r.latin || (!r.sci && (r.species || !hasPhoto))) titleEl.classList.add('sci');
			titleEl.textContent = r.label;
			const countEl = document.createElement('span');
			countEl.className = 'search-count';
			countEl.textContent = r.species ? 'species' : fmt.format(r.b - r.a);
			head.append(titleEl, countEl);
			metaBox.append(head);

			if ((r.sci && r.sci !== r.label) || r.photoCount > 1) {
				const subRow = document.createElement('div');
				subRow.className = 'search-sub';
				if (r.sci && r.sci !== r.label) {
					const em = document.createElement('em');
					em.textContent = r.sci;
					subRow.append(em);
				}
				if (r.photoCount > 1) {
					const badge = document.createElement('span');
					badge.className = 'search-photo-badge';
					if (r.matchedPhotoIdx > 0) {
						badge.classList.add('match');
						badge.textContent = `photo ${r.matchedPhotoIdx + 1}/${r.photoCount}`;
					} else {
						badge.textContent = `${r.photoCount} photos`;
					}
					subRow.append(badge);
				}
				metaBox.append(subRow);
			}

			if (r.words.length) {
				const tags = document.createElement('div');
				tags.className = 'search-tags';
				for (const w of r.words) {
					const tag = document.createElement('button');
					tag.type = 'button';
					tag.className = 'word-tag';
					if (r.matchedWords.includes(w)) tag.classList.add('hit');
					tag.textContent = w;
					tag.addEventListener('click', (e) => {
						e.stopPropagation();
						applySearchWord(w);
					});
					tags.append(tag);
				}
				metaBox.append(tags);
			}

			li.append(chip, metaBox);
			li.addEventListener('pointerenter', (e) => {
				if (e.pointerType === 'mouse') actions.hover(r);
			});
			li.addEventListener('pointerleave', () => actions.hover(null));
			li.addEventListener('click', () => openSearchResult(r));
			searchList.append(li);
		}
		if (active) {
			const index = searchItems.findIndex((r) => r.a === active.a && r.b === active.b);
			if (index >= 0) setSearchActive(index);
		}
		if (searchStarted && searchItems.length) {
			performance.clearMeasures('atlas:search-results');
			performance.measure('atlas:search-results', { start: searchStarted });
			searchStarted = 0;
		}
		// Other eras should never hold up results on this map.
		if (!q.trim()) return;
		const far = await elsewhereMatches(q);
		if (seq !== searchSeq) return;
		if (far.length) {
			const needle = q.trim().toLowerCase();
			const exactly = (names: (string | null)[]) => names.some((n) => n?.toLowerCase() === needle);
			const farFirst = far.some((e) => exactly([e[0], e[1]])) && !out.results.some((r) => exactly([r.label, r.sci]));
			const head = document.createElement('li');
			head.className = 'search-sep';
			head.textContent = out.results.length && !farFirst ? 'At other times' : 'Not on this map, but at other times';
			if (farFirst) searchList.prepend(head, ...far.map(elsewhereItem));
			else searchList.append(head, ...far.map(elsewhereItem));
		} else if (!out.results.length && !out.note) {
			const li = document.createElement('li');
			li.className = 'search-empty';
			li.textContent = 'No matching names or indexed traits.';
			searchList.append(li);
		}
	}

	function openSearch() {
		if (!searchDrop.hidden) return searchInput.focus();
		searchRoot.classList.add('open');
		searchDrop.hidden = false;
		actions.beforeOpen();
		searchInput.focus();
		void runSearch();
	}

	function closeSearch(blur = false) {
		searchDrop.hidden = true;
		searchRoot.classList.remove('open');
		resetSearch();
		if (blur) searchInput.blur();
	}

	searchInput.addEventListener('focus', () => openSearch());
	searchInput.addEventListener('input', () => {
		resetSearch();
		searchStarted = performance.now();
		searchRoot.classList.toggle('has-q', !!searchInput.value.trim());
		searchClear.hidden = !searchInput.value.length;
		searchTimer = window.setTimeout(() => void runSearch(), 90);
	});
	searchInput.addEventListener('keydown', (e) => {
		if (e.isComposing) return;
		if (e.key === 'ArrowDown') {
			e.preventDefault();
			setSearchActive(searchActive + 1);
		} else if (e.key === 'ArrowUp') {
			e.preventDefault();
			setSearchActive(searchActive <= 0 ? searchItems.length - 1 : searchActive - 1);
		} else if (e.key === 'Enter') {
			const pickItem = searchItems[searchActive >= 0 ? searchActive : 0];
			if (pickItem) {
				e.preventDefault();
				openSearchResult(pickItem);
			} else if (searchInput.value.trim()) {
				e.preventDefault();
				enterPending = true;
				void runSearch();
			}
		} else if (e.key === 'Escape') {
			e.preventDefault();
			if (searchInput.value) {
				applySearchWord('');
			} else {
				closeSearch(true);
			}
		}
	});
	root.addEventListener('pointerdown', (e) => {
		if (!(e.target instanceof Element)) return;
		if (!searchDrop.hidden && !e.target.closest('.search')) closeSearch();
	});

	searchRoot.querySelector('[data-act="search-open"]')!.addEventListener('click', openSearch);
	searchClear.addEventListener('click', () => applySearchWord(''));
	return {
		open: openSearch,
		close: closeSearch,
		get visible() { return !searchDrop.hidden; },
		refresh() {
			if (!searchDrop.hidden && searchInput.value.trim()) void runSearch();
		},
		query: (q: string) => searchEngine.search(q),
	};
}
