// Step 5 of the pipeline: push the photos to the storage bucket.
//
//   node scripts/upload.mjs [--dry-run] [--cors]
//
// The photos are not in git. They sit in scripts/bucket/, a local
// mirror of the bucket, and this makes the bucket match it: new and changed
// files go up, files that are gone locally are removed. It talks to any
// S3-compatible store (Cloudflare R2, Backblaze B2, AWS S3, …) and needs
// nothing installed. Settings come from the environment:
//
//   TOL_BUCKET              bucket name
//   TOL_S3_ENDPOINT         the store's S3 address (leave unset for AWS itself),
//                           e.g. https://<account id>.r2.cloudflarestorage.com
//   TOL_S3_REGION           only if the store wants one (AWS does: us-east-1, …)
//   AWS_ACCESS_KEY_ID       a key allowed to write to the bucket
//   AWS_SECRET_ACCESS_KEY
//   TOL_PUBLIC_BASE         optional: the bucket's public address, to check
//                           afterwards that a browser can read from it
//
// --dry-run  say what would be uploaded and removed; change nothing
// --cors     also tell the bucket to let web pages read from it (needed once:
//            the page loads photos into WebGL, which insists on that header)
//
// Only the folders that exist in the mirror (tol/) are touched; anything else
// kept in the same bucket is left alone.
//
// The site then needs PUBLIC_TOL_IMG_BASE=<public address>/tol/img/ at build time.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { BUCKET_DIR } from './lib/paths.mjs';
import { s3Client } from './lib/s3.mjs';

const DRY = process.argv.includes('--dry-run');
const CORS = process.argv.includes('--cors');
const env = process.env;
const missing = ['TOL_BUCKET', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'].filter((k) => !env[k]);
if (missing.length) {
	console.error(`Not set: ${missing.join(', ')}. See the top of this file.`);
	process.exit(1);
}
if (!existsSync(BUCKET_DIR)) {
	console.error(`Nothing to upload: ${BUCKET_DIR} does not exist. Run fetch-images.mjs first.`);
	process.exit(1);
}
const store = s3Client({
	bucket: env.TOL_BUCKET,
	endpoint: env.TOL_S3_ENDPOINT,
	region: env.TOL_S3_REGION,
	accessKeyId: env.AWS_ACCESS_KEY_ID,
	secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
});
const TYPES = { webp: 'image/webp', jpg: 'image/jpeg', png: 'image/png', json: 'application/json', gz: 'application/gzip' };
// A day in the browser; after that it asks again and gets a changed photo.
const CACHE = 'public, max-age=86400';

// ── what is here
const local = new Map(); // key -> { file, size }
const walk = (dir, key) => {
	for (const f of readdirSync(dir, { withFileTypes: true })) {
		if (f.name.startsWith('.')) continue;
		if (f.isDirectory()) walk(join(dir, f.name), `${key}${f.name}/`);
		else local.set(key + f.name, { file: join(dir, f.name), size: statSync(join(dir, f.name)).size });
	}
};
const folders = readdirSync(BUCKET_DIR, { withFileTypes: true }).filter((f) => f.isDirectory() && !f.name.startsWith('.')).map((f) => f.name);
for (const name of folders) walk(join(BUCKET_DIR, name), `${name}/`);

// ── what is there
const remote = new Map();
for (const name of folders) for (const o of await store.list(`${name}/`)) remote.set(o.key, o);

// ── what differs
const md5 = (file) => createHash('md5').update(readFileSync(file)).digest('hex');
const up = [];
for (const [key, f] of local) {
	const r = remote.get(key);
	if (!r || r.size !== f.size || r.etag !== md5(f.file)) up.push(key);
}
const gone = [...remote.keys()].filter((key) => !local.has(key));
const bytes = up.reduce((n, key) => n + local.get(key).size, 0);
console.log(`${local.size} files here, ${remote.size} in the bucket: ${up.length} to upload (${(bytes / 1048576).toFixed(1)} MB), ${gone.length} to remove`);
if (DRY) {
	for (const key of up.slice(0, 5)) console.log(`  would upload ${key}`);
	for (const key of gone.slice(0, 5)) console.log(`  would remove ${key}`);
	process.exit(0);
}

if (CORS) {
	await store.allowBrowsers();
	console.log('the bucket now lets web pages read from it');
}

// ── make it so, a handful at a time
async function each(keys, work, verb) {
	let next = 0;
	let done = 0;
	await Promise.all(
		Array.from({ length: Math.min(12, keys.length) }, async () => {
			while (next < keys.length) {
				await work(keys[next++]);
				if (++done % 1000 === 0) console.log(`  ${verb} ${done}/${keys.length}`);
			}
		}),
	);
}
await each(up, (key) => store.put(key, readFileSync(local.get(key).file), { contentType: TYPES[key.split('.').pop()] || 'application/octet-stream', cacheControl: CACHE }), 'uploaded');
await each(gone, (key) => store.remove(key), 'removed');
console.log(`uploaded ${up.length}, removed ${gone.length}`);

// ── can a web page read it?
if (env.TOL_PUBLIC_BASE) {
	const base = env.TOL_PUBLIC_BASE.replace(/\/*$/, '/');
	const sample = [...local.keys()].find((key) => key.endsWith('atlas-0.webp')) ?? [...local.keys()][0];
	const res = await fetch(base + sample, { method: 'HEAD', headers: { Origin: 'https://example.org' } });
	const allow = res.headers.get('access-control-allow-origin');
	console.log(`${base}${sample}: HTTP ${res.status}, ${res.headers.get('content-type')}, readable from other sites: ${allow ? 'yes' : 'NO (run again with --cors)'}`);
	if (!res.ok || !allow) process.exit(1);
	console.log(`Build the site with PUBLIC_TOL_IMG_BASE=${base}tol/img/`);
}
