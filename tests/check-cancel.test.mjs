import test from 'node:test';
import assert from 'node:assert/strict';
import { submitRequest, decideRequest, getRequest, cancelRequest } from '../src/requests.mjs';
import { releasePayment, cancelCheck, recordRefund } from '../src/payments.mjs';
import { newStore, actors, draftPayment } from './helpers.mjs';

// draftPayment totals 850.00.
function approved(store) {
  const request = draftPayment(store);
  submitRequest(store, actors.maker, request.id);
  decideRequest(store, actors.signatory, request.id, 'approve', {});
  return request;
}
const check = (overrides = {}) => ({
  method: 'Check', signedBy: 'Vicente Cheng', dateSigned: '2026-09-21', bank: 'BDO', checkNumber: '0001', checkDate: '2026-09-22', amount: 400,
  payee: 'Metro Office Depot', datePrepared: '2026-09-22', dateReleased: '2026-09-22', receivedBy: 'Courier', remarks: '', ...overrides,
});
const bounced = { reason: 'The bank rejected or did not accept the check', details: 'Returned by BDO: signature mismatch' };
const proof = { name: 'deposit-slip.pdf', mime: 'application/pdf', content: Buffer.from('%PDF-1.4 slip').toString('base64') };

test('cancelling one check leaves the other checks alone and keeps the record', () => {
  const store = newStore();
  const request = approved(store);
  releasePayment(store, actors.releaser, request.id, check());
  const both = releasePayment(store, actors.releaser, request.id, check({ checkNumber: '0002', amount: 450 }));
  assert.equal(both.status, 'paid');

  const after = cancelCheck(store, actors.admin, both.checks[0].id, bounced);
  assert.equal(after.status, 'partial', 'what is still out is less than approved');
  const [first, second] = after.checks;
  assert.equal(first.status, 'cancelled');
  assert.deepEqual({ ...first.cancelled, at: undefined }, { by: actors.admin.fullName, at: undefined, reason: `${bounced.reason}: ${bounced.details}`, previousStatus: 'released' });
  assert.ok(first.cancelled.at);
  assert.equal(first.amount, 400, 'the original figures stay on file');
  assert.equal(second.status, 'released', 'the other check is untouched');
  assert.deepEqual([after.paymentSummary.released, after.paymentSummary.cancelled, after.paymentSummary.remaining], [450, 400, 400]);
  assert.match(after.history.at(-1).detail, /Payment 1 cancelled \(was released\).*signature mismatch/);
  assert.match(first.history.at(-1).detail, /Payment 1 cancelled/);
  assert.throws(() => cancelCheck(store, actors.admin, first.id, bounced), /already cancelled/);
  store.close();
});

test('only the Administrator cancels a check, and only with a known reason and details', () => {
  const store = newStore();
  const request = approved(store);
  const paid = releasePayment(store, actors.releaser, request.id, check());
  const id = paid.checks[0].id;
  for (const actor of [actors.releaser, actors.approver, actors.signatory, actors.maker, actors.viewer]) {
    assert.throws(() => cancelCheck(store, actor, id, bounced), /permission/, actor.role);
  }
  assert.equal(getRequest(store, actors.releaser, request.id).canCancelChecks, false);
  assert.equal(getRequest(store, actors.admin, request.id).canCancelChecks, true);
  assert.throws(() => cancelCheck(store, actors.admin, id, { reason: 'Because', details: 'Something happened' }), /Invalid option|expected one of/i);
  assert.throws(() => cancelCheck(store, actors.admin, id, { reason: bounced.reason, details: 'no' }), /at least five characters/);
  store.close();
});

test('a replacement check links to the cancelled one and the same request', () => {
  const store = newStore();
  const request = approved(store);
  const paid = releasePayment(store, actors.releaser, request.id, check({ amount: 850 }));
  const old = paid.checks[0];
  assert.throws(() => releasePayment(store, actors.releaser, request.id, check({ amount: 1, replacesId: old.id })), /cannot be released/, 'nothing is left to pay while the check stands');
  cancelCheck(store, actors.admin, old.id, { reason: 'The check needs to be replaced', details: 'Payee name misspelled on the check' });
  const replaced = releasePayment(store, actors.releaser, request.id, check({ checkNumber: '0009', amount: 850, replacesId: old.id }));
  assert.equal(replaced.number, request.number);
  assert.equal(replaced.status, 'paid');
  const replacement = replaced.checks[1];
  assert.equal(replacement.replacesId, old.id);
  assert.match(replaced.history.at(-1).detail, /replaces cancelled payment 1/);
  assert.match(replaced.checks[0].history.at(-1).detail, /Replaced by payment 2/);
  assert.throws(() => releasePayment(store, actors.releaser, request.id, check({ amount: 1, replacesId: old.id })), /cannot be released|already been replaced/);
  store.close();
});

test('once money is out only the Administrator can cancel a request, and released checks stay as they are', () => {
  const store = newStore();
  const request = approved(store);
  releasePayment(store, actors.releaser, request.id, check());
  for (const actor of [actors.releaser, actors.approver]) {
    assert.throws(() => cancelRequest(store, actor, request.id, { reason: 'Supplier withdrew' }), /only the Administrator/);
    assert.ok(!getRequest(store, actor, request.id).actions.includes('cancel'));
  }
  assert.ok(getRequest(store, actors.admin, request.id).actions.includes('cancel'));
  const cancelled = cancelRequest(store, actors.admin, request.id, { reason: 'Supplier withdrew the order' });
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.previousStatus, 'partial');
  assert.equal(cancelled.checks[0].status, 'released', 'cancelling the request does not cancel the check');
  assert.equal(cancelled.paymentSummary.released, 400, 'and is not money recovered');
  assert.match(cancelled.history.at(-1).detail, /record any refund/);
  // A check can still be cancelled afterwards, without reopening the request.
  const after = cancelCheck(store, actors.admin, cancelled.checks[0].id, bounced);
  assert.equal(after.status, 'cancelled');
  store.close();
});

test('money that comes back is recorded as a refund with proof, never by cancelling', () => {
  const store = newStore();
  const request = approved(store);
  assert.throws(() => recordRefund(store, actors.releaser, request.id, { amount: 1, dateReceived: '2026-09-30', reference: 'OR 1', document: proof }), /nothing to refund/);
  const paid = releasePayment(store, actors.releaser, request.id, check({ amount: 850 }));
  assert.ok(getRequest(store, actors.releaser, request.id).actions.includes('refund'));
  assert.throws(() => recordRefund(store, actors.releaser, request.id, { amount: 100, dateReceived: '2026-09-30', reference: 'OR 1' }), /Attach the proof of the refund/, 'proof is required');
  assert.throws(() => recordRefund(store, actors.maker, request.id, { amount: 100, dateReceived: '2026-09-30', reference: 'OR 1', document: proof }), /permission/);
  assert.throws(() => recordRefund(store, actors.releaser, request.id, { amount: 900, dateReceived: '2026-09-30', reference: 'OR 1', document: proof }), /Only 850\.00 has been paid out/);

  cancelCheck(store, actors.admin, paid.checks[0].id, { reason: 'Cancelled by the requester or management after release', details: 'Order cancelled after the check was encashed' });
  const cancelled = cancelRequest(store, actors.admin, request.id, { reason: 'Order cancelled by management' });
  assert.equal(cancelled.paymentSummary.refunded, 0, 'cancelling recovered nothing');
  const refunded = recordRefund(store, actors.releaser, request.id, { amount: 850, dateReceived: '2026-10-01', reference: 'Deposit slip 5521', remarks: 'Supplier returned the full amount', document: proof });
  assert.equal(refunded.paymentSummary.refunded, 850);
  assert.equal(refunded.refunds.length, 1);
  assert.equal(refunded.refunds[0].documentName, 'deposit-slip.pdf');
  assert.ok(refunded.documents.some(d => d.id === refunded.refunds[0].documentId), 'the proof is kept with the request');
  assert.match(refunded.history.at(-1).detail, /Refund received: 850\.00.*Deposit slip 5521.*Proof: deposit-slip\.pdf/);
  assert.ok(!getRequest(store, actors.releaser, request.id).actions.includes('refund'), 'nothing more to refund');
  assert.throws(() => store.run('DELETE FROM payment_refunds'), /cannot be deleted/);
  assert.throws(() => store.run('UPDATE payment_refunds SET amount_cents = 1'), /cannot be edited/);
  store.close();
});
