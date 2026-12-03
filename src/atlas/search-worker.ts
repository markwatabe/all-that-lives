// Web Worker for open-vocabulary CLIP text query encoding in the browser.
// Uses the exact same Xenova/clip-vit-base-patch16 model (q8) as offline
// image embedding generation so live query vectors align with baked vectors.

import { AutoTokenizer, CLIPTextModelWithProjection, env } from '@huggingface/transformers';

env.allowLocalModels = false;

const MODEL_ID = 'Xenova/clip-vit-base-patch16';

let readyPromise: Promise<{
	tokenizer: Awaited<ReturnType<typeof AutoTokenizer.from_pretrained>>;
	model: Awaited<ReturnType<typeof CLIPTextModelWithProjection.from_pretrained>>;
}> | null = null;

function l2norm(arr: ArrayLike<number>): Float32Array {
	const n = arr.length;
	let ss = 0;
	for (let i = 0; i < n; i++) ss += arr[i] * arr[i];
	const inv = 1 / (Math.sqrt(ss) || 1);
	const out = new Float32Array(n);
	for (let i = 0; i < n; i++) out[i] = arr[i] * inv;
	return out;
}

async function getModel() {
	if (!readyPromise) {
		readyPromise = (async () => {
			self.postMessage({ status: 'loading', message: 'Loading visual search model…' });
			const [tokenizer, model] = await Promise.all([
				AutoTokenizer.from_pretrained(MODEL_ID),
				CLIPTextModelWithProjection.from_pretrained(MODEL_ID, {
					dtype: 'q8',
					progress_callback: (p: { status?: string; progress?: number; file?: string }) => {
						if (p.status === 'progress' && typeof p.progress === 'number') {
							self.postMessage({ status: 'progress', progress: p.progress, file: p.file });
						}
					},
				}),
			]);
			return { tokenizer, model };
		})().catch((err) => {
			readyPromise = null;
			throw err;
		});
	}
	return readyPromise;
}

self.addEventListener('message', async (event: MessageEvent<{ id: number; query: string }>) => {
	const { id, query } = event.data;
	try {
		const { tokenizer, model } = await getModel();
		const prompts = [
			`a photograph clearly showing ${query}`,
			'a nature photograph of an organism',
		];
		const inputs = tokenizer(prompts, { padding: true, truncation: true });
		const output = await (model as unknown as (inp: unknown) => Promise<{ text_embeds: { data: Float32Array; dims: number[] } }>)(inputs);
		const dim = output.text_embeds.dims[1] || 512;
		const posVec = l2norm(output.text_embeds.data.subarray(0, dim));
		const negVec = l2norm(output.text_embeds.data.subarray(dim, dim * 2));
		self.postMessage({ id, status: 'ready', posVec, negVec }, { transfer: [posVec.buffer, negVec.buffer] });
	} catch (err) {
		self.postMessage({ id, status: 'error', error: err instanceof Error ? err.message : String(err) });
	}
});
