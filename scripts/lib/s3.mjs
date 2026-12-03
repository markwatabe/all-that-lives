// A minimal client for S3-compatible storage (AWS S3, Cloudflare R2, Backblaze
// B2, MinIO, …): list, put, delete, and set the cross-origin rule. It signs
// requests itself (AWS Signature Version 4), so uploading needs nothing
// installed beyond Node.

import { createHash, createHmac } from 'node:crypto';

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => createHmac('sha256', key).update(data).digest();
/** Percent-encoding as the signature wants it: everything but unreserved characters. */
const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());

/**
 * The Authorization header for one request.
 *
 * @param {object} req
 * @param {string} req.method
 * @param {string} req.path     absolute path, not yet encoded
 * @param {Record<string, string>} [req.query]
 * @param {Record<string, string>} req.headers  every header to be signed, including host,
 *                                              x-amz-date and x-amz-content-sha256
 * @param {{ accessKeyId: string, secretAccessKey: string, region: string }} creds
 */
export function authorization({ method, path, query = {}, headers }, creds) {
	const amzDate = headers['x-amz-date'];
	const day = amzDate.slice(0, 8);
	const names = Object.keys(headers).map((h) => h.toLowerCase()).sort();
	const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim().replace(/\s+/g, ' ')]));
	const canonical = [
		method,
		path.split('/').map(enc).join('/'),
		Object.keys(query).sort().map((k) => `${enc(k)}=${enc(query[k])}`).join('&'),
		names.map((h) => `${h}:${lower[h]}\n`).join(''),
		names.join(';'),
		lower['x-amz-content-sha256'],
	].join('\n');
	const scope = `${day}/${creds.region}/s3/aws4_request`;
	const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
	const key = hmac(hmac(hmac(hmac('AWS4' + creds.secretAccessKey, day), creds.region), 's3'), 'aws4_request');
	const signature = createHmac('sha256', key).update(toSign).digest('hex');
	return `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${scope},SignedHeaders=${names.join(';')},Signature=${signature}`;
}

const unescapeXml = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

/**
 * @param {object} cfg
 * @param {string} cfg.bucket
 * @param {string} [cfg.endpoint]  the store's S3 address; AWS itself when left out
 * @param {string} [cfg.region]
 * @param {string} cfg.accessKeyId
 * @param {string} cfg.secretAccessKey
 */
export function s3Client(cfg) {
	const region = cfg.region || (cfg.endpoint ? 'auto' : 'us-east-1');
	const base = new URL(cfg.endpoint || `https://s3.${region}.amazonaws.com`);
	const prefix = base.pathname.replace(/\/$/, '');
	const creds = { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey, region };

	/** @param {{ method: string, key?: string, query?: Record<string, string>, body?: Buffer, headers?: Record<string, string> }} req */
	async function request({ method, key = '', query = {}, body, headers = {} }) {
		const path = `${prefix}/${cfg.bucket}${key ? '/' + key : ''}`;
		const payload = body ?? Buffer.alloc(0);
		const signed = {
			...headers,
			host: base.host,
			'x-amz-content-sha256': sha256(payload),
			'x-amz-date': new Date().toISOString().replace(/[-:]|\.\d{3}/g, ''),
		};
		const qs = Object.keys(query).sort().map((k) => `${enc(k)}=${enc(query[k])}`).join('&');
		const url = `${base.protocol}//${base.host}${path.split('/').map(enc).join('/')}${qs ? '?' + qs : ''}`;
		const { host, ...sent } = signed;
		let last;
		for (let attempt = 0; attempt < 4; attempt++) {
			try {
				const res = await fetch(url, { method, body: body ? payload : undefined, headers: { ...sent, authorization: authorization({ method, path, query, headers: signed }, creds) } });
				if (res.status < 500 && res.status !== 429) return res;
				last = new Error(`HTTP ${res.status} from the store`);
			} catch (err) {
				last = err;
			}
			await new Promise((r) => setTimeout(r, 600 * 2 ** attempt));
		}
		throw last;
	}

	const fail = async (res, what) => {
		const text = await res.text();
		const code = /<Code>([^<]*)<\/Code>/.exec(text)?.[1];
		const message = /<Message>([^<]*)<\/Message>/.exec(text)?.[1];
		return new Error(`${what}: HTTP ${res.status}${code ? ` ${code}` : ''}${message ? ` (${unescapeXml(message)})` : ''}`);
	};

	return {
		/** Every object under a prefix: key, size and ETag (the MD5 of the contents, for objects put in one piece). */
		async list(under) {
			const out = [];
			let token;
			do {
				const res = await request({ method: 'GET', query: { 'list-type': '2', prefix: under, ...(token ? { 'continuation-token': token } : {}) } });
				if (!res.ok) throw await fail(res, 'Listing the bucket');
				const xml = await res.text();
				for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
					out.push({
						key: unescapeXml(/<Key>([\s\S]*?)<\/Key>/.exec(m[1])[1]),
						size: Number(/<Size>(\d+)<\/Size>/.exec(m[1])[1]),
						etag: unescapeXml(/<ETag>([\s\S]*?)<\/ETag>/.exec(m[1])?.[1] ?? '').replaceAll('"', ''),
					});
				}
				token = /<IsTruncated>true<\/IsTruncated>/.test(xml) ? unescapeXml(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml)[1]) : undefined;
			} while (token);
			return out;
		},
		async put(key, body, { contentType, cacheControl }) {
			const res = await request({ method: 'PUT', key, body, headers: { 'content-type': contentType, 'cache-control': cacheControl } });
			if (!res.ok) throw await fail(res, `Uploading ${key}`);
			await res.arrayBuffer();
		},
		async remove(key) {
			const res = await request({ method: 'DELETE', key });
			if (!res.ok && res.status !== 404) throw await fail(res, `Removing ${key}`);
			await res.arrayBuffer();
		},
		/** Lets web pages on any site read the bucket's objects. */
		async allowBrowsers() {
			const body = Buffer.from(
				'<CORSConfiguration><CORSRule><AllowedOrigin>*</AllowedOrigin><AllowedMethod>GET</AllowedMethod><AllowedMethod>HEAD</AllowedMethod><AllowedHeader>*</AllowedHeader><MaxAgeSeconds>86400</MaxAgeSeconds></CORSRule></CORSConfiguration>',
			);
			const res = await request({ method: 'PUT', query: { cors: '' }, body, headers: { 'content-md5': createHash('md5').update(body).digest('base64'), 'content-type': 'application/xml' } });
			if (!res.ok) throw await fail(res, 'Setting the cross-origin rule');
			await res.arrayBuffer();
		},
	};
}
