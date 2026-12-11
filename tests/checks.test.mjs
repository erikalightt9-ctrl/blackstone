import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { submitRequest, decideRequest, getRequest } from '../src/requests.mjs';
import { releasePayment, releaseCheck, signCheck } from '../src/payments.mjs';
import { newStore, actors, draftPayment } from './helpers.mjs';

// draftPayment totals 850.00.
function approved(store, overrides = {}) {
  const request = draftPayment(store, overrides);
  submitRequest(store, actors.maker, request.id);
  decideRequest(store, actors.signatory, request.id, 'approve', {});
  return request;
}
const check = (overrides = {}) => ({
  method: 'Check', signedBy: 'Vicente Cheng', dateSigned: '2026-09-21', bank: 'BDO', checkNumber: '0001', checkDate: '2026-09-22', amount: 300,
  payee: 'Metro Office Depot', datePrepared: '2026-09-22', dateReleased: '2026-09-22', receivedBy: 'Courier', remarks: '', ...overrides,
});

test('one payment request is paid by several checks under the same number, partially then fully', () => {
  const store = newStore();
  const request = approved(store);
  const first = releasePayment(store, actors.releaser, request.id, check());
  assert.equal(first.number, request.number, 'the request number never changes');
  assert.equal(first.status, 'partial');
  assert.equal(first.statusLabel, 'Partially Disbursed');
  assert.deepEqual(first.paymentSummary, { approved: 850, released: 300, prepared: 0, remaining: 550, available: 550, cancelled: 0, refunded: 0 });

  const done = releasePayment(store, actors.releaser, request.id, check({ checkNumber: '0002', checkDate: '2026-10-22', amount: 550 }));
  assert.equal(done.status, 'paid');
  assert.equal(done.statusLabel, 'Fully Disbursed');
  assert.equal(done.checks.length, 2);
  assert.deepEqual(done.checks.map(c => [c.number, c.checkNumber, c.amount, c.status]), [[1, '0001', 300, 'released'], [2, '0002', 550, 'released']]);
  assert.equal(done.paymentSummary.remaining, 0);
  assert.equal(done.payment.amount, 850, 'the summary row adds the checks up');
  assert.equal(done.payment.checkNumber, '0001, 0002');
  assert.match(done.checks[1].history[0].detail, /Payment 2 released to Courier/);
  assert.throws(() => releasePayment(store, actors.releaser, request.id, check({ amount: 1 })), /cannot be released/);
  store.close();
});

test('a post-dated check is prepared now and released later, and is spoken for meanwhile', () => {
  const store = newStore();
  const request = approved(store);
  const prepared = releasePayment(store, actors.releaser, request.id, check({ amount: 850, checkDate: '2026-12-30', releaseNow: false, dateReleased: '', receivedBy: '' }));
  assert.equal(prepared.status, 'approved', 'nothing has gone out yet');
  assert.equal(prepared.checks[0].status, 'prepared');
  assert.deepEqual(prepared.paymentSummary, { approved: 850, released: 0, prepared: 850, remaining: 850, available: 0, cancelled: 0, refunded: 0 });
  assert.throws(() => releasePayment(store, actors.releaser, request.id, check({ amount: 1 })), /more than the 0\.00 remaining/, 'the prepared check already covers the total');

  signCheck(store, actors.signatory, prepared.checks[0].id, { signedBy: 'Demry Cheng', dateSigned: '2026-12-29' });
  const released = releaseCheck(store, actors.releaser, prepared.checks[0].id, { dateReleased: '2026-12-30', receivedBy: 'Supplier' });
  assert.equal(released.status, 'paid');
  assert.equal(released.checks[0].receivedBy, 'Supplier');
  assert.equal(released.checks[0].releasedBy, actors.releaser.fullName);
  assert.throws(() => releaseCheck(store, actors.releaser, prepared.checks[0].id, { dateReleased: '2026-12-30', receivedBy: 'Supplier' }), /already released/);
  store.close();
});

test('only releasers handle checks, and a release needs who received it', () => {
  const store = newStore();
  const request = approved(store);
  assert.throws(() => releasePayment(store, actors.maker, request.id, check()), /permission/);
  assert.throws(() => releasePayment(store, actors.signatory, request.id, check()), /permission/);
  assert.throws(() => releasePayment(store, actors.releaser, request.id, check({ receivedBy: '' })), /who received it/);
  const prepared = releasePayment(store, actors.admin, request.id, check({ releaseNow: false, receivedBy: '' }));
  assert.throws(() => releaseCheck(store, actors.viewer, prepared.checks[0].id, { dateReleased: '2026-09-22', receivedBy: 'X' }), /permission/);
  assert.equal(getRequest(store, actors.viewer, request.id).checks.length, 1, 'a viewer still sees the check');
  store.close();
});

test('a released check cannot be rewritten in the database', () => {
  const store = newStore();
  const request = approved(store);
  const paid = releasePayment(store, actors.releaser, request.id, check());
  const id = paid.checks[0].id;
  assert.throws(() => store.run('UPDATE payment_releases SET amount_cents = 1 WHERE id = ?', id), /cannot be changed/);
  assert.throws(() => store.run('DELETE FROM payment_releases WHERE id = ?', id), /cannot be deleted/);
  store.close();
});

test('a payment recorded before multiple checks existed is carried over as check 1', () => {
  const store = new Store();
  store.db.exec('DROP VIEW payments');
  store.db.exec(`CREATE TABLE payments (id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, method TEXT NOT NULL, bank TEXT NOT NULL DEFAULT '',
    check_number TEXT NOT NULL DEFAULT '', check_date TEXT NOT NULL DEFAULT '', amount_cents INTEGER NOT NULL, payee TEXT NOT NULL, date_prepared TEXT NOT NULL,
    date_released TEXT NOT NULL DEFAULT '', released_by TEXT NOT NULL DEFAULT '', received_by TEXT NOT NULL DEFAULT '', remarks TEXT NOT NULL DEFAULT '',
    recorded_by TEXT NOT NULL, recorded_at TEXT NOT NULL)`);
  store.run("INSERT INTO requests(id, kind, number, status, date_requested, requested_by, final_approver, total_cents, maker_id, maker_name, created_at, updated_at) VALUES('r1','payment','PR-2026-000001','paid','2026-09-21','Ana','Vicente Cheng',1000,'u1','Ana','x','x')");
  store.run("INSERT INTO payments(id, request_id, method, check_number, amount_cents, payee, date_prepared, date_released, released_by, received_by, recorded_by, recorded_at) VALUES('p1','r1','Check','777',1000,'Ana','2026-09-22','2026-09-23','Tess','Ana','Tess','x')");
  store.migratePayments();
  const carried = store.get('SELECT * FROM payment_releases');
  assert.equal(carried.id, 'p1');
  assert.equal(carried.status, 'released');
  assert.equal(carried.position, 1);
  assert.equal(store.get('SELECT check_number, amount_cents FROM payments WHERE request_id = ?', 'r1').check_number, '777');
  assert.equal(store.get('SELECT COUNT(*) AS n FROM payments_before_checks').n, 1, 'the original rows are kept');
  assert.throws(() => store.run('DELETE FROM payments_before_checks'), /cannot be deleted/);
  store.migratePayments();
  assert.equal(store.get('SELECT COUNT(*) AS n FROM payment_releases').n, 1, 'running again changes nothing');
  store.close();
});
