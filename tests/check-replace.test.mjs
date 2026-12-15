import test from 'node:test';
import assert from 'node:assert/strict';
import { newStore, actors, draftPayment } from './helpers.mjs';
import { submitRequest, decideRequest, getRequest } from '../src/requests.mjs';
import { releasePayment, replaceCheck, releaseCheck } from '../src/payments.mjs';
import { requestPdf } from '../src/pdf.mjs';

// A fully released request paid by one check of 850.
function paidByCheck(store) {
  const request = draftPayment(store);
  submitRequest(store, actors.maker, request.id);
  decideRequest(store, actors.signatory, request.id, 'approve', {});
  return releasePayment(store, actors.releaser, request.id, {
    method: 'Check', signedBy: 'Vicente Cheng', dateSigned: '2026-12-10', bank: 'BDO', checkNumber: '329772', checkDate: '2026-12-10', amount: 850,
    payee: 'Metro Office Depot', datePrepared: '2026-12-10', dateReleased: '2026-12-11', receivedBy: 'Metro courier', remarks: '',
  });
}
const replacement = { reason: 'The bank rejected the check', details: 'Signature did not match the bank card', bank: 'BDO', checkNumber: '329800', checkDate: '2026-12-15', amount: 850, datePrepared: '2026-12-15', remarks: '' };

test('a Releaser replaces a released check: the old one is cancelled with the reason and the new one prepared', () => {
  const store = newStore();
  const paid = paidByCheck(store);
  assert.equal(paid.status, 'paid');
  const old = paid.checks[0];
  const after = replaceCheck(store, actors.releaser, old.id, replacement);
  const [first, second] = after.checks;
  assert.equal(first.status, 'cancelled');
  assert.match(first.cancelled.reason, /The bank rejected the check: Signature did not match/);
  assert.deepEqual([second.status, second.checkNumber, second.replacesId, second.amount], ['prepared', '329800', old.id, 850]);
  assert.equal(after.status, 'approved', 'nothing is released until the new check is handed over');
  const signedAndReleased = releaseCheck(store, actors.releaser, second.id, { signedBy: 'Vicente Cheng', dateSigned: '2026-12-15', dateReleased: '2026-12-16', receivedBy: 'Metro courier', remarks: '' });
  assert.equal(signedAndReleased.status, 'paid');
  assert.throws(() => replaceCheck(store, actors.releaser, old.id, replacement), /already been replaced/);
  store.close();
});

test('only the Administrator and Releasers replace checks, and a reason is required', () => {
  const store = newStore();
  const old = paidByCheck(store).checks[0];
  for (const who of ['maker', 'requester', 'signatory', 'encoder', 'viewer']) assert.throws(() => replaceCheck(store, actors[who], old.id, replacement), /permission/, who);
  assert.throws(() => replaceCheck(store, actors.admin, old.id, { ...replacement, details: '' }), /five characters/);
  assert.throws(() => replaceCheck(store, actors.admin, old.id, { ...replacement, amount: 900 }), /more than/);
  assert.equal(getRequest(store, actors.admin, old.requestId).checks.length, 1, 'a refused replacement changes nothing');
  store.close();
});

test('the printed form shows the replaced check, its reason and its replacement', () => {
  const store = newStore();
  const old = paidByCheck(store).checks[0];
  const after = replaceCheck(store, actors.admin, old.id, replacement);
  const text = requestPdf(after, store.config()).toString('latin1');
  assert.match(text, /CANCELLED  PHP 850.00/);
  assert.match(text, /Replaced by payment 2 \\\(check no. 329800\\\). Reason: The bank rejected the check: Signature did not match/);
  assert.match(text, /Replacement for payment 1 \\\(check no. 329772\\\)/);
  store.close();
});
