## Development

When starting the dev server, use background mode:

```
astro dev --background
```

Manage the background server with `astro dev stop`, `astro dev status`, and `astro dev logs`.

## Repository layout

- `src/pages/index.astro` — All Living Things WebGL map (`/`).
- `src/pages/studies.astro` — Illustration archetype studies (`/studies/`).
- `src/atlas/` — WebGL map renderer, camera, data decoders, hybrid search, and Web Worker (`search-worker.ts`), plus `shared/` geometry shared with the build pipeline.
- `scripts/` — Data and photo pipeline (`README.md` explains every step, `curated.txt`, `picks.txt`, `details.txt`, `longtail-skip.txt`, and `upload.mjs`).
- `public/tol/` — Baked static data (`data/`) and archetype plates (`archetypes/`) served at `/tol/`.
- Local-only / gitignored directories: `opentree16.1_tree/` (unpacked Open Tree synthesis), `scripts/.cache/` (Wikimedia/Wikidata API caches and CLIP embeddings), and `scripts/bucket/` (local mirror of the S3 photo bucket served during `astro dev`).

## Rules

- Keep `opentree16.1_tree/`, `scripts/.cache/`, and `scripts/bucket/` out of git.
- Read `scripts/README.md` before modifying the map baking or photo pipeline.
