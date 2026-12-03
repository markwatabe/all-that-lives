// @ts-check

import { createReadStream, statSync } from 'node:fs';
import { join, normalize } from 'node:path';
import { defineConfig } from 'astro/config';

/**
 * Photos for All Living Things are not part of the site: they live in a
 * storage bucket (see scripts/README.md), and PUBLIC_TOL_IMG_BASE tells the
 * page where. Without that setting the page asks for them at /tol/img/, which
 * this plugin answers from the pipeline's local copy of the bucket, so that
 * `astro dev` needs no bucket at all. (`astro preview` does not run plugins: it
 * shows photos only when the build was pointed at a bucket.)
 *
 * @returns {import('vite').Plugin}
 */
function atlasPhotosFromDisk() {
	const dir = new URL('./scripts/bucket/tol/img/', import.meta.url).pathname;
	/** @type {import('vite').Connect.NextHandleFunction} */
	const serve = (req, res, next) => {
		const path = normalize(decodeURIComponent((req.url || '').split('?')[0]));
		const file = join(dir, path);
		if (!file.startsWith(dir) || !path.endsWith('.webp')) return next();
		try {
			const { size, mtime } = statSync(file);
			res.writeHead(200, {
				'Content-Type': 'image/webp',
				'Content-Length': size,
				'Last-Modified': mtime.toUTCString(),
				'Cache-Control': 'no-cache',
				// as the bucket does: the page loads photos into WebGL, which needs this when they come from elsewhere
				'Access-Control-Allow-Origin': '*',
			});
			createReadStream(file).pipe(res);
		} catch {
			next();
		}
	};
	return {
		name: 'atlas-photos-from-disk',
		configureServer: (server) => void server.middlewares.use('/tol/img', serve),
	};
}

// https://astro.build/config
export default defineConfig({
	...(process.env.PUBLIC_SITE_URL ? { site: process.env.PUBLIC_SITE_URL } : {}),
	vite: {
		plugins: [atlasPhotosFromDisk()],
		worker: { format: 'es' },
		optimizeDeps: { include: ['@huggingface/transformers'] },
	},
});
