import test from 'node:test';
import assert from 'node:assert/strict';
import { submitRequest, decideRequest } from '../src/requests.mjs';
import { releasePayment, releaseCheck, signCheck } from '../src/payments.mjs';
import { newStore, actors, draftPayment } from './helpers.mjs';

// draftPayment totals 850.00.
function approved(store) {
  const request = draftPayment(store);
  submitRequest(store, actors.maker, request.id);
  decideRequest(store, actors.signatory, request.id, 'approve', {});
  return request;
}
const prepared = (overrides = {}) => ({
  method: 'Check', bank: 'BDO', checkNumber: '329755', checkDate: '2026-12-10', amount: 850, payee: 'CASH',
  datePrepared: '2026-12-10', stage: 'prepared', remarks: '', ...overrides,
});
const handover = { dateReleased: '2026-12-11', receivedBy: 'Kevin Roy Pineda' };

test('a check goes prepared -> signed -> released, and the request is released only at the end', () => {
  const store = newStore();
  const request = approved(store);
  const one = releasePayment(store, actors.releaser, request.id, prepared());
  const id = one.checks[0].id;
  assert.deepEqual([one.status, one.checks[0].status, one.checks[0].statusLabel], ['approved', 'prepared', 'Prepared, awaiting signature']);
  assert.match(one.history.at(-1).detail, /awaiting signature/);
  assert.equal(one.liquidation, null, 'nothing to liquidate while the check is unsigned');
  assert.throws(() => releaseCheck(store, actors.releaser, id, handover), /has not been signed yet/);

  const signed = signCheck(store, actors.releaser, id, { signedBy: 'Vicente Cheng', dateSigned: '2026-12-10' });
  assert.deepEqual([signed.status, signed.checks[0].status, signed.checks[0].statusLabel], ['approved', 'signed', 'Signed, not yet released']);
  assert.deepEqual({ ...signed.checks[0].signed, at: undefined }, { by: 'Vicente Cheng', date: '2026-12-10', recordedBy: actors.releaser.fullName, at: undefined });
  assert.equal(signed.paymentSummary.prepared, 850, 'a signed check is still spoken for');
  assert.match(signed.history.at(-1).detail, /Payment 1 signed by Vicente Cheng on 2026-12-10/);
  assert.throws(() => signCheck(store, actors.releaser, id, { signedBy: 'Demry Cheng', dateSigned: '2026-12-10' }), /already signed/);
  assert.throws(() => store.run("UPDATE payment_releases SET signed_by = 'Someone' WHERE id = ?", id), /signature on a check cannot be changed/);

  const released = releaseCheck(store, actors.releaser, id, handover);
  assert.deepEqual([released.status, released.checks[0].status], ['paid', 'released']);
  assert.equal(released.liquidation.status, 'open', 'liquidation starts once the money has actually gone out');
  store.close();
});

test('only an authorized signatory signs, and only releasers record it', () => {
  const store = newStore();
  const request = approved(store);
  const id = releasePayment(store, actors.releaser, request.id, prepared()).checks[0].id;
  assert.throws(() => signCheck(store, actors.releaser, id, { signedBy: 'Juan Dela Cruz', dateSigned: '2026-12-10' }), /not an authorized signatory.*Demry Cheng, Vicente Cheng/);
  for (const actor of [actors.maker, actors.signatory, actors.viewer]) {
    assert.throws(() => signCheck(store, actor, id, { signedBy: 'Vicente Cheng', dateSigned: '2026-12-10' }), /permission/, actor.role);
  }
  store.close();
});

test('a check recorded already signed or released must name its signatory; transfers skip signing', () => {
  const store = newStore();
  const request = approved(store);
  assert.throws(() => releasePayment(store, actors.releaser, request.id, prepared({ stage: 'released', ...handover })), /must be signed before it is released/);
  assert.throws(() => releasePayment(store, actors.releaser, request.id, prepared({ stage: 'signed' })), /must be signed before it is released/);
  assert.throws(() => releasePayment(store, actors.releaser, request.id, prepared({ stage: 'signed', signedBy: 'Nobody', dateSigned: '2026-12-10' })), /not an authorized signatory/);
  const signed = releasePayment(store, actors.releaser, request.id, prepared({ stage: 'signed', signedBy: 'Demry Cheng', dateSigned: '2026-12-10', amount: 400 }));
  assert.equal(signed.checks[0].status, 'signed');
  assert.match(signed.history.at(-1).detail, /prepared and signed.*signed by Demry Cheng/);

  assert.throws(() => releasePayment(store, actors.releaser, request.id, prepared({ method: 'Cash', checkNumber: '', checkDate: '', stage: 'signed', amount: 50 })), /Only checks are signed/);
  const cash = releasePayment(store, actors.releaser, request.id, prepared({ method: 'Cash', checkNumber: '', checkDate: '', amount: 50 }));
  assert.throws(() => signCheck(store, actors.releaser, cash.checks[1].id, { signedBy: 'Vicente Cheng', dateSigned: '2026-12-10' }), /Only checks are signed/);
  assert.equal(releaseCheck(store, actors.releaser, cash.checks[1].id, handover).checks[1].status, 'released', 'cash is released without a signature');
  store.close();
});

test('the request list and dashboard show checks issued but not yet signed or handed over', async () => {
  const { listRequests, dashboard } = await import('../src/search.mjs');
  const store = newStore();
  const request = approved(store);
  const id = releasePayment(store, actors.releaser, request.id, prepared()).checks[0].id;
  let row = listRequests(store, actors.releaser, {}).rows.find(r => r.id === request.id);
  assert.deepEqual(row.pendingChecks, [{ checkNumber: '329755', method: 'Check', status: 'prepared', label: 'Awaiting signature' }]);
  let card = dashboard(store, actors.releaser).payment;
  assert.deepEqual([card.checksAwaitingSignature, card.checksToRelease], [{ count: 1, amount: 850 }, { count: 0, amount: 0 }]);

  signCheck(store, actors.releaser, id, { signedBy: 'Vicente Cheng', dateSigned: '2026-12-10' });
  row = listRequests(store, actors.releaser, {}).rows.find(r => r.id === request.id);
  assert.equal(row.pendingChecks[0].label, 'Signed, not yet released');
  card = dashboard(store, actors.releaser).payment;
  assert.deepEqual([card.checksAwaitingSignature.count, card.checksToRelease.count], [0, 1]);

  releaseCheck(store, actors.releaser, id, handover);
  assert.deepEqual(listRequests(store, actors.releaser, {}).rows.find(r => r.id === request.id).pendingChecks, []);
  store.close();
});
