import { DATA, fetchBytes, type Meta } from './data';
import { packBorders, packCells } from './map-packing';

/** A short-lived worker does both CPU passes. A blocked module worker should
 * cost us some startup time, not prevent visitors from opening the map. */
export async function prepareMap(meta: Meta, colors: Uint8Array) {
	let worker: Worker | undefined;
	try {
		worker = new Worker(new URL('./map-worker.ts', import.meta.url), { type: 'module' });
	} catch {
		// Fall through to the synchronous implementation.
	}

	async function run<T>(bytes: Uint8Array, fallback: () => T): Promise<T> {
		const w = worker;
		if (w) {
			try {
				return await new Promise<T>((resolve, reject) => {
					w.onmessage = ({ data }) => resolve(data);
					w.onerror = (event) => { event.preventDefault(); reject(event); };
					w.onmessageerror = reject;
					w.postMessage({ meta, bytes });
				});
			} catch {
				w.terminate();
				worker = undefined;
			}
		}
		return fallback();
	}

	const cells = await run(colors, () => packCells(meta, colors));
	const outlines = fetchBytes(`${DATA}borders.bin.gz`)
		.catch(async () => {
			await new Promise((resolve) => setTimeout(resolve, 1500));
			return fetchBytes(`${DATA}borders.bin.gz`);
		})
		.then((bytes) => run(bytes, () => packBorders(meta, cells.grid, bytes)))
		.catch((err) => {
			console.warn('Map borders unavailable', err);
			return null;
		})
		.finally(() => worker?.terminate());
	return { ...cells, outlines };
}
