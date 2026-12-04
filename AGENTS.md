## Development

When starting the dev server, use background mode:

```
astro dev --background
```

Manage the background server with `astro dev stop`, `astro dev status`, and `astro dev logs`.

## Repository layout

- `src/pages/index.astro` — All That Lives WebGL map (`/`).
- `src/pages/studies.astro` — Illustration archetype studies (`/studies/`).
- `src/atlas/` — WebGL map renderer, camera, data decoders, hybrid search, changelog data (`changelog.ts`), and Web Worker (`search-worker.ts`), plus `shared/` geometry shared with the build pipeline.
- `scripts/` — Data and photo pipeline (`README.md` explains every step, `curated.txt`, `picks.txt`, `details.txt`, `longtail-skip.txt`, `fun-facts.txt`, and `upload.mjs`).
- `public/tol/` — Baked static data (`data/`) and archetype plates (`archetypes/`) served at `/tol/`.
- Local-only / gitignored directories: `opentree16.1_tree/` (unpacked Open Tree synthesis), `scripts/.cache/` (Wikimedia/Wikidata API caches and CLIP embeddings), and `scripts/bucket/` (local mirror of the S3 photo bucket served during `astro dev`).

## Rules

- Keep `opentree16.1_tree/`, `scripts/.cache/`, and `scripts/bucket/` out of git.
- Read `scripts/README.md` before modifying the map baking or photo pipeline.
- Always work directly on the `main` branch. Do not create feature branches or worktrees.
- Commit and push to `origin main` after every update, so each completed change lands on the remote right away.
- Update the in-app changelog in `src/atlas/changelog.ts` for feature changes: add entries under today's `YYYY-MM-DD` day group (newest day first, creating a new day group at the top if needed) with a clear, concise description of what changed for people using the map.
- Before adding a changelog entry, read today's day group. If an entry there already covers a related feature (for example, a follow-up tweak or fix to something added earlier the same day), edit that entry's title and details to describe the feature as it now stands instead of adding a new entry. Entries from earlier days stay as they are.
- Only log changes a visitor would notice (new features, visible behavior or design changes, bug fixes they would have hit). Leave out changes with no user-facing impact, such as refactors, performance work nobody would notice, build or deploy configuration, data pipeline internals, dependency bumps, docs, and agent instructions.
