# All That Lives

An interactive WebGL map of all `2,385,875` species and subspecies in the Open Tree of Life synthetic tree (`v16.1`): one hexagonal cell per tip laid out along an order-8 Gosper curve so every clade forms a single contiguous territory sized by species count, pictured by Wikimedia Commons photographs across zoom levels and searchable by name or visual traits.

## Local development

```bash
npm install
npm run dev
```

During `npm run dev`, a Vite middleware in [astro.config.mjs](astro.config.mjs) serves photos from `scripts/bucket/tol/img/` at `/tol/img/`. For production builds backed by an external S3-compatible bucket:

```bash
PUBLIC_TOL_IMG_BASE=https://<bucket-public-url>/tol/img/ npm run build
```

## Pages & architecture

- `/` (`src/pages/index.astro`, `src/atlas/`) — Full-screen WebGL 2 map with hover borders, lineage breadcrumb trail, photo cards with multi-photo collages, and hybrid taxonomic + CLIP visual-trait search.
- `/studies/` (`src/pages/studies.astro`) — Companion comparison of cyanotype, copperplate, and cut-paper illustration styles for broad taxonomic groups down to map disc sizes.

## Data & photo pipeline

All baked map files in `public/tol/data/` and bucket assets in `scripts/bucket/tol/img/` are produced by the five-step pipeline documented in [scripts/README.md](scripts/README.md):

- `npm run atlas:find-images` — Search Wikimedia Commons and Wikidata lead images.
- `npm run atlas:fetch-images` — Download, filter, crop, and pack hero sheets, pattern rosettes, and long-tail tiles.
- `npm run atlas:embed` — Compute CLIP ViT-B/16 embeddings and calibrate visual-word postings.
- `npm run atlas:build` — Bake hex layout, colors, borders, clades, species chunks, medallions, and search pack.
- `npm run atlas:upload` — Sync `scripts/bucket/` to an S3-compatible bucket.

## Browser regression tests

Run `npx playwright install chromium` once, then `npm test`. Alternatively,
`CHROME_CHANNEL=chrome npm test` uses an installed Google Chrome. The tests
build a static copy under `.astro/browser-tests/`, start a local preview, and
exercise the map without downloading the external model or Wikimedia images.

The browser Performance panel includes `atlas:first-frame` (first map draw)
and `atlas:search-results` (latest typed query to local results). These timings
stay in the browser. The map never sends search text or timings to an analytics
service. See `scripts/README.md` for the on-demand selection identity API.
