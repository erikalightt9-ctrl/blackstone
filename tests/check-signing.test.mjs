import test from 'node:test';
import assert from 'node:assert/strict';
import { submitRequest, decideRequest, getRequest } from '../src/requests.mjs';
import { releasePayment, releaseCheck, signCheck, recordRefund } from '../src/payments.mjs';
import { listRequests, dashboard } from '../src/search.mjs';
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
const signature = { signedBy: 'Vicente Cheng', dateSigned: '2026-12-10' };

test('the Releaser issues the check unsigned; the Approver\'s "Signed" makes the request Fully Disbursed', () => {
  const store = newStore();
  const request = approved(store);
  const one = releasePayment(store, actors.releaser, request.id, prepared());
  const id = one.checks[0].id;
  assert.deepEqual([one.status, one.checks[0].status, one.checks[0].statusLabel], ['approved', 'prepared', 'Prepared, awaiting signature']);
  assert.match(one.history.at(-1).detail, /awaiting signature/);
  assert.equal(one.liquidation, null, 'nothing to liquidate while the check is unsigned');
  assert.throws(() => releaseCheck(store, actors.releaser, id, handover), /has not been signed yet/);
  assert.equal(getRequest(store, actors.signatory, request.id).canSignChecks, true, 'the Approver gets the Signed button');
  assert.ok(!getRequest(store, actors.releaser, request.id).canSignChecks, 'the Releaser does not');

  const signed = signCheck(store, actors.signatory, id, signature);
  assert.deepEqual([signed.status, signed.statusLabel, signed.checks[0].status, signed.checks[0].statusLabel], ['paid', 'Fully Disbursed', 'signed', 'Signed, ready for release']);
  assert.deepEqual({ ...signed.checks[0].signed, at: undefined }, { by: 'Vicente Cheng', date: '2026-12-10', recordedBy: actors.signatory.fullName, at: undefined });
  assert.deepEqual([signed.paymentSummary.released, signed.paymentSummary.remaining], [850, 0]);
  assert.match(signed.history.at(-1).detail, /Payment 1 signed by Vicente Cheng on 2026-12-10.*ready for release/);
  assert.equal(signed.liquidation.status, 'open');
  assert.throws(() => signCheck(store, actors.signatory, id, signature), /already signed/);
  assert.throws(() => store.run("UPDATE payment_releases SET signed_by = 'Someone' WHERE id = ?", id), /signature on a check cannot be changed/);
  assert.throws(() => recordRefund(store, actors.releaser, request.id, { amount: 1, dateReceived: '2026-12-12', reference: 'X', document: { name: 'a.pdf', mime: 'application/pdf', content: 'JVBERg==' } }), /nothing to refund/, 'a signed check has not reached the payee yet');

  // The Releaser then hands it over and records who received it; the request stays Fully Disbursed.
  const released = releaseCheck(store, actors.releaser, id, handover);
  assert.deepEqual([released.status, released.checks[0].status, released.checks[0].receivedBy], ['paid', 'released', 'Kevin Roy Pineda']);
  store.close();
});

test('signing part of the amount makes the request Partially Disbursed', () => {
  const store = newStore();
  const request = approved(store);
  const two = releasePayment(store, actors.releaser, request.id, prepared({ amount: 400 }));
  releasePayment(store, actors.releaser, request.id, prepared({ checkNumber: '329756', amount: 450 }));
  assert.equal(signCheck(store, actors.signatory, two.checks[0].id, signature).status, 'partial');
  store.close();
});

test('only the Approver (or the Administrator) records the signature, naming an authorized signatory', () => {
  const store = newStore();
  const request = approved(store);
  const id = releasePayment(store, actors.releaser, request.id, prepared()).checks[0].id;
  assert.throws(() => signCheck(store, actors.signatory, id, { signedBy: 'Juan Dela Cruz', dateSigned: '2026-12-10' }), /not an authorized signatory.*Demry Cheng, Vicente Cheng/);
  for (const actor of [actors.releaser, actors.maker, actors.viewer]) {
    assert.throws(() => signCheck(store, actor, id, signature), /permission/, actor.role);
  }
  assert.equal(signCheck(store, actors.admin, id, signature).checks[0].status, 'signed');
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
  assert.throws(() => signCheck(store, actors.signatory, cash.checks[1].id, signature), /Only checks are signed/);
  assert.equal(releaseCheck(store, actors.releaser, cash.checks[1].id, handover).checks[1].status, 'released', 'cash is released without a signature');
  store.close();
});

test('the list and the bell show checks awaiting signature, then signed checks ready for release', () => {
  const store = newStore();
  const request = approved(store);
  const id = releasePayment(store, actors.releaser, request.id, prepared()).checks[0].id;
  let row = listRequests(store, actors.releaser, {}).rows.find(r => r.id === request.id);
  assert.deepEqual(row.pendingChecks, [{ checkNumber: '329755', method: 'Check', status: 'prepared', label: 'Awaiting signature' }]);
  let card = dashboard(store, actors.signatory).payment;
  assert.deepEqual([card.checksAwaitingSignature, card.checksToRelease], [{ count: 1, amount: 850 }, { count: 0, amount: 0 }]);

  signCheck(store, actors.signatory, id, signature);
  row = listRequests(store, actors.releaser, {}).rows.find(r => r.id === request.id);
  assert.deepEqual([row.status, row.pendingChecks[0].label], ['paid', 'Signed, ready for release']);
  card = dashboard(store, actors.releaser).payment;
  assert.deepEqual([card.checksAwaitingSignature.count, card.checksToRelease.count], [0, 1], 'the Releaser is notified');

  releaseCheck(store, actors.releaser, id, handover);
  assert.deepEqual(listRequests(store, actors.releaser, {}).rows.find(r => r.id === request.id).pendingChecks, []);
  assert.equal(dashboard(store, actors.releaser).payment.checksToRelease.count, 0);
  store.close();
});

test('the Check issued and Released cards count requests by where their checks stand, and filter the list', () => {
  const store = newStore();
  const request = approved(store);
  const id = releasePayment(store, actors.releaser, request.id, prepared()).checks[0].id;
  const ids = status => listRequests(store, actors.releaser, { status }).rows.map(r => r.id);
  let card = dashboard(store, actors.releaser).payment;
  assert.deepEqual([card.checkIssued, card.checkReleased], [{ count: 1, amount: 850 }, { count: 0, amount: 0 }]);
  assert.deepEqual([ids('check-issued'), ids('check-released')], [[request.id], []]);
  signCheck(store, actors.signatory, id, signature);
  releaseCheck(store, actors.releaser, id, handover);
  card = dashboard(store, actors.releaser).payment;
  assert.deepEqual([card.checkIssued.count, card.checkReleased], [0, { count: 1, amount: 850 }]);
  assert.deepEqual([ids('check-issued'), ids('check-released')], [[], [request.id]]);
  store.close();
});

test('the Releaser can record who signed a check while disbursing it, in one step', () => {
  const store = newStore();
  const request = approved(store);
  const id = releasePayment(store, actors.releaser, request.id, prepared()).checks[0].id;
  assert.throws(() => releaseCheck(store, actors.releaser, id, handover), /has not been signed yet.*Demry Cheng or Vicente Cheng/);
  assert.throws(() => releaseCheck(store, actors.releaser, id, { ...handover, signedBy: 'Juan Dela Cruz', dateSigned: '2026-12-10' }), /not an authorized signatory/);
  assert.throws(() => releaseCheck(store, actors.releaser, id, { ...handover, signedBy: 'Demry Cheng' }), /date the check was signed/);
  const done = releaseCheck(store, actors.releaser, id, { ...handover, ...signature });
  assert.deepEqual([done.status, done.checks[0].status, done.checks[0].signed.by, done.checks[0].receivedBy], ['paid', 'released', 'Vicente Cheng', 'Kevin Roy Pineda']);
  assert.match(done.history.at(-1).detail, /signed by Vicente Cheng on 2026-12-10 and released to Kevin Roy Pineda/);
  store.close();
});
