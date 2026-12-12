import { expect, test, type Page } from '@playwright/test';

async function load(page: Page, path = '/') {
	// Neither external services nor the local photo bucket are required in CI.
	await page.route(/^https:\/\//, (route) => route.abort());
	await page.goto(path);
	await expect(page.locator('.loading')).toHaveAttribute('data-state', 'done', { timeout: 15000 });
}

test('local search never waits for another era or AI, and Enter uses the current query', async ({ page }) => {
	const visual: string[] = [];
	page.on('request', (r) => { if (/embeddings\.bin|search-worker|\.wasm/.test(r.url())) visual.push(r.url()); });
	let release!: () => void;
	const blocked = new Promise<void>((resolve) => { release = resolve; });
	await page.route('**/elsewhere.json.gz', async (route) => { await blocked; await route.continue(); });
	await load(page);
	const input = page.locator('.search-input');
	await input.fill('lion');
	try {
		await expect(page.locator('.search-title').first()).toHaveText('Lion');
	} finally {
		release();
	}
	await input.fill('elep');
	await expect(page.getByRole('button', { name: 'Search photos by description' })).toBeVisible();
	await input.fill('elephant');
	await input.press('Enter');
	await expect(page.locator('.card-title')).toHaveText('Elephants');
	expect(visual).toEqual([]);
});

test('a failed visual model stops until an explicit retry', async ({ page }) => {
	await page.route('**/search-worker-*.js', (route) => route.fulfill({
		contentType: 'text/javascript',
		body: `let count = 0; onmessage = ({data}) => postMessage({id:data.id, status: ++count === 1 ? 'error' : 'ready', posVec:new Float32Array(512), negVec:new Float32Array(512)})`,
	}));
	await load(page);
	await page.locator('.search-input').fill('elep');
	await page.getByRole('button', { name: 'Search photos by description' }).click();
	await expect(page.locator('.search-status')).toContainText('unavailable');
	await expect(page.locator('.search-item').first()).toBeVisible();
	await page.getByRole('button', { name: 'Try again' }).click();
	await expect(page.locator('.search-status')).toBeHidden();
});

test('a search index failure can be retried without reloading', async ({ page }) => {
	await page.route('**/search.json.gz', (route) => route.fulfill({ status: 503 }), { times: 1 });
	await load(page);
	await page.locator('.search-input').focus();
	await page.getByRole('button', { name: 'Try again' }).click();
	await page.locator('.search-input').fill('Panthera leo');
	await expect(page.locator('.search-list')).toContainText('Panthera leo');
});

test('a missing species chunk clears the old card, shares one request and permits retry', async ({ page }) => {
	let requests = 0;
	await page.route('**/species/*.txt.gz', (route) => ++requests === 1 ? route.fulfill({ status: 503 }) : route.continue());
	await load(page, '/?layers=');
	await page.evaluate(`atlas.open('Metazoa')`);
	await expect(page.locator('.card-title')).toHaveText('Animals');
	await page.evaluate(`{
		const {x,y} = atlas.medals.find(m => m.m.key === 'Metazoa').m;
		atlas.jump({x, y, zoom: 20});
	}`);
	await page.evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r())))');
	await page.evaluate('atlas.pick(innerWidth/2+180,innerHeight/2+70)');
	await expect(page.locator('.card-title')).toHaveText('Species name unavailable');
	expect(requests).toBe(1);
	await page.getByRole('button', { name: 'Try again' }).click();
	await expect(page.locator('.card-title')).not.toHaveText(/Loading|unavailable|Animals/);
	expect(requests).toBe(2);
});

test('reopening a cached selection restores the relationship legend', async ({ page }) => {
	await load(page);
	const legend = page.locator('[data-legend="relationships"]');
	await page.evaluate(`atlas.open('Metazoa')`);
	await expect(legend).toHaveJSProperty('hidden', false);
	await page.locator('[data-act="close-card"]').click();
	await expect(legend).toHaveJSProperty('hidden', true);
	await page.evaluate(`atlas.open('Metazoa')`);
	await expect(legend).toHaveJSProperty('hidden', false);
});

for (const era of ['now', '50ka', '66ma', '508ma']) {
	test(`interactive ${era} map with slow borders and a 4096 texture limit`, async ({ page }) => {
		await page.addInitScript(() => {
			const gl = WebGL2RenderingContext.prototype;
			const get = gl.getParameter;
			gl.getParameter = function (p) { return p === this.MAX_TEXTURE_SIZE ? 4096 : get.call(this, p); };
			const upload = gl.texImage2D;
			gl.texImage2D = function (...args: any[]) {
				if (args.length >= 9 && (args[3] > 4096 || args[4] > 4096)) throw new Error('Texture too large');
				if (args[1] === 2) document.body.dataset.borders = 'uploaded';
				return Reflect.apply(upload, this, args);
			};
		});
		let release!: () => void;
		const blocked = new Promise<void>((resolve) => { release = resolve; });
		await page.route('**/borders.bin.gz', async (route) => { await blocked; await route.continue(); });
		const worker = page.waitForEvent('worker', (w) => w.url().includes('map-worker'));
		await load(page, `/?era=${era}`);
		await worker;
		await page.evaluate(`atlas.open('Metazoa')`);
		await expect(page.locator('.card-title')).toHaveText('Animals');
		release();
		await expect(page.locator('body')).toHaveAttribute('data-borders', 'uploaded');
		await expect.poll(() => page.evaluate(`atlas.medals.length`)).toBeGreaterThan(era === 'now' || era === '50ka' ? 9000 : 100);
		expect(await page.evaluate(`document.querySelector('canvas').getContext('webgl2').getError()`)).toBe(0);
	});
}

test('the map can start when module workers are blocked', async ({ page }) => {
	await page.addInitScript(() => { window.Worker = class { constructor() { throw new Error('Worker unavailable'); } } as any; });
	await load(page);
	await page.evaluate(`atlas.open('Metazoa')`);
	await expect(page.locator('.card-title')).toHaveText('Animals');
});

test('mobile selection limits speculative partner downloads and works with reduced motion', async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await page.emulateMedia({ reducedMotion: 'reduce' });
	const chunks = new Set<string>();
	page.on('request', (request) => {
		if (request.url().includes('/species/')) chunks.add(request.url());
	});
	await load(page);
	const partnerLookup = page.waitForRequest('**/w/api.php?*');
	await page.evaluate(`atlas.open('Metazoa')`);
	await partnerLookup;
	expect(chunks.size).toBeGreaterThan(0);
	expect(chunks.size).toBeLessThanOrEqual(12);
});

test('stable IDs are opt-in and survive changing ranges between eras', async ({ page }) => {
	const ids: string[] = [];
	page.on('request', (request) => { if (request.url().includes('/ids/')) ids.push(request.url()); });
	const positions = [];
	for (const era of ['now', '50ka']) {
		const previous = ids.length;
		await load(page, `/?era=${era}&layers=`);
		const input = page.locator('.search-input');
		await input.fill('lion');
		await expect(page.locator('.search-title').first()).toHaveText('Lion');
		await input.press('Enter');
		positions.push(await page.evaluate('atlas.selected.a'));
		expect(ids).toHaveLength(previous);
		expect(await page.evaluate('atlas.selectedTaxonId()')).toBe('ott:563151');
		await input.fill('axolotl');
		await expect(page.locator('.search-title').first()).toHaveText(/axolotl/i);
		await input.press('Enter');
		expect(await page.evaluate('atlas.selectedTaxonId()')).toBe('ott:984726');
		await page.evaluate(`atlas.open('ott770315')`);
		expect(await page.evaluate('atlas.selectedTaxonId()')).toBe('ott:770315');
	}
	expect(positions[0]).not.toBe(positions[1]);
});

test('an unsupported fossil never inherits the identity of a nearby group', async ({ page }) => {
	await load(page, '/?era=508ma&layers=');
	await page.waitForFunction(`atlas.medals.some(m => m.m.key === 'fossil:Trilobita')`);
	await page.evaluate(`atlas.open('fossil:Trilobita')`);
	await expect(page.locator('.card-title')).toHaveText('Trilobite');
	expect(await page.evaluate('atlas.selectedTaxonId()')).toBeNull();
});

test('a delayed ID cannot be applied to a different selection', async ({ page }) => {
	let release!: () => void;
	const blocked = new Promise<void>((resolve) => { release = resolve; });
	await page.route('**/ids/**/*.bin.gz', async (route) => { await blocked; await route.continue(); });
	await load(page, '/?layers=');
	const requested = page.waitForRequest('**/ids/**/*.bin.gz');
	await page.evaluate(`atlas.open('Metazoa')`);
	const old = page.evaluate('atlas.selectedTaxonId()');
	await requested;
	await page.evaluate(`atlas.open('Fungi')`);
	release();
	expect(await old).toBeNull();
	expect(await page.evaluate('atlas.selectedTaxonId()')).toMatch(/^ott:\d+$/);
});

test('switching cards discards late photos and the new gallery still navigates', async ({ page }) => {
	const photo = { contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aX8AAAAASUVORK5CYII=', 'base64') };
	await page.route('**/tol/img/**', (route) => route.fulfill(photo));
	await load(page, '/?layers=');
	await page.waitForFunction(`atlas.medals.some(m => m.m.key === 'ott199311')`);
	let release!: () => void;
	const blocked = new Promise<void>((resolve) => { release = resolve; });
	await page.route('https://thumb.wikimedia.org/**', async (route) => { await blocked; await route.fulfill(photo); });
	const requested = page.waitForRequest('https://thumb.wikimedia.org/**');
	await page.evaluate(`atlas.open('ott199311')`);
	const late = await requested;
	await page.evaluate(`atlas.open('Metazoa')`);
	const image = page.locator('.card-photo img');
	await expect(image).toHaveAttribute('src', /hero\/metazoa\.webp$/);
	release();
	await (await late.response())?.finished();
	await page.locator('.card-next').click();
	await expect(image).toHaveAttribute('src', /hero\/metazoa-own\.webp$/);
	await page.locator('.card-prev').click();
	await expect(image).toHaveAttribute('src', /hero\/metazoa\.webp$/);
});
