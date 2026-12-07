import { createHash, createHmac } from 'node:crypto';

// Cloudflare R2, spoken to through its S3-compatible API. Only reading and writing one object
// are needed, so the request signing (AWS Signature Version 4) is done here in a few lines
// rather than by taking on an SDK. Nothing here deletes: a file sent to R2 stays there.
//
// The access keys are secrets and live in the environment, never in this repository. No error
// raised here carries them.
const TIMEOUT_MS = 30_000;
const REQUIRED = ['FR_R2_ACCOUNT_ID', 'FR_R2_BUCKET', 'FR_R2_ACCESS_KEY_ID', 'FR_R2_SECRET_ACCESS_KEY'];

export const sha256 = content => createHash('sha256').update(content).digest('hex');
const hmac = (key, text) => createHmac('sha256', key).update(text).digest();

// FR_R2_OFF=1 keeps a test copy of the system, which reads the same .env, out of the real bucket.
export function r2Settings(env = process.env) {
  if (env.FR_R2_OFF === '1') return { configured: false, reason: 'FR_R2_OFF is set' };
  const value = key => (env[key] || '').trim();
  const missing = REQUIRED.filter(key => !value(key));
  if (missing.length) return { configured: false, partial: missing.some(key => key !== 'FR_R2_BUCKET') && Boolean(value('FR_R2_ACCESS_KEY_ID') || value('FR_R2_SECRET_ACCESS_KEY') || value('FR_R2_ACCOUNT_ID')), reason: `not set: ${missing.join(', ')}` };
  if (!/^[0-9a-f]{32}$/.test(value('FR_R2_ACCOUNT_ID'))) return { configured: false, partial: true, reason: 'FR_R2_ACCOUNT_ID must be the 32-character account ID' };
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(value('FR_R2_BUCKET'))) return { configured: false, partial: true, reason: 'FR_R2_BUCKET is not a valid bucket name' };
  return {
    configured: true, host: `${value('FR_R2_ACCOUNT_ID')}.r2.cloudflarestorage.com`, bucket: value('FR_R2_BUCKET'),
    accessKeyId: value('FR_R2_ACCESS_KEY_ID'), secretAccessKey: value('FR_R2_SECRET_ACCESS_KEY'),
  };
}

// The signed headers of one request. `path` must already be safe to appear in a URL unescaped.
export function sign({ method, host, path, payloadHash, accessKeyId, secretAccessKey, now = new Date(), region = 'auto' }) {
  const at = `${now.toISOString().slice(0, 19).replaceAll('-', '').replaceAll(':', '')}Z`;
  const scope = `${at.slice(0, 8)}/${region}/s3/aws4_request`;
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
  const canonical = [method, path, '', `host:${host}`, `x-amz-content-sha256:${payloadHash}`, `x-amz-date:${at}`, '', signedHeaders, payloadHash].join('\n');
  const key = [at.slice(0, 8), region, 's3', 'aws4_request'].reduce((k, part) => hmac(k, part), `AWS4${secretAccessKey}`);
  const signature = createHmac('sha256', key).update(['AWS4-HMAC-SHA256', at, scope, sha256(canonical)].join('\n')).digest('hex');
  return {
    'x-amz-date': at, 'x-amz-content-sha256': payloadHash,
    Authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

export function createR2(settings, { fetch: send = fetch } = {}) {
  async function call(method, key, body = null, contentType = '') {
    if (!/^[A-Za-z0-9/._-]+$/.test(key)) throw new Error(`Not a usable R2 object name: ${key}`);
    const path = `/${settings.bucket}/${key}`;
    const headers = { ...sign({ ...settings, method, path, payloadHash: sha256(body ?? '') }), ...(contentType ? { 'Content-Type': contentType } : {}) };
    const response = await send(`https://${settings.host}${path}`, { method, headers, ...(body ? { body } : {}), signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (response.ok) return response;
    const code = (await response.text()).match(/<Code>([A-Za-z]+)<\/Code>/)?.[1];
    throw new Error(`R2 refused to ${method === 'PUT' ? 'store' : 'return'} ${key}: ${response.status}${code ? ` ${code}` : ''}`);
  }
  const get = async key => Buffer.from(await (await call('GET', key)).arrayBuffer());
  return {
    get,
    // Stores the content, then reads it back: it counts as stored only once R2 returns the same bytes.
    async put(key, content, contentType = 'application/octet-stream') {
      const body = Buffer.from(content);
      const hash = sha256(body);
      await call('PUT', key, body, contentType);
      if (sha256(await get(key)) !== hash) throw new Error(`R2 returned different content for ${key}`);
      return hash;
    },
  };
}
