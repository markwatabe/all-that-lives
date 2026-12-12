import { defineConfig } from '@playwright/test';

const baseURL = 'http://127.0.0.1:4389';
export default defineConfig({
	testDir: './tests',
	workers: 1,
	use: {
		baseURL,
		channel: process.env.CHROME_CHANNEL,
		launchOptions: { args: ['--enable-unsafe-swiftshader'] },
	},
	webServer: {
		command: 'PUBLIC_TOL_IMG_BASE=/tol/img/ astro build --outDir .astro/browser-tests && astro preview --outDir .astro/browser-tests --host 127.0.0.1 --port 4389',
		url: baseURL,
	},
});
