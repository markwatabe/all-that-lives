// Where the pipeline keeps the photos it makes.
//
// They are not part of the site's source: the directory below mirrors a
// storage bucket (key for key), is ignored by git, and is pushed to the bucket
// with upload.mjs. The page reads photos from the bucket's public address; on
// a development machine the dev server serves this directory instead.

import { join } from 'node:path';

/** Local mirror of the bucket: everything under here is uploaded as is. */
export const BUCKET_DIR = new URL('../bucket/', import.meta.url).pathname;

/** The atlas's photos within it: atlas-N.webp, hero/*.webp and t/*.webp. */
export const IMG_DIR = join(BUCKET_DIR, 'tol/img');
