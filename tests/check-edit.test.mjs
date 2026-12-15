import test from 'node:test';
import assert from 'node:assert/strict';
import { newStore, actors, draftPayment } from './helpers.mjs';
import { submitRequest, decideRequest } from '../src/requests.mjs';
import { releasePayment, editCheck, releaseCheck } from '../src/payments.mjs';

function twoPreparedChecks(store) {
  const request = draftPayment(store);
  submitRequest(store, actors.maker, request.id);
  decideRequest(store, actors.signatory, request.id, 'approve', {});
  const check = number => ({ method: 'Check', bank: 'BDO', checkNumber: number, checkDate: '2026-12-17', amount: 400, payee: 'Metro Office Depot', datePrepared: '2026-12-15', stage: 'prepared', remarks: '' });
  releasePayment(store, actors.releaser, request.id, check('329773'));
  return releasePayment(store, actors.releaser, request.id, check('329774'));
}
const edits = check => ({ bank: check.bank, checkNumber: check.checkNumber, checkDate: check.checkDate, amount: check.amount, datePrepared: check.datePrepared, remarks: check.remarks });

test('a Releaser corrects a check that has not been released, and the history keeps what it said', () => {
  const store = newStore();
  const [, second] = twoPreparedChecks(store).checks;
  const after = editCheck(store, actors.releaser, second.id, { ...edits(second), checkDate: '2026-12-23', amount: 450 });
  const fixed = after.checks[1];
  assert.deepEqual([fixed.checkDate, fixed.amount, fixed.status], ['2026-12-23', 450, 'prepared']);
  assert.ok(after.history.some(entry => /Payment 2 corrected - Check date: 2026-12-17 to 2026-12-23; Amount: 400 to 450/.test(entry.detail)));
  store.close();
});

test('a check number already used cannot be typed in twice', () => {
  const store = newStore();
  const [first, second] = twoPreparedChecks(store).checks;
  assert.throws(() => editCheck(store, actors.releaser, second.id, { ...edits(second), checkNumber: first.checkNumber }), /already recorded as payment 1/);
  const request = draftPayment(store);
  submitRequest(store, actors.maker, request.id);
  decideRequest(store, actors.signatory, request.id, 'approve', {});
  assert.throws(() => releasePayment(store, actors.releaser, request.id, { method: 'Check', bank: 'BDO', checkNumber: '329773', checkDate: '2026-12-17', amount: 100, payee: 'X', datePrepared: '2026-12-15', stage: 'prepared', remarks: '' }), /already recorded/);
  store.close();
});

test('edits stay within the approved amount, need the Releaser, and stop once released', () => {
  const store = newStore();
  const [first, second] = twoPreparedChecks(store).checks;
  assert.throws(() => editCheck(store, actors.releaser, second.id, { ...edits(second), amount: 10000 }), /more than/);
  assert.throws(() => editCheck(store, actors.maker, second.id, edits(second)), /permission/);
  releaseCheck(store, actors.releaser, first.id, { signedBy: 'Vicente Cheng', dateSigned: '2026-12-16', dateReleased: '2026-12-16', receivedBy: 'Courier', remarks: '' });
  assert.throws(() => editCheck(store, actors.releaser, first.id, edits(first)), /Use Replace instead/);
  store.close();
});
