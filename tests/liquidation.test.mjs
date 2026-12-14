import test from 'node:test';
import assert from 'node:assert/strict';
import { newStore, actors, draftPettyCash, draftPayment } from './helpers.mjs';
import { submitRequest, decideRequest, getRequest } from '../src/requests.mjs';
import { setOpeningBalance, disburse, recordReturn, balance } from '../src/pettycash.mjs';
import { releasePayment, recordRefund } from '../src/payments.mjs';
import { addExpense, removeExpense, submitLiquidation, verifyLiquidation, returnLiquidation } from '../src/liquidation.mjs';

const receipt = (name = 'receipt.jpg') => ({ name, mime: 'image/jpeg', content: Buffer.from('jpeg receipt').toString('base64') });
const report = { name: 'liquidation-report.pdf', mime: 'application/pdf', content: Buffer.from('%PDF-1.4 report').toString('base64') };
const ok = { originalsReceived: true };
const expense = (amount, description = 'Taxi fare') => ({ expenseDate: '2026-09-21', description, amount, receipt: receipt() });

// A petty cash request of 3,500.00, disbursed from a 50,000.00 fund.
function disbursed(store) {
  setOpeningBalance(store, actors.admin, { entryDate: '2026-09-01', amount: 50000, source: '', remarks: 'Opening petty cash fund' });
  const request = draftPettyCash(store);
  submitRequest(store, actors.maker, request.id);
  decideRequest(store, actors.signatory, request.id, 'approve', {});
  return disburse(store, actors.releaser, request.id, { entryDate: '2026-09-20', receivedBy: 'Ana Maker', remarks: '' });
}

test('nothing is liquidated before money goes out; then the request is For Liquidation', () => {
  const store = newStore();
  setOpeningBalance(store, actors.admin, { entryDate: '2026-09-01', amount: 50000, source: '', remarks: '' });
  const request = draftPettyCash(store);
  assert.equal(getRequest(store, actors.maker, request.id).liquidation, null);
  assert.throws(() => addExpense(store, actors.maker, request.id, expense(100)), /Nothing has been released/);
  submitRequest(store, actors.maker, request.id);
  decideRequest(store, actors.signatory, request.id, 'approve', {});
  disburse(store, actors.releaser, request.id, { entryDate: '2026-09-20', receivedBy: 'Ana Maker', remarks: '' });
  const liquidation = getRequest(store, actors.maker, request.id).liquidation;
  assert.deepEqual([liquidation.status, liquidation.statusLabel, liquidation.released, liquidation.remaining], ['open', 'For Liquidation', 3500, 3500]);
  assert.equal(liquidation.canEdit, true);
  store.close();
});

test('the requester records expenses with receipts, and the releaser verifies once the unused cash is back', () => {
  const store = newStore();
  const request = disbursed(store);
  assert.equal(balance(store), 46500);

  let view = addExpense(store, actors.maker, request.id, expense(2000, 'Courier'));
  view = addExpense(store, actors.maker, request.id, expense(1000, 'Supplies'));
  assert.equal(balance(store), 46500, 'recording an expense never moves the fund');
  assert.deepEqual([view.liquidation.spent, view.liquidation.unused, view.liquidation.remaining], [3000, 500, 500]);
  assert.ok(view.documents.some(d => d.id === view.liquidation.expenses[0].receiptId), 'each receipt is kept with the request');
  assert.throws(() => addExpense(store, actors.maker, request.id, expense(600)), /cannot come to more than the 3500\.00 released/);

  submitLiquidation(store, actors.maker, request.id, { report });
  assert.throws(() => addExpense(store, actors.maker, request.id, expense(10)), /Liquidation Submitted; it cannot be changed/);
  assert.throws(() => verifyLiquidation(store, actors.releaser, request.id, ok), /500\.00 is still not accounted for/);

  recordReturn(store, actors.releaser, request.id, { entryDate: '2026-09-23', amount: 500, reason: 'Unused cash', receivedBy: 'Dina Releaser' });
  assert.equal(balance(store), 47000, 'the fund grows only when the return is recorded');
  const done = verifyLiquidation(store, actors.releaser, request.id, { remarks: 'Receipts complete', ...ok });
  assert.deepEqual([done.liquidation.status, done.liquidation.statusLabel, done.liquidation.remaining], ['liquidated', 'Liquidated', 0]);
  assert.equal(done.liquidation.reviewed.by, actors.releaser.fullName);
  assert.match(done.history.at(-1).detail, /Liquidation verified, original receipts received: expenses 3000\.00, returned 500\.00 - Receipts complete/);
  assert.ok(done.history.some(h => /received by Dina Releaser/.test(h.detail)));
  assert.ok(!done.actions.includes('return'), 'the figures are closed');
  assert.throws(() => recordReturn(store, actors.releaser, request.id, { entryDate: '2026-09-24', amount: 1, reason: 'More' }), /liquidated/);
  store.close();
});

test('the releaser can send a liquidation back with remarks, and the requester corrects it', () => {
  const store = newStore();
  const request = disbursed(store);
  const wrong = addExpense(store, actors.maker, request.id, expense(3500, 'Typo amount'));
  submitLiquidation(store, actors.maker, request.id, { report });
  assert.throws(() => returnLiquidation(store, actors.releaser, request.id, { remarks: 'no' }), /at least five characters/);
  const back = returnLiquidation(store, actors.releaser, request.id, { remarks: 'Receipt shows 3,000 only' });
  assert.equal(back.liquidation.statusLabel, 'Returned for correction');
  assert.equal(back.liquidation.reviewed.remarks, 'Receipt shows 3,000 only');

  const removed = removeExpense(store, actors.maker, request.id, { expenseId: wrong.liquidation.expenses[0].id });
  assert.ok(removed.liquidation.expenses[0].removed, 'struck out but kept on file');
  assert.equal(removed.liquidation.spent, 0);
  assert.throws(() => store.run('DELETE FROM liquidation_expenses'), /cannot be deleted/);
  assert.throws(() => store.run('UPDATE liquidation_expenses SET amount_cents = 1'), /cannot be edited/);
  addExpense(store, actors.maker, request.id, expense(3000, 'Courier'));
  recordReturn(store, actors.releaser, request.id, { entryDate: '2026-09-23', amount: 500, reason: 'Unused cash' });
  submitLiquidation(store, actors.maker, request.id, { report });
  assert.equal(verifyLiquidation(store, actors.releaser, request.id, ok).liquidation.status, 'liquidated');
  store.close();
});

test('only the requester liquidates, and only another releaser verifies', () => {
  const store = newStore();
  const request = disbursed(store);
  for (const actor of [actors.maker2, actors.releaser, actors.admin]) {
    assert.throws(() => addExpense(store, actor, request.id, expense(100)), /Only the person who filed|permission/, actor.username);
  }
  assert.throws(() => addExpense(store, actors.maker, request.id, { ...expense(100), receipt: undefined }), /Attach the receipt/);
  addExpense(store, actors.maker, request.id, expense(3500));
  assert.throws(() => verifyLiquidation(store, actors.releaser, request.id, ok), /Liquidation is For Liquidation|For Liquidation; it cannot be reviewed/);
  submitLiquidation(store, actors.maker, request.id, { report });
  for (const actor of [actors.maker, actors.signatory, actors.viewer]) {
    assert.throws(() => verifyLiquidation(store, actor, request.id, ok), /permission/, actor.username);
  }
  assert.equal(getRequest(store, actors.releaser, request.id).liquidation.canReview, true);
  assert.equal(getRequest(store, actors.maker, request.id).liquidation.canReview, false);
  store.close();
});

test('a payment request is liquidated against its released checks, with refunds as the return', () => {
  const store = newStore();
  const request = draftPayment(store); // 850.00
  submitRequest(store, actors.maker, request.id);
  decideRequest(store, actors.signatory, request.id, 'approve', {});
  releasePayment(store, actors.releaser, request.id, {
    method: 'Check', signedBy: 'Vicente Cheng', dateSigned: '2026-09-21', bank: 'BDO', checkNumber: '0001', checkDate: '2026-09-22', amount: 850, payee: 'Metro Office Depot',
    datePrepared: '2026-09-22', dateReleased: '2026-09-22', receivedBy: 'Courier', remarks: '',
  });
  addExpense(store, actors.maker, request.id, expense(800, 'Office chairs'));
  submitLiquidation(store, actors.maker, request.id, { report });
  recordRefund(store, actors.releaser, request.id, { amount: 50, dateReceived: '2026-09-25', reference: 'OR 77', document: receipt('or.pdf') });
  const done = verifyLiquidation(store, actors.admin, request.id, ok);
  assert.deepEqual([done.liquidation.released, done.liquidation.spent, done.liquidation.returned, done.liquidation.status], [850, 800, 50, 'liquidated']);
  assert.ok(!done.actions.includes('refund'));
  store.close();
});

test('a liquidation is submitted with its report, the Releaser is told, and verifying needs the original receipts', async () => {
  const { dashboard, listRequests } = await import('../src/search.mjs');
  const store = newStore();
  const request = disbursed(store);
  assert.throws(() => submitLiquidation(store, actors.maker, request.id, { report }), /at least one expense/);
  addExpense(store, actors.maker, request.id, expense(3500));
  assert.throws(() => submitLiquidation(store, actors.maker, request.id, {}), /liquidation report/);
  assert.equal(dashboard(store, actors.releaser).liquidationsToReview.petty_cash, 0);

  const view = submitLiquidation(store, actors.maker, request.id, { report });
  assert.equal(view.liquidation.report.name, 'liquidation-report.pdf');
  assert.deepEqual([view.liquidation.approved, view.liquidation.released, view.liquidation.tallies], [3500, 3500, true]);
  assert.match(view.history.at(-1).detail, /submitted with report liquidation-report\.pdf/);
  assert.equal(dashboard(store, actors.releaser).liquidationsToReview.petty_cash, 1, 'the Releaser is notified');
  assert.equal(dashboard(store, actors.maker).liquidationsToReview, null, 'the requester is not');
  assert.deepEqual(listRequests(store, actors.releaser, { status: 'liquidation-review' }).rows.map(r => r.id), [request.id]);

  assert.throws(() => verifyLiquidation(store, actors.releaser, request.id, {}), /original receipts/);
  const done = verifyLiquidation(store, actors.releaser, request.id, ok);
  assert.deepEqual([done.liquidation.status, done.liquidation.originals.by], ['liquidated', actors.releaser.fullName]);
  assert.equal(dashboard(store, actors.releaser).liquidationsToReview.petty_cash, 0);
  store.close();
});
