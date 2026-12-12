export interface CardSlide {
	src: string;
	sharpSrc?: string;
	fallbackSrc?: string;
	alt: string;
	creditNodes: (string | Node)[];
}

export function createCardGallery(card: HTMLElement) {
	const fig = card.querySelector<HTMLElement>('.card-photo')!;
	const img = card.querySelector<HTMLImageElement>('.card-photo img')!;
	const credit = card.querySelector<HTMLElement>('.card-credit')!;
	const prevBtn = card.querySelector<HTMLButtonElement>('.card-prev')!;
	const nextBtn = card.querySelector<HTMLButtonElement>('.card-next')!;
	const dots = card.querySelector<HTMLElement>('.card-dots')!;
	const jumpBtn = card.querySelector<HTMLButtonElement>('.card-match-jump')!;

	let cardSlides: CardSlide[] = [];
	let cardSlideIdx = 0;
	let cardMatchIdx = 0;
	let cardMatchWord = '';

	function renderCardSlide(idx: number) {
		if (!cardSlides.length) return;
		cardSlideIdx = ((idx % cardSlides.length) + cardSlides.length) % cardSlides.length;
		const slide = cardSlides[cardSlideIdx];
		img.onload = () => {
			if (cardSlides[cardSlideIdx] === slide) fig.hidden = false;
		};
		img.onerror = () => {
			if (cardSlides[cardSlideIdx] === slide && slide.fallbackSrc && img.src !== slide.fallbackSrc) {
				img.src = slide.fallbackSrc;
			}
		};
		img.alt = slide.alt;
		img.src = slide.src;
		if (slide.sharpSrc) {
			const sharp = new Image();
			sharp.onload = () => {
				if (cardSlides[cardSlideIdx] === slide) {
					img.src = sharp.src;
					fig.hidden = false;
				}
			};
			sharp.src = slide.sharpSrc;
		}
		credit.replaceChildren(...slide.creditNodes);

		const multi = cardSlides.length > 1;
		prevBtn.hidden = !multi;
		nextBtn.hidden = !multi;
		dots.hidden = !multi;
		if (multi) {
			dots.replaceChildren();
			for (let i = 0; i < cardSlides.length; i++) {
				const dot = document.createElement('button');
				dot.type = 'button';
				dot.className = 'card-dot';
				if (i === cardSlideIdx) dot.classList.add('on');
				if (cardMatchIdx > 0 && i === cardMatchIdx) dot.classList.add('match');
				dot.setAttribute('aria-label', `Photo ${i + 1} of ${cardSlides.length}`);
				dot.addEventListener('click', (e) => {
					e.stopPropagation();
					renderCardSlide(i);
				});
				dots.append(dot);
			}
		}
		if (multi && cardMatchIdx > 0 && cardMatchIdx < cardSlides.length && cardSlideIdx !== cardMatchIdx) {
			jumpBtn.hidden = false;
			jumpBtn.textContent = `Matched${cardMatchWord ? ` “${cardMatchWord}”` : ''} · photo ${cardMatchIdx + 1}/${cardSlides.length} →`;
		} else {
			jumpBtn.hidden = true;
		}
	}

	// Card carousel interactions (buttons + horizontal touch swipe)
	jumpBtn.addEventListener('click', (e) => {
		e.stopPropagation();
		if (cardMatchIdx > 0 && cardMatchIdx < cardSlides.length) renderCardSlide(cardMatchIdx);
	});
	let swipeX = 0;
	let swipeY = 0;
	fig.addEventListener('pointerdown', (e) => {
		swipeX = e.clientX;
		swipeY = e.clientY;
	});
	fig.addEventListener('pointerup', (e) => {
		if (cardSlides.length <= 1) return;
		const dx = e.clientX - swipeX;
		const dy = e.clientY - swipeY;
		if (Math.abs(dx) > 28 && Math.abs(dx) > Math.abs(dy)) renderCardSlide(cardSlideIdx + (dx < 0 ? 1 : -1));
	});

	prevBtn.addEventListener('click', () => renderCardSlide(cardSlideIdx - 1));
	nextBtn.addEventListener('click', () => renderCardSlide(cardSlideIdx + 1));

	function reset(match = 0, word = '') {
		cardSlides = [];
		cardSlideIdx = 0;
		cardMatchIdx = match;
		cardMatchWord = word;
		dots.replaceChildren();
		fig.hidden = true;
		prevBtn.hidden = true;
		nextBtn.hidden = true;
		dots.hidden = true;
		jumpBtn.hidden = true;
		img.onload = null;
		img.onerror = null;
		img.removeAttribute('src');
	}

	return {
		reset,
		show(slides: CardSlide[]) {
			cardSlides = slides;
			renderCardSlide(0);
		},
	};
}
