import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.mjs';
import { Store } from '../src/store.mjs';

const ORIGIN = 'http://127.0.0.1:3403';

async function serve(t) {
  const store = new Store();
  const app = createApp({ store, origin: ORIGIN, setupToken: 'test-only-setup-code' });
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise(resolve => app.close(resolve)); store.close(); });
  const base = `http://127.0.0.1:${app.address().port}`;
  const raw = (path, { method = 'GET', body, cookie = '', csrf = '', origin = ORIGIN } = {}) =>
    fetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie, 'X-CSRF-Token': csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { store, raw };
}
async function account({ raw }, { username, fullName, role, password = 'strong-test-password' }, admin) {
  if (admin) {
    const created = await raw('/api/users', { method: 'POST', body: { username, fullName, email: `${username}@example.test`, role, password }, ...admin.auth });
    assert.equal(created.status, 201, `creating ${username}`);
  }
  const response = await raw('/api/login', { method: 'POST', body: { username, password } });
  assert.equal(response.status, 200, `signing in ${username}`);
  const data = await response.json();
  return { user: data.user, auth: { cookie: response.headers.get('set-cookie').split(';')[0], csrf: data.csrf } };
}
const json = async response => ({ status: response.status, body: await response.json() });

test('setup, sign-in, CSRF, origin and session revocation', async t => {
  const server = await serve(t);
  const { raw } = server;
  assert.equal((await raw('/api/bootstrap')).status, 401);
  assert.equal((await json(await raw('/api/session'))).body.setup, true);
  assert.equal((await raw('/api/setup', { method: 'POST', body: { token: 'wrong', username: 'admin', fullName: 'Admin', email: 'admin@example.test', password: 'strong-test-password' } })).status, 403);
  assert.equal((await raw('/api/setup', { method: 'POST', body: { token: 'test-only-setup-code', username: 'admin', fullName: 'System Administrator', email: 'admin@example.test', password: 'strong-test-password' } })).status, 201);
  assert.equal((await raw('/api/setup', { method: 'POST', body: { token: 'test-only-setup-code', username: 'admin2', fullName: 'Another', email: 'admin2@example.test', password: 'strong-test-password' } })).status, 409);
  const admin = await account(server, { username: 'admin' });
  assert.equal((await json(await raw('/api/session', admin.auth))).body.setup, false);
  assert.equal((await raw('/api/categories', { method: 'POST', body: { code: 'X', name: 'X' }, cookie: admin.auth.cookie })).status, 403, 'missing CSRF token');
  assert.equal((await raw('/api/categories', { method: 'POST', body: { code: 'X', name: 'X' }, ...admin.auth, origin: 'https://attacker.example' })).status, 403, 'cross-origin');
  assert.equal((await raw('/api/logout', { method: 'POST', ...admin.auth })).status, 200);
  assert.equal((await raw('/api/bootstrap', admin.auth)).status, 401, 'the session is revoked');
});

test('the static application and its assets are served', async t => {
  const { raw } = await serve(t);
  for (const asset of ['/', '/app.js', '/requests.js', '/pettycash.js', '/bank.js', '/reports.js', '/style.css', '/brand/logo.png', '/brand/mascot.png']) {
    assert.equal((await raw(asset)).status, 200, asset);
  }
  assert.equal((await raw('/../src/store.mjs')).status, 404);
  assert.equal((await raw('/api/nope', { cookie: '' })).status, 401);
});

test('a complete payment request travels the whole API, including both PDF copies', async t => {
  const server = await serve(t);
  const { raw } = server;
  await raw('/api/setup', { method: 'POST', body: { token: 'test-only-setup-code', username: 'admin', fullName: 'System Administrator', email: 'admin@example.test', password: 'strong-test-password' } });
  const admin = await account(server, { username: 'admin' });
  const maker = await account(server, { username: 'maker1', fullName: 'Ana Maker', email: 'maker1@example.test', role: 'maker' }, admin);
  const approver = await account(server, { username: 'approver1', fullName: 'Carla Approver', email: 'approver1@example.test', role: 'approver' }, admin);
  const releaser = await account(server, { username: 'releaser1', fullName: 'Dina Releaser', email: 'releaser1@example.test', role: 'approver' }, admin);
  const signatory = await account(server, { username: 'signatory1', fullName: 'Gina Signatory', role: 'signatory' }, admin);

  const bootstrap = (await json(await raw('/api/bootstrap', maker.auth))).body;
  assert.equal(bootstrap.config.defaultFinalApprover, 'Demry Cheng');
  assert.equal(bootstrap.canPrintAccountingCopy, false, 'a maker does not get the internal copy');
  const supplies = bootstrap.categories.find(c => c.code === 'OFFICE-SUPPLIES');

  const created = await json(await raw('/api/requests', { method: 'POST', ...maker.auth, body: {
    kind: 'payment', dateRequested: '2026-09-21', requestedBy: 'Ana Maker', payee: 'Metro Office Depot',
    purpose: 'Monthly office supplies', finalApprover: 'Vicente Cheng', paymentMethod: 'Check', dueDate: '2026-09-30', paymentDate: '2026-09-28',
    lines: [{ particulars: 'Bond paper', quantity: 5, unitAmount: 100, categoryId: supplies.id }],
  } }));
  assert.equal(created.status, 201);
  const id = created.body.id;
  const invoice = { name: 'invoice.pdf', mime: 'application/pdf', content: Buffer.from('%PDF-1.4 invoice').toString('base64') };
  assert.equal((await raw(`/api/requests/${id}/documents`, { method: 'POST', ...maker.auth, body: invoice })).status, 201);
  assert.equal(created.body.number, 'PR-2026-000001');
  assert.equal(created.body.total, 500);

  assert.equal((await raw(`/api/requests/${id}/approve`, { method: 'POST', ...maker.auth, body: {} })).status, 403);
  assert.equal((await raw(`/api/requests/${id}/submit`, { method: 'POST', ...maker.auth, body: {} })).status, 200);
  assert.equal((await raw(`/api/requests/${id}/submit`, { method: 'POST', ...maker.auth, body: {} })).status, 409, 'the workflow refuses a repeat');
  assert.equal((await raw(`/api/requests/${id}/approve`, { method: 'POST', ...approver.auth, body: { remarks: 'Verified' } })).status, 403, 'a releaser cannot approve');
  assert.equal((await raw(`/api/requests/${id}/approve`, { method: 'POST', ...admin.auth, body: {} })).status, 403, 'nor can the administrator');
  assert.equal((await raw(`/api/requests/${id}/approve`, { method: 'POST', ...signatory.auth, body: { remarks: 'Verified' } })).status, 200);
  assert.equal((await raw(`/api/requests/${id}/record-payment`, { method: 'POST', ...approver.auth, body: {} })).status, 404, 'the separate record-payment step is gone');

  const releaseBody = { method: 'Check', signedBy: 'Vicente Cheng', dateSigned: '2026-09-21', bank: 'BDO', checkNumber: '0012345', checkDate: '2026-09-22', amount: 500, payee: 'Metro Office Depot', datePrepared: '2026-09-22', dateReleased: '2026-09-23', receivedBy: 'Supplier courier', remarks: '' };
  assert.equal((await raw(`/api/requests/${id}/release`, { method: 'POST', ...maker.auth, body: releaseBody })).status, 403, 'a maker cannot release');
  const released = await json(await raw(`/api/requests/${id}/release`, { method: 'POST', ...releaser.auth, body: releaseBody }));
  assert.equal(released.body.status, 'paid');
  assert.deepEqual(released.body.history.map(h => h.action), ['create', 'attach', 'submit', 'approve', 'release']);

  const makerView = (await json(await raw(`/api/requests/${id}`, maker.auth))).body;
  assert.equal(makerView.payment.checkNumber, '0012345', 'the maker can confirm the check details');

  const standard = await raw(`/api/requests/${id}/pdf`, maker.auth);
  assert.equal(standard.status, 200);
  assert.equal(standard.headers.get('content-type'), 'application/pdf');
  assert.equal(Buffer.from(await standard.arrayBuffer()).subarray(0, 5).toString(), '%PDF-');
  assert.equal((await raw(`/api/requests/${id}/pdf?copy=accounting`, maker.auth)).status, 403, 'the accounting copy is restricted');
  assert.equal((await raw(`/api/requests/${id}/pdf?copy=accounting`, releaser.auth)).status, 200);

  const dashboard = (await json(await raw('/api/dashboard', admin.auth))).body;
  assert.equal(dashboard.payment.count.paid, 1);
  assert.equal(dashboard.payment.amount.paid, 500);
});

test('the petty cash fund, ledger and replenishment run over HTTP', async t => {
  const server = await serve(t);
  const { raw } = server;
  await raw('/api/setup', { method: 'POST', body: { token: 'test-only-setup-code', username: 'admin', fullName: 'System Administrator', email: 'admin@example.test', password: 'strong-test-password' } });
  const admin = await account(server, { username: 'admin' });
  const maker = await account(server, { username: 'maker1', fullName: 'Ana Maker', email: 'maker1@example.test', role: 'maker' }, admin);
  const approver = await account(server, { username: 'approver1', fullName: 'Carla Approver', email: 'approver1@example.test', role: 'approver' }, admin);
  const releaser = await account(server, { username: 'releaser1', fullName: 'Dina Releaser', email: 'releaser1@example.test', role: 'approver' }, admin);
  const signatory = await account(server, { username: 'signatory1', fullName: 'Gina Signatory', role: 'signatory' }, admin);
  const categories = (await json(await raw('/api/categories', maker.auth))).body;
  const transport = categories.find(c => c.code === 'TRANSPORTATION');

  assert.equal((await raw('/api/petty-cash/open', { method: 'POST', ...maker.auth, body: { entryDate: '2026-09-01', amount: 50000 } })).status, 403);
  assert.equal((await raw('/api/petty-cash/open', { method: 'POST', ...admin.auth, body: { entryDate: '2026-09-01', amount: 50000, remarks: 'Opening fund' } })).status, 201);

  const request = (await json(await raw('/api/requests', { method: 'POST', ...maker.auth, body: {
    kind: 'petty_cash', dateRequested: '2026-09-21', requestedBy: 'Ana Maker', payee: '', purpose: 'Taxi fares',
    finalApprover: 'Demry Cheng', lines: [{ particulars: 'Taxi fare', quantity: 1, unitAmount: 3500, categoryId: transport.id }],
  } }))).body;
  assert.equal(request.number, 'PCR-2026-000001');
  await raw(`/api/requests/${request.id}/submit`, { method: 'POST', ...maker.auth, body: {} });
  await raw(`/api/requests/${request.id}/approve`, { method: 'POST', ...signatory.auth, body: {} });
  assert.equal((await json(await raw('/api/petty-cash', admin.auth))).body.balance, 50000, 'approval alone moves no cash');
  const disbursed = await json(await raw(`/api/requests/${request.id}/disburse`, { method: 'POST', ...releaser.auth, body: { entryDate: '2026-09-21', receivedBy: 'Ana Maker', remarks: '' } }));
  assert.equal(disbursed.body.status, 'disbursed');
  const fund = (await json(await raw('/api/petty-cash', admin.auth))).body;
  assert.equal(fund.balance, 46500);
  assert.equal(fund.entries[0].out, 3500);

  const replenishment = (await json(await raw('/api/replenishments', { method: 'POST', ...releaser.auth, body: { entryDate: '2026-09-30', amount: 3500, source: 'BDO', remarks: '' } }))).body;
  assert.equal((await raw(`/api/replenishments/${replenishment.id}/fund`, { method: 'POST', ...releaser.auth, body: { entryDate: '2026-09-30', remarks: '' } })).status, 409);
  await raw(`/api/replenishments/${replenishment.id}/approve`, { method: 'POST', ...approver.auth, body: {} });
  await raw(`/api/replenishments/${replenishment.id}/fund`, { method: 'POST', ...releaser.auth, body: { entryDate: '2026-09-30', remarks: 'Cash received' } });
  assert.equal((await json(await raw('/api/petty-cash', admin.auth))).body.balance, 50000);
});

test('reports render as JSON and download as CSV', async t => {
  const server = await serve(t);
  const { raw } = server;
  await raw('/api/setup', { method: 'POST', body: { token: 'test-only-setup-code', username: 'admin', fullName: 'System Administrator', email: 'admin@example.test', password: 'strong-test-password' } });
  const admin = await account(server, { username: 'admin' });
  const maker = await account(server, { username: 'maker1', fullName: 'Ana Maker', email: 'maker1@example.test', role: 'maker' }, admin);
  const categories = (await json(await raw('/api/categories', maker.auth))).body;
  await raw('/api/requests', { method: 'POST', ...maker.auth, body: {
    kind: 'payment', dateRequested: '2026-09-21', requestedBy: 'Ana Maker', payee: 'Supplier', purpose: 'Supplies',
    finalApprover: 'Vicente Cheng', lines: [{ particulars: 'Paper', quantity: 2, unitAmount: 250, categoryId: categories[0].id }],
  } });
  const report = (await json(await raw('/api/reports/payment-register', admin.auth))).body;
  assert.equal(report.title, 'Payment Request Register');
  assert.equal(report.rows.length, 1);
  assert.equal(report.totals.amount, 500);
  const csv = await raw('/api/reports/payment-register.csv', admin.auth);
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get('content-disposition'), /payment-register\.csv/);
  const text = await csv.text();
  assert.match(text, /Reference No\./);
  assert.match(text, /PR-2026-000001/);
  assert.equal((await raw('/api/reports/not-a-report', admin.auth)).status, 404);
});

test('configuration changes are validated and applied', async t => {
  const server = await serve(t);
  const { raw } = server;
  await raw('/api/setup', { method: 'POST', body: { token: 'test-only-setup-code', username: 'admin', fullName: 'System Administrator', email: 'admin@example.test', password: 'strong-test-password' } });
  const admin = await account(server, { username: 'admin' });
  const maker = await account(server, { username: 'maker1', fullName: 'Ana Maker', email: 'maker1@example.test', role: 'maker' }, admin);
  assert.equal((await raw('/api/config', { method: 'POST', ...maker.auth, body: { companyName: 'Hacked Inc.' } })).status, 403);
  assert.equal((await raw('/api/config', { method: 'POST', ...admin.auth, body: { paymentNumberFormat: 'PR-2026' } })).status, 400);
  assert.equal((await raw('/api/config', { method: 'POST', ...admin.auth, body: { defaultFinalApprover: 'NOBODY' } })).status, 400);
  const updated = await json(await raw('/api/config', { method: 'POST', ...admin.auth, body: {
    companyName: 'BLACK STONE MINERAL RESOURCES INC', defaultFinalApprover: 'Demry Cheng', paymentNumberFormat: 'PV-{YYYY}-{SEQ:5}',
  } }));
  assert.equal(updated.body.defaultFinalApprover, 'Demry Cheng');
  const categories = (await json(await raw('/api/categories', maker.auth))).body;
  const created = await json(await raw('/api/requests', { method: 'POST', ...maker.auth, body: {
    kind: 'payment', dateRequested: '2026-09-21', requestedBy: 'Ana', payee: '', purpose: '',
    finalApprover: 'Demry Cheng', lines: [{ particulars: 'Paper', quantity: 1, unitAmount: 10, categoryId: categories[0].id }],
  } }));
  assert.equal(created.body.number, 'PV-2026-00001', 'the new numbering format takes effect immediately');
});

test('a maker only ever sees their own requests through the list and dashboard', async t => {
  const server = await serve(t);
  const { raw } = server;
  await raw('/api/setup', { method: 'POST', body: { token: 'test-only-setup-code', username: 'admin', fullName: 'System Administrator', email: 'admin@example.test', password: 'strong-test-password' } });
  const admin = await account(server, { username: 'admin' });
  const maker = await account(server, { username: 'maker1', fullName: 'Ana Maker', email: 'maker1@example.test', role: 'maker' }, admin);
  const other = await account(server, { username: 'maker2', fullName: 'Ben Maker', email: 'maker2@example.test', role: 'maker' }, admin);
  const categories = (await json(await raw('/api/categories', maker.auth))).body;
  const body = kind => ({ kind, dateRequested: '2026-09-21', requestedBy: 'x', payee: '', purpose: '', finalApprover: 'Vicente Cheng', lines: [{ particulars: 'Item', quantity: 1, unitAmount: 100, categoryId: categories[0].id }] });
  const mine = (await json(await raw('/api/requests', { method: 'POST', ...maker.auth, body: body('payment') }))).body;
  await raw('/api/requests', { method: 'POST', ...other.auth, body: body('payment') });
  assert.equal((await json(await raw('/api/requests', maker.auth))).body.total, 1);
  assert.equal((await json(await raw('/api/requests', admin.auth))).body.total, 2);
  assert.equal((await json(await raw('/api/dashboard', maker.auth))).body.payment.count.draft, 1);
  assert.equal((await raw(`/api/requests/${mine.id}`, other.auth)).status, 404);
  assert.equal((await raw(`/api/requests/${mine.id}/pdf`, other.auth)).status, 404);
});

test('rate limiting stops repeated bad passwords on one account', async t => {
  const server = await serve(t);
  const { raw } = server;
  await raw('/api/setup', { method: 'POST', body: { token: 'test-only-setup-code', username: 'admin', fullName: 'System Administrator', email: 'admin@example.test', password: 'strong-test-password' } });
  let blocked = false;
  for (let attempt = 0; attempt < 12; attempt++) {
    const response = await raw('/api/login', { method: 'POST', body: { username: 'admin', password: 'wrong-password-here' } });
    if (response.status === 429) { blocked = true; break; }
    assert.equal(response.status, 401);
  }
  assert.ok(blocked, 'the account is locked out before a twelfth guess');
});

test('a bill travels the payables API: record, attach, pay down, list, report and alert', async t => {
  const server = await serve(t);
  const { raw, store } = server;
  await raw('/api/setup', { method: 'POST', body: { token: 'test-only-setup-code', username: 'admin', fullName: 'System Administrator', email: 'admin@example.test', password: 'strong-test-password' } });
  const admin = await account(server, { username: 'admin' });
  const maker = await account(server, { username: 'maker1', fullName: 'Ana Maker', role: 'maker' }, admin);
  const requester = await account(server, { username: 'req1', fullName: 'Fay Requester', role: 'requester' }, admin);
  const signatory = await account(server, { username: 'signatory1', fullName: 'Gina Signatory', role: 'signatory' }, admin);
  const utilities = store.get("SELECT id FROM categories WHERE code = 'UTILITIES'").id;

  const created = await json(await raw('/api/payables', { method: 'POST', ...maker.auth, body: {
    supplier: 'Meralco', invoiceNumber: 'INV-9', billDate: '2026-01-01', dueDate: '2026-01-10', categoryId: utilities, description: 'Power', amount: 1000,
  } }));
  assert.equal(created.status, 201);
  const id = created.body.id;
  assert.match(created.body.number, /^AP-2026-/);
  assert.equal((await raw('/api/payables', requester.auth)).status, 403, 'a requester cannot list bills');
  assert.equal((await raw('/api/payables', { method: 'POST', ...maker.auth, body: { supplier: '' } })).status, 400);

  const pdf = Buffer.from('%PDF-1.4 bill').toString('base64');
  const attached = await json(await raw(`/api/payables/${id}/documents`, { method: 'POST', ...maker.auth, body: { name: 'bill.pdf', mime: 'application/pdf', content: pdf } }));
  assert.equal(attached.status, 201);
  const download = await raw(`/api/payable-documents/${attached.body.id}/content`, maker.auth);
  assert.equal(download.status, 200);
  assert.equal(Buffer.from(await download.arrayBuffer()).toString(), '%PDF-1.4 bill');

  const edited = await json(await raw(`/api/payables/${id}`, { method: 'POST', ...maker.auth, body: { ...created.body, amount: 1200 } }));
  assert.equal(edited.status, 200);
  assert.equal(edited.body.amount, 1200);

  const request = await json(await raw('/api/requests', { method: 'POST', ...maker.auth, body: {
    kind: 'payment', dateRequested: '2026-01-05', requestedBy: 'Ana Maker', payee: 'Meralco', purpose: 'Power', finalApprover: 'Vicente Cheng', payableId: id, paymentMethod: 'Cash', dueDate: '2026-01-31', paymentDate: '2026-01-06',
    lines: [{ particulars: 'Power', quantity: 1, unitAmount: 1200, categoryId: utilities }],
  } }));
  assert.equal(request.status, 201);
  assert.equal(request.body.payableId, id);
  await raw(`/api/requests/${request.body.id}/documents`, { method: 'POST', ...maker.auth, body: { name: 'bill.pdf', mime: 'application/pdf', content: Buffer.from('%PDF-1.4 bill').toString('base64') } });
  await raw(`/api/requests/${request.body.id}/submit`, { method: 'POST', ...maker.auth, body: {} });
  await raw(`/api/requests/${request.body.id}/approve`, { method: 'POST', ...signatory.auth, body: {} });
  const tooMuch = await raw(`/api/requests/${request.body.id}/release`, { method: 'POST', ...admin.auth, body: {
    method: 'Cash', bank: '', checkNumber: '', checkDate: '', amount: 1200.01, payee: 'Meralco', datePrepared: '2026-01-06', dateReleased: '2026-01-06', receivedBy: 'Meralco', remarks: '',
  } });
  assert.equal(tooMuch.status, 400, 'more than the request total is refused');
  const released = await raw(`/api/requests/${request.body.id}/release`, { method: 'POST', ...admin.auth, body: {
    method: 'Cash', bank: '', checkNumber: '', checkDate: '', amount: 1200, payee: 'Meralco', datePrepared: '2026-01-06', dateReleased: '2026-01-06', receivedBy: 'Meralco', remarks: '',
  } });
  assert.equal(released.status, 200);

  const detail = await json(await raw(`/api/payables/${id}`, maker.auth));
  assert.equal(detail.body.status, 'paid');
  assert.equal(detail.body.documents.length, 1);
  const list = await json(await raw('/api/payables?status=paid&supplier=meral', maker.auth));
  assert.equal(list.body.rows.length, 1);

  const other = await json(await raw('/api/payables', { method: 'POST', ...maker.auth, body: {
    supplier: 'PLDT', invoiceNumber: '', billDate: '2026-01-01', dueDate: '2026-01-02', categoryId: utilities, description: '', amount: 50,
  } }));
  assert.equal((await raw(`/api/payables/${other.body.id}/void`, { method: 'POST', ...maker.auth, body: { reason: 'Duplicate entry' } })).status, 403);
  assert.equal((await raw(`/api/payables/${other.body.id}/void`, { method: 'POST', ...admin.auth, body: { reason: 'Duplicate entry' } })).status, 200);

  const boot = await json(await raw('/api/bootstrap', maker.auth));
  assert.equal(boot.body.canSeePayables, true);
  assert.ok(boot.body.dashboard.payables);
  assert.equal((await json(await raw('/api/bootstrap', requester.auth))).body.dashboard.payables, null);

  const csv = await raw('/api/reports/payables-aging.csv', admin.auth);
  assert.equal(csv.status, 200);
  const period = await json(await raw('/api/reports/by-period?period=month', admin.auth));
  assert.equal(period.body.rows[0].bucket, '2026-01');
  assert.equal((await raw('/api/reports/by-period?period=fortnight', admin.auth)).status, 400);
  assert.equal((await raw('/payables.js')).status, 200);
});

test('the petty cash page returns the period summary', async t => {
  const server = await serve(t);
  const { raw } = server;
  await raw('/api/setup', { method: 'POST', body: { token: 'test-only-setup-code', username: 'admin', fullName: 'System Administrator', email: 'admin@example.test', password: 'strong-test-password' } });
  const admin = await account(server, { username: 'admin' });
  await raw('/api/petty-cash/open', { method: 'POST', ...admin.auth, body: { entryDate: '2026-01-01', amount: 500, source: '', remarks: '' } });
  const fund = await json(await raw('/api/petty-cash?from=2026-01-02', admin.auth));
  assert.equal(fund.body.summary.beginning, 500);
  assert.equal(fund.body.summary.ending, 500);
});

test('a transfer is verified and released over the API, and every user gets the currency list', async t => {
  const server = await serve(t);
  const { raw } = server;
  await raw('/api/setup', { method: 'POST', body: { token: 'test-only-setup-code', username: 'admin', fullName: 'System Administrator', email: 'admin@example.test', password: 'strong-test-password' } });
  const admin = await account(server, { username: 'admin' });
  const maker = await account(server, { username: 'maker1', fullName: 'Ana Maker', email: 'maker1@example.test', role: 'requester' }, admin);
  const signatory = await account(server, { username: 'signatory1', fullName: 'Gina Signatory', role: 'signatory' }, admin);
  const bootstrap = (await json(await raw('/api/bootstrap', maker.auth))).body;
  assert.ok(bootstrap.requestCurrencies.some(c => c.code === 'USD'), 'a requester can choose a currency');
  assert.equal(bootstrap.requestCurrencies[0].code, 'PHP', 'pesos first');
  const created = await json(await raw('/api/requests', { method: 'POST', ...maker.auth, body: {
    kind: 'payment', dateRequested: '2026-09-21', requestedBy: 'Ana Maker', payee: 'Acme', purpose: 'Parts', finalApprover: 'Vicente Cheng',
    currency: 'USD', paymentMethod: 'Bank Transfer', payeeBank: 'BDO', payeeAccountName: 'Acme Inc', payeeAccountNumber: '001', dueDate: '2026-09-30', paymentDate: '2026-09-28',
    lines: [{ particulars: 'Parts', quantity: 1, unitAmount: 100, categoryId: bootstrap.categories[0].id }],
  } }));
  const id = created.body.id;
  assert.equal((await raw(`/api/requests/${id}/submit`, { method: 'POST', ...maker.auth, body: {} })).status, 400, 'no document yet');
  await raw(`/api/requests/${id}/documents`, { method: 'POST', ...maker.auth, body: { name: 'a.pdf', mime: 'application/pdf', content: Buffer.from('%PDF-1.4').toString('base64') } });
  assert.equal((await raw(`/api/requests/${id}/submit`, { method: 'POST', ...maker.auth, body: {} })).status, 200);
  await raw(`/api/requests/${id}/approve`, { method: 'POST', ...signatory.auth, body: {} });
  const body = { method: 'Bank Transfer', bank: 'BDO', checkNumber: '', checkDate: '', amount: 100, payee: 'Acme', datePrepared: '2026-09-28', dateReleased: '2026-09-28', receivedBy: 'Acme', remarks: '' };
  assert.equal((await raw(`/api/requests/${id}/release`, { method: 'POST', ...admin.auth, body })).status, 409, 'not before verification');
  assert.equal((await raw(`/api/requests/${id}/verify-bank`, { method: 'POST', ...maker.auth, body: {} })).status, 403);
  const verified = await json(await raw(`/api/requests/${id}/verify-bank`, { method: 'POST', ...admin.auth, body: {} }));
  assert.equal(verified.body.bankVerified.by, 'System Administrator');
  assert.equal((await json(await raw(`/api/requests/${id}/release`, { method: 'POST', ...admin.auth, body }))).body.status, 'paid');
});
