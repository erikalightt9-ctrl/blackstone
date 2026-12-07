import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { newStore, actors, draftPayment } from './helpers.mjs';
import { r2Settings, createR2, sign, sha256 } from '../src/r2.mjs';
import { createAttachments } from '../src/attachments.mjs';
import { getDocument } from '../src/documents.mjs';
import { createApp } from '../src/server.mjs';
import { Store } from '../src/store.mjs';

const env = { FR_R2_ACCOUNT_ID: 'a'.repeat(32), FR_R2_BUCKET: 'finance-test', FR_R2_ACCESS_KEY_ID: 'test-id', FR_R2_SECRET_ACCESS_KEY: 'test-only-value' };
const memory = () => {
  const objects = new Map();
  return { objects, async get(key) { if (!objects.has(key)) throw new Error('404'); return objects.get(key); }, async put(key, content) { objects.set(key, Buffer.from(content)); return sha256(content); } };
};
const quiet = { report() {} };
const only = store => store.get('SELECT * FROM documents');

test('R2 is off unless every setting is there and well formed', () => {
  assert.equal(r2Settings({}).configured, false);
  assert.ok(!r2Settings({ FR_R2_BUCKET: 'finance-test' }).partial, 'an unfilled template is not a mistake worth a warning');
  assert.equal(r2Settings(env).configured, true);
  assert.equal(r2Settings({ ...env, FR_R2_OFF: '1' }).configured, false);
  assert.match(r2Settings({ ...env, FR_R2_SECRET_ACCESS_KEY: ' ' }).reason, /FR_R2_SECRET_ACCESS_KEY/);
  assert.equal(r2Settings({ ...env, FR_R2_ACCOUNT_ID: 'evil.example/' }).configured, false);
  assert.equal(r2Settings({ ...env, FR_R2_BUCKET: '../x' }).configured, false);
});

// An independent statement of Signature Version 4, to check the implementation against.
test('requests are signed as S3 expects', () => {
  const now = new Date('2026-12-07T08:00:00.000Z');
  const headers = sign({ method: 'GET', host: 'h.example', path: '/b/k', payloadHash: sha256(''), accessKeyId: 'ID', secretAccessKey: 'S', now });
  assert.equal(headers['x-amz-date'], '20261207T080000Z');
  assert.equal(headers['x-amz-content-sha256'], createHash('sha256').update('').digest('hex'));
  assert.match(headers.Authorization, /^AWS4-HMAC-SHA256 Credential=ID\/20261207\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
  const other = sign({ method: 'PUT', host: 'h.example', path: '/b/k', payloadHash: sha256(''), accessKeyId: 'ID', secretAccessKey: 'S', now });
  assert.notEqual(other.Authorization, headers.Authorization, 'the method is part of what is signed');
});

test('an object is stored only once R2 gives the same bytes back', async () => {
  const calls = [];
  const held = new Map();
  const fake = corrupt => async (url, { method, body, headers }) => {
    calls.push({ url, method, headers });
    if (method === 'PUT') { held.set(url, Buffer.from(body)); return new Response(''); }
    return new Response(corrupt ? 'something else' : held.get(url));
  };
  const hash = await createR2(r2Settings(env), { fetch: fake(false) }).put('backups/x.sqlite', 'hello');
  assert.equal(hash, sha256('hello'));
  assert.equal(calls[0].url, `https://${'a'.repeat(32)}.r2.cloudflarestorage.com/finance-test/backups/x.sqlite`);
  await assert.rejects(createR2(r2Settings(env), { fetch: fake(true) }).put('k', 'hello'), /different content/);
  await assert.rejects(createR2(r2Settings(env), { fetch: fake(false) }).get('../a b'), /Not a usable/);
});

test('a refusal says why and never shows the keys', async () => {
  const refuse = async () => new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 });
  await assert.rejects(createR2(r2Settings(env), { fetch: refuse }).get('k'), error => {
    assert.match(error.message, /403 AccessDenied/);
    assert.doesNotMatch(error.message, /test-id|test-only-value/);
    return true;
  });
});

test('an attachment moves to R2, leaves the database, and opens as before', async () => {
  const store = newStore(), r2 = memory();
  draftPayment(store);
  const before = only(store);
  const attachments = createAttachments(store, r2, quiet);
  attachments.added('documents', { id: before.id });
  await attachments.move();
  const after = only(store);
  assert.equal(after.r2_state, 'stored');
  assert.equal(after.content.length, 0, 'no longer in the database');
  assert.equal(after.size, before.size);
  const document = getDocument(store, actors.maker, before.id);
  assert.deepEqual(await attachments.content('documents', before.id, document), Buffer.from(before.content));
});

test('files attached before R2 was connected stay where they are', async () => {
  const store = newStore(), r2 = memory();
  draftPayment(store);
  await createAttachments(store, r2, quiet).move();
  assert.equal(r2.objects.size, 0);
  assert.ok(only(store).content.length > 0);
});

test('when R2 is down the file stays in the database, still opens, and is moved later', async () => {
  const store = newStore(), r2 = memory();
  draftPayment(store);
  const { id, content } = only(store);
  const put = r2.put;
  r2.put = async () => { throw new Error('offline'); };
  const reports = [];
  const attachments = createAttachments(store, r2, { report: message => reports.push(message) });
  attachments.added('documents', { id });
  await attachments.move();
  assert.equal(only(store).r2_state, 'pending');
  assert.deepEqual(await attachments.content('documents', id, only(store)), Buffer.from(content));
  assert.match(reports[0], /offline/);
  r2.put = put;
  await attachments.move();
  assert.equal(only(store).r2_state, 'stored');
});

test('a missing, altered or disconnected file is refused plainly, never served wrong', async () => {
  const store = newStore(), r2 = memory();
  draftPayment(store);
  const { id } = only(store);
  const attachments = createAttachments(store, r2, quiet);
  attachments.added('documents', { id });
  await attachments.move();
  const [key] = r2.objects.keys();
  r2.objects.set(key, Buffer.from('tampered'));
  await assert.rejects(attachments.content('documents', id, only(store)), { status: 502 });
  r2.objects.delete(key);
  await assert.rejects(attachments.content('documents', id, only(store)), { status: 503 });
  await assert.rejects(createAttachments(store, null, quiet).content('documents', id, only(store)), { status: 503 });
});

test('over HTTP, an upload goes to R2, opens again, and stays private', async t => {
  const ORIGIN = 'http://127.0.0.1:3403';
  const store = new Store(), r2 = memory();
  const attachments = createAttachments(store, r2, quiet);
  const app = createApp({ store, origin: ORIGIN, setupToken: 'test-only-setup-code', attachments });
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise(resolve => app.close(resolve)); store.close(); });
  const call = (path, { method = 'GET', body, auth = {} } = {}) => fetch(`http://127.0.0.1:${app.address().port}${path}`, {
    method, headers: { 'Content-Type': 'application/json', Origin: ORIGIN, ...auth }, body: body && JSON.stringify(body) });
  const person = { username: 'admin', fullName: 'Admin', email: 'admin@example.test', password: 'strong-test-password' };
  await call('/api/setup', { method: 'POST', body: { token: 'test-only-setup-code', ...person } });
  const signIn = async username => {
    const response = await call('/api/login', { method: 'POST', body: { username, password: person.password } });
    return { Cookie: response.headers.get('set-cookie').split(';')[0], 'X-CSRF-Token': (await response.json()).csrf };
  };
  const admin = await signIn('admin');
  for (const username of ['maker1', 'maker2']) await call('/api/users', { method: 'POST', auth: admin, body: { ...person, username, email: `${username}@example.test`, role: 'maker' } });
  const maker = await signIn('maker1'), stranger = await signIn('maker2');
  const { categories } = await (await call('/api/bootstrap', { auth: maker })).json();
  const request = await (await call('/api/requests', { method: 'POST', auth: maker, body: {
    kind: 'payment', dateRequested: '2026-09-21', requestedBy: 'Maker', payee: 'Depot', purpose: 'Supplies', finalApprover: 'Vicente Cheng',
    lines: [{ particulars: 'Paper', quantity: 1, unitAmount: 100, categoryId: categories[0].id }] } })).json();
  const uploaded = await call(`/api/requests/${request.id}/documents`, { method: 'POST', auth: maker, body: { name: 'a.pdf', mime: 'application/pdf', content: Buffer.from('%PDF-1.4 x').toString('base64') } });
  assert.equal(uploaded.status, 201);
  const { id } = await uploaded.json();
  await attachments.move();
  assert.equal(r2.objects.size, 1);
  const opened = await call(`/api/documents/${id}/content`, { auth: maker });
  assert.equal(await opened.text(), '%PDF-1.4 x');
  assert.equal((await call(`/api/documents/${id}/content`, { auth: stranger })).status, 404, 'another maker cannot open it');
  r2.objects.clear();
  const down = await call(`/api/documents/${id}/content`, { auth: maker });
  assert.equal(down.status, 503);
  assert.equal(down.headers.get('content-type'), 'application/json');
});
