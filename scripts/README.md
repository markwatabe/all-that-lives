# All Living Things: data pipeline

Everything the page at `/` loads is generated here from the
[Open Tree of Life synthetic tree v16.1](https://github.com/OpenTreeOfLife/germinator/blob/master/doc/ot-synthesis-v16.1.md),
expected unpacked at `opentree16.1_tree/` in the repo root (not needed at
runtime, and too big to commit).

## How the map works

Every species is one hexagonal cell. Species are ordered by walking the tree
(largest branch first, except inside Animals where simpler lineages come first
and the branch toward Humans last) and laid along a Gosper curve, a space-filling curve on
the hexagonal lattice. Any stretch of that curve is a compact patch, so every
clade, at every depth, is one contiguous territory whose area is its species
count.

The map is not one landmass but several. The largest divisions of life are
continents, with water between them: Bacteria, Archaea, and each group listed
directly inside Complex-celled life in `curated.txt` (animals, plants, fungi
and so on; the `continents` mark on that line is what says so). The few small
lineages that belong to none of them are islands. Each landmass has a stretch
of the curve to itself, so inside it everything is as above.

The landmasses stand in a row, simplest life in the west, on one line: their
southernmost shores are level. They fall into three regions, with open ocean
between them that is several straits wide (`OCEAN` in `build-atlas.mjs`):
Bacteria, then Archaea, then all of complex-celled life. The regions are the
groups in `curated.txt` that have no group listed around them, and they run
west to east in the order the file lists them; swap two lines there to swap
two regions. Archaea are in the middle because they are the nearer relatives of
complex cells: the cell that complex life descends from was an archaeon, which
took in a bacterium that became the mitochondrion. (Neither is the more complex
of the two. Both are small cells without a nucleus, but an archaeon copies and
reads its DNA with machinery much more like ours.)

Complex-celled life is itself in two sections, a sound apart (`SOUND`: wider
than a strait, narrower than the ocean). In the east are its three great
kingdoms in a tight cluster: plants above fungi, the animals to the east of
both. West of them are all its other lineages, small continents and islands.
`KINGDOMS` in `build-atlas.mjs` says which continents make the eastern cluster
and which side of the others each lies on.

`lib/continents.mjs` chooses the stretch for each landmass (the one that makes
the most compact landmass of its size, without spurs or inlets) and where it
goes: within its section the largest first, each beside its nearest relatives
and on the side it was told to keep to, never closer to another than the
strait set in `build-atlas.mjs` (an island keeps less water round it than a
continent), and wherever lets the whole map show largest on a screen. The
sections are then set in a row. That takes about ten seconds and is kept in
`.cache/continents.json` until the continents change. Only four named groups
span more than one landmass: all life, Complex-celled life, Opisthokonta
(animals, fungi and their relatives) and Holozoa (animals and their closest
relatives).

Names are written on the map, and stay there at every zoom. Each region has
its name beneath its land, the three in one row under the line they stand on;
continents marked `span` in `curated.txt` (Animals) sit on their own spanning
rule directly above that row. The major areas (marked `outside` in `curated.txt`)
have theirs in the water beside them, joined to their photos by a line. A landmass
that is named is not pictured as well: the regions have no photo on the map, and
nor has a whole continent marked `span` or `outside` (Animals, Plants, Fungi, the
kelps' continent). For an `outside` continent, its name's line runs to its coast,
and the photos begin with the groups inside it. Its own photo still heads its card
and its step of the trail.

Each photo group gets a disc inside its territory and a zoom level at which the
disc appears. From that zoom on the disc is clear of every other disc, so
zooming in only ever adds photographs; none has to make way. A disc grows with
the map up to a cap (bigger groups get bigger caps, see
`src/atlas/shared/discs.js`) and then stays that size. Where a parent
group's photo already holds the roomiest spot, the child either waits beside it
or takes another part of its territory, whichever shows it more across all zoom
levels. The three groups that each hold more than 45% of all species have no
disc at all (the opening view is already inside them), and nor have the named
landmasses above.

Humans are two cells in 2.4 million, and their photo cannot be larger than
their territory, so it appears only at the deepest zoom. They are marked
`outside` all the same: the name is on the map from the opening view, a
double-click on it goes there, and every step on the way down (Vertebrates,
Mammals, Primates, Apes, Great apes) has a photo of its own.

No one creature can stand for all the animals, or all the insects. A curated
group of 50,000 species or more is pictured by a collage instead: close-ups of
pattern (a wing's veins, a shell's sheen, the facets of an eye) from the photos
of the largest curated groups inside it, the largest in the middle. The shape
in the middle says how deeply the group is nested: a hexagon, then a pentagon,
then a square. See "Collages" below. Every other group has one photo of one of
its members.

## Steps

```sh
# 1. Gather candidate photos (Wikimedia Commons + Wikidata). Cached; slow the first time.
node --max-old-space-size=8192 scripts/find-images.mjs

# 2. Review and choose (optional; the first candidate is used otherwise).
node scripts/sheets.mjs qa                  # every current pick, cropped as it will appear
node scripts/sheets.mjs cand Aves Fungi     # numbered candidates for specific groups
node scripts/sheets.mjs files "File:X.jpg"  # check and preview any Commons file by title
node scripts/pick.mjs Aves=3 Fungi=0@0.5,0.4,0.8 "Bacteria=File:EscherichiaColi NIAID.jpg"

# 3. Download, crop and pack the chosen photos (and tiles for each smaller group).
node --max-old-space-size=8192 scripts/fetch-images.mjs --long-tail
node scripts/sheets.mjs tail suspects 30    # of the tiles made in the last 30 minutes, the doubtful ones
node scripts/sheets.mjs tail new 30         # or all of them, doubtful ones first
node scripts/sheets.mjs tail rejected       # what was left out automatically
node scripts/sheets.mjs collage             # every collage, beside the photos and close-ups it is made of

# 3b. Compute CLIP image embeddings, calibrate visual-word thresholds, and aggregate per-entry supersets.
node --max-old-space-size=8192 scripts/embed-images.mjs

# 3c. Harvest symbiotic & parasitic species relationships from open sources (GloBI, Web of Life, Wikidata) + curated lists, and diets.
node --max-old-space-size=8192 scripts/fetch-relations.mjs

# 3d. Gather what is known of when species lived: fossils (PBDB), extinctions (Open Tree Taxonomy, Wikidata).
node --max-old-space-size=8192 scripts/fetch-time.mjs

# 3e. Photos for the maps of the past: the Wikipedia lead image of each fossil group and species.
node --max-old-space-size=8192 scripts/fetch-fossil-photos.mjs

# 4. Bake the maps (today's and each of the past): cell colours, borders, clade tables, species names and dates,
#    photo positions, search index & embeddings, relationships. --era=<id> bakes just one.
node --max-old-space-size=8192 scripts/build-atlas.mjs

# 5. Push the photos to the storage bucket (see "Where the photos live").
node scripts/upload.mjs --dry-run
```

Steps 1 to 3 only need re-running when the photo choices change (step 3 alone
when only a close-up in `details.txt` has). Step 4 takes about a minute for all
four maps and must follow any change to `curated.txt`, `lib/color.mjs`, the
photos, `time-curated.txt` or `clade-ages.txt`. Step 5 follows any run of step 3.

Step 3 writes the photo it used for each group into `picks.txt`, so a choice
stays put even if a later search returns different results. After changing a
group's search terms, clear its entry (`pick.mjs Aves=`) to take the new first
result.

## Files

| File | What it is |
| --- | --- |
| `curated.txt` | The ~330 major groups that get a hand-picked photo: tree node, everyday label, image search terms, an `outside` mark on the major areas named in the water beside them, a `span` mark on a continent named on a spanning rule beneath its land (Animals), and a `continents` mark on Complex-celled life, whose groups are the map's continents. The order of its first three lines (Bacteria, Archaea, Complex-celled life) is the order of the map's regions, west to east. |
| `picks.txt` | The Commons file(s) (and optional crop) used for each of those groups: the first search result unless chosen with `pick.mjs`. Multiple photos can be `;`-separated (`File:Cover.jpg ; File:Second.jpg`); the first is always the cover photo. |
| `details.txt` | Kept by hand. Where the pattern is in a group's photo: the close-up used when the group is a piece of a larger group's collage. See "Collages". |
| `longtail-skip.txt` | Kept by hand. Commons files that are some smaller group's Wikidata lead image but not a usable portrait of it (line drawings, diagrams, a museum label), found on the review sheets: groups that would use one get no photo. Also, marked `keep`, good photos that the automatic check would otherwise leave out. |
| `images.json` | Written by step 3: where each photo sits in the thumbnail atlas, plus its source, author and licence. |
| `lib/color.mjs` | Hue anchors for the big groups; everything else is tinted from its nearest anchored ancestor. |
| `lib/collage.mjs` | Which groups are pictured by a collage, which groups each is made of, how to find a close-up nobody chose, and how the pieces are set in a rosette. |
| `lib/looks.mjs` | Judges a source image from its pixels: leaves out the obvious line drawings, marks the doubtful ones for review, and decides how a tile is framed. See "Vetting the long tail". |
| `.cache/` | API responses, downloaded source images, contact sheets. Safe to delete. |
| `bucket/tol/img/` | Output of step 3, and the local mirror of the storage bucket (not in git): `hero/*.webp` (384 px: a crop of the group's photo, or its collage) and `atlas-N.webp` (128 px thumbnails of the same) for the curated groups, `t/<ott id>.webp` (160 px tiles) for the long tail. |
| `upload.mjs`, `lib/s3.mjs` | Step 5: make the storage bucket match `bucket/`. The small S3 client signs its own requests, so nothing needs installing. |
| `public/tol/data/` | Output of step 4, everything the page fetches: cell colours and borders, clade and species names, species' dates (`ages/`) and clades' (`clade-ages.bin.gz`), photo positions, the zoom each photo appears at, credits, and `relations.bin.gz`. Today's map is here; each map of the past is the same set of files in `era/<id>/`. |
| `relations.schema.json` | JSON Schema defining the canonical species-to-species relationship dataset (`scripts/relations.json.gz`). |
| `relations-curated.txt` | Hand-kept landmark symbiotic and parasitic species pairs merged into the harvested relationship dataset. |
| `relations-diet.txt` | Hand-kept diet edges (eater → food, type `eats`), starting with 100 species humans regularly eat. |
| `relations.json.gz` | Canonical gzipped relationship records keyed by Open Tree OTT IDs and accepted species names, harvested by `fetch-relations.mjs`. |
| `time.json.gz` | Written by step 3d: the fossil species and groups to add to the tree, and what is known of the extinction and first fossils of species already on it. See "Time". |
| `time-curated.txt` | Kept by hand. Dates that win over the sources: famous extinctions (the dodo in 1662, the last mammoths 4,000 years ago) and species that began recently, mostly domesticated ones. |
| `clade-ages.txt` | Kept by hand. Crown ages of about a hundred major groups (Mammals 180 million years, Flowering plants 200), the anchors of the dating model. |
| `fossil-photos.json` | Written by step 3e: the Wikipedia lead image, its licence and author, of each fossil group and species on a map of the past. |
| `lib/time.mjs` | Which species are extinct, the dating model, and the tree as it stood at a moment in the past. |
| `lib/continents.mjs` | Chooses each continent's stretch of the curve and its place on the map (see above). |
| `src/atlas/shared/` | Code the build and the page both run: the curve layout (given where each landmass lies), and the rules for how large a photo is drawn. |

## Photos and licences

All photos come from Wikimedia Commons. Accepted are public-domain files,
licences that ask only for credit, and Creative Commons licences other than the
"no derivatives" ones, since every photo is cropped (`licenseOk` in
`lib/commons.mjs`). Non-commercial licences are accepted because the site is
not commercial; Commons itself hosts none, but other sources do. Author and
licence are recorded in `images.json` and shown in the page's info panel and on
each photo card. Where a file has no author in its metadata (about 100 older
uploads), the credit reads "uploaded by" followed by its original uploader.

Commons search is loose (it returned the Roman Forum for "foram" and the
Tarantula Nebula for "tarantula"), so the first result is not always right:
look over `sheets.mjs qa` after changing `curated.txt`.

A hand-picked photo must be at least 600 px on its short side, because it is
shown large. A long-tail tile is 160 px, so its source only needs that much.

## Collages

The largest groups are pictured by a collage, made in step 3 (`lib/collage.mjs`
has the rules, and the numbers to change them by).

- **Which groups.** Curated groups of at least 50,000 species, when enough
  groups inside them have photos to fill their shape: 22 at present.
- **What shape.** The middle of a collage says how many groups its own lies
  inside, and each level in has one photo fewer:

  | Level | Middle | Photos | At present |
  | --- | --- | --- | --- |
  | no group around it | hexagon | 7 | Insects, Plants, Fungi, Bacteria, Vertebrates, Mollusks, the spiders' group, the kelps' continent; and Complex-celled life, Animals and Arthropods |
  | inside one | pentagon | 6 | Beetles, Butterflies & moths, Flies, Wasps, bees & ants, True bugs, Flowering plants, Sac fungi, Proteobacteria & kin |
  | inside two | square | 5 | the three groups inside Flowering plants |
  | inside three | triangle | 4 | none |

  Complex-celled life, Animals and Arthropods are so large that the opening
  view is already inside them, so they are not levels: Insects stands at the
  top like Plants. Their own collages, seen in the trail and on their cards,
  are hexagons too. A level need not be pictured on the map: Plants, Fungi and
  Bacteria are named there instead, and still count for the groups inside them
  (Flowering plants stays a pentagon).
- **Made of what.** The largest curated groups inside it, as many as its shape
  takes. Where there are too few, the largest of them that holds several groups
  gives way to those, and so on (Fungi lists five groups, so its collage looks
  inside Sac fungi). If there are still too few, the groups that gave way come
  back beside the ones found inside them (Mollusks: Snails & slugs, next to
  its whelks, land snails and nudibranchs). The largest piece goes in the
  middle; the others follow clockwise from the top, in order of size.
- **Which part of each photo.** `details.txt` says, one line per photo: where
  to centre, and how much to keep. A group's line counts only for the Commons
  file it names, so changing the photo in `picks.txt` never leaves a close-up
  pointing at the wrong picture. For a photo with no line the script looks for
  the pattern itself: sharp, fine texture that belongs to the subject. Its
  choice was worth keeping about two times in three; otherwise it lands on
  bark, sand or grass. Every close-up in use so far has a line in the file.
- **Checking.** `sheets.mjs collage` shows every collage beside its pieces, and
  names in orange the close-ups that were found automatically. `sheets.mjs
  detail <node>` draws a photo under a grid of tenths with the close-up in use
  outlined, and prints its line for `details.txt`: read the new centre off the
  grid, edit the line, and look again. Step 3 then makes the photos.

A group pictured by a collage keeps its entry in `picks.txt`: its own photo is
its piece of the collage of the group around it (the dragonfly's wing stands
for the insects among the arthropods). Every photo in a collage is credited on
the card of the group it pictures, and each under its own group in the page's
info panel.

## Vetting the long tail

Nobody chose the long-tail photos: each is whatever Wikidata lists as the lead
image of a named group with at least 30 tips (`LONG_TAIL_MIN` in
`lib/longtail.mjs`; lowering it is the easiest way to get more photos). About
one in twenty is not a usable portrait, nearly always a line drawing from old
literature. Four things keep those out:

1. **The file name** (`JUNK` in `lib/longtail.mjs`): maps, diagrams, numbered
   plates and figures, scans from particular old works.
2. **The pixels** (`isDrawing` in `lib/looks.mjs`): thin, colourless marks on
   white paper. This leaves out about four drawings in ten and almost no
   photographs. `sheets.mjs tail rejected` shows what it took; a good photo
   found there goes in `longtail-skip.txt` as `keep File:…`.
3. **A look at the doubtful ones** (`isSuspect`): pictures that are mostly one
   light tone. `sheets.mjs tail suspects` shows them, most paper-like first;
   in the reviews so far they held nine in ten of the remaining drawings.
4. **The skip list** (`longtail-skip.txt`): whatever a person rejects.

After adding to the skip list, run step 3 again: leaving a photo out can let a
neighbouring group in, and the script repeats until nothing changes.

A tile is cut from its source in one of two ways (`tileOf`). Most photos are
cropped to their most eye-catching square. A subject on a plain backdrop, such
as a pinned beetle or a shell on black, is shown whole: the backdrop is trimmed
away and put back evenly all round.

## Where the photos live

Not in git, and not in the site's build. `bucket/` is a local mirror of a
storage bucket: step 3 writes into it, and `upload.mjs` makes the bucket match
it, uploading what is new or changed and removing what is gone (only inside
the `tol/` folder; anything else in the bucket is left alone). It works with
any S3-compatible store and needs nothing installed; its settings are listed
at the top of the script:

```sh
TOL_BUCKET=… TOL_S3_ENDPOINT=https://… AWS_ACCESS_KEY_ID=… AWS_SECRET_ACCESS_KEY=… \
  node scripts/upload.mjs --dry-run     # then without --dry-run; add --cors the first time
```

The page is told where the bucket is at build time:

```sh
PUBLIC_TOL_IMG_BASE=https://<the bucket's public address>/tol/img/ npm run build
```

Without that setting the page asks for photos at `/tol/img/`. `astro dev`
answers those requests from `bucket/` (a small plugin in `astro.config.mjs`),
so developing needs no bucket; a deployed build without the setting shows the
map with plain discs, and the build prints a warning saying so.

The bucket must be readable by anyone (set where the bucket is managed) and
must send the header that lets web pages read it (`upload.mjs --cors` sets
that): the page loads photos into WebGL, which refuses pictures from another
address without it.

The upload has been checked against Amazon's published signing examples and
against a local stand-in for a bucket, not yet against a real one.

Three things still come from outside: when a card opens, a larger copy of a
long-tail photo (the tile shows until it arrives) and the photo of a single
species, which the page asks Wikipedia for; and while something is selected,
the photos of the species it is linked to (see "Relationships" below).

## Relationships (symbiosis, parasitism and diet)

Step 3c (`scripts/fetch-relations.mjs`) builds `scripts/relations.json.gz`
conforming to `scripts/relations.schema.json` from open ecological databases
(**Global Biotic Interactions (GloBI)**, **Web of Life**, and **Wikidata** via
P2975/P9157) plus hand-kept landmark pairs in `relations-curated.txt` and diets
in `relations-diet.txt`. Only
species-level taxa (leaves, species nodes whose leaves are subspecies, and
strain-bucketed bacteria) are resolved so edges connect real species cells
rather than collapsing entire genera onto a single cell.

Relationships are grouped into three categories (`symbiosis`, `parasitism` and
`diet`) with 13 typed subtypes mapped to OBO Relations Ontology terms
(`mutualism`, `endosymbiosis`, `mycorrhiza`, `lichen`, `commensalism`,
`epibiosis`; `parasitism`, `endoparasitism`, `ectoparasitism`,
`parasitoidism`, `phytoparasitism`, `pathogen`; and `eats`). For directed
types, `source` is normalized to the symbiont/fungus/epiphyte/parasite/pathogen
or eater and `target` to the host (or photobiont for lichens) or food. Records
that name a human as the parasite or pathogen of another species are dropped:
in the harvested databases they are the reverse relation mislabelled. Step 4
(`build-atlas.mjs`) packs the dataset into `public/tol/data/relations.bin.gz`
(`TOLR` v2 binary format via `src/atlas/shared/relations.js`: a header with the
count of each category, then the edges partitioned by category).

The diet file is kept by hand because the databases record what a species
*can* eat, not what it does as a matter of course. For humans it lists the
species people regularly eat across the world's cuisines (culturally, not
theoretically); a product counts toward the species it comes from (milk and
cheese toward cattle, eggs toward chickens, honey toward honey bees). Its lines
use the same `source | target | type | note` format as `relations-curated.txt`.

On the map, relationships are drawn by two layers, switched on and off from
the bar at the top of the page (the list of layers, and which are on at first,
is `src/atlas/layers.ts`; the choice is remembered, and `?layers=` in the
address sets it outright). **Symbiosis web**, off at first, draws every
symbiotic link across the map. **Relationships**, on at first, draws those of
whatever is selected and nothing else (the symbiosis web steps aside while it
does): every
edge with an end in the selection, up to the strongest 4,000. Each is a ribbon
from source to target, widest where it starts and tapering to a point where it
arrives: parasites and pathogens red, pointing in at their host; food green,
running out from the eater; symbiotic partners in the symbiosis layer's
colours. Each partner gets a beacon, and the card lists partners by role with
counts.

While something with relationships is selected, the map's photos are its
partners' instead of the usual ones (only the selection's own photo stays).
Species have no photos here, so the page asks Wikipedia for each partner's
lead image (`prop=pageimages`, up to 50 names a request; a strain or subspecies
is looked up as its species, and each species is shown once). It asks for the
first 40 partners on selecting, taking the kinds of link in turn (food,
parasites, ...) and spreading equally strong links across the map, then, each
time the view comes to rest, for the partners on screen that have room for a
photo, so zooming in brings out more. Each photo sits on its partner's cell
with a rim in the colour of their link, and clicking one selects that species.
If Wikipedia has nothing, the usual photos stay.

## Time

The map can show four moments (`src/atlas/shared/eras.js`): now, the Ice Age
50,000 years ago, the last day of the dinosaurs 66 million years ago, and the
Cambrian seas 508 million years ago. Each is a map of its own, baked by step 4
from the same tree cut down to the species alive at that moment: today's into
`public/tol/data/`, the others into `public/tol/data/era/<id>/`. The page picks
one with `?era=` and moves between them from the timeline along its bottom, a
log scale of years ago with now at its right end.

**Which species are extinct.** Step 3d (`fetch-time.mjs`) gathers three
sources, and step 4 weighs them (`lib/time.mjs`), so that the rules can change
without fetching again:

- The **Paleobiology Database** (PBDB) lists ~199,000 accepted extinct species,
  with the ages of their oldest and youngest fossils, and its own
  classification of each. About 7,700 are already on the tree (the synthesis
  takes fossils from published phylogenies: amber insects, early primates,
  dinosaurs).
- The **Open Tree Taxonomy** 3.7.3 flags about a thousand of the tree's species
  extinct. Its synonyms tie PBDB's names to the tree's (PBDB's *Homo
  neanderthalensis* is the tree's *Homo sapiens neanderthalensis*).
- **Wikidata** gives the IUCN Red List status of ~153,000 species, and
  extinction dates (P8556). The ~1,000 species the Red List calls Extinct are
  those that died out since 1500.

A species on the tree is extinct when Wikidata says so; or when the taxonomy
flags it, or PBDB has fossils of it that end before the present, and neither
PBDB nor Wikidata says it is alive (the Tasmanian devil is flagged extinct by
the taxonomy, and is not). A PBDB "extinct" species whose fossils reach the
present, with nothing else to say so, is taken to be alive: PBDB marks some
living species extinct (a chiton, a deep-sea coral) for want of a record. Of
the tree's 2.39 million species, about 6,300 are extinct, and today's map
leaves them out. `time-curated.txt` wins over all of this.

**Fossils the tree lacks.** Every other PBDB extinct species with a dated
fossil (~155,000) is added beside its relatives: PBDB's classification is
followed up from its genus until a group the tree has, by name, and the
groups in between are added as new ones (Smilodon under the tree's Felidae,
by way of Machairodontinae; the trilobites as a new branch of the
arthropods). A name only counts as the tree's group when the tree's groups for
the next few names above it in PBDB contain it, which keeps a beetle genus
from landing on a fern of the same name. Extinct species from Wikidata that
neither has go under their genus.

**When each species began and ended.** An extinct species ended at its
recorded date (Wikidata, or `time-curated.txt`), or else at the youngest
fossil's age; one known only to have died out since 1500 is drawn as alive
until then. A species with fossils began at its oldest fossil if extinct, and
no later than it if alive. For the rest, nearly every living species, the
beginning is an estimate:

1. Every group is dated. The ~100 groups of `clade-ages.txt` take their crown
   ages from the literature; every group is at least as old as its oldest
   fossil (PBDB's first appearance of the group, or of any species in it); and
   every other group is placed between the nearest dated group above it and a
   typical species, on a log scale, by its height: how many branchings lie
   below it, a polytomy of k counting as the log2(k) it would take to resolve.
2. A species began where it split from its nearest relatives: the age of the
   first group above it that branches, taken as it would be once resolved if
   that is a polytomy, and capped (20 million years for complex cells, 50 for
   bacteria and archaea), since no species is known to be older without a
   fossil to say so. A typical species is 2 million years old for complex
   cells and 10 for bacteria and archaea, whose named species differ by about
   5% of their genomes.

So most living species began between two and twenty million years ago, and a
handful (domesticated animals and crops, and our own species) are dated by
hand to the last few thousand. A map of the past shows the species whose
beginning is before its moment and whose end (its youngest fossil, at the
latest) is after it. Its microbes are mostly missing: they leave few fossils,
and no estimate puts a living microbe's species back 66 million years.

**On the page.** A card gives the dates of a species and says what they rest
on (`ages/N.bin.gz`, one chunk per chunk of names: two uint16 on a log scale
of years ago, and a byte of `AGE_KIND` flags), and the age of a group
(`clade-ages.bin.gz`). The maps of the past picture their fossil groups and
species by the lead image of their Wikipedia article (step 3e,
`fossil-photos.json`; only freely licensed images, and none that is a map, a
diagram or a silhouette), loaded from Wikimedia like the long tail's tiles.

## Wikimedia rate limits

Wikimedia asks scripts to say who runs them, and allows those that do 200 API
requests a minute instead of 10. The scripts identify themselves with the
site's address (`lib/commons.mjs`), following
[the policy](https://foundation.wikimedia.org/wiki/Policy:Wikimedia_Foundation_User-Agent_Policy).
Everything fetched is cached under `.cache/`, so only the first run of a step
is slow. To send a different identity, or none:

```sh
TOL_USER_AGENT="AllLivingThings/1.0 (https://example.org; you@example.org)" node scripts/find-images.mjs
TOL_USER_AGENT=anonymous node scripts/find-images.mjs   # no contact; ten requests a minute
```
