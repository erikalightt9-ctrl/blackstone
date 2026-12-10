import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newStore, actors, draftPayment, draftPettyCash, attachDocument } from './helpers.mjs';
import { updateRequest, submitRequest, decideRequest, getRequest, verifyBankDetails } from '../src/requests.mjs';
import { releasePayment } from '../src/payments.mjs';
import { listRequests, dashboard } from '../src/search.mjs';
import { runReport } from '../src/reports.mjs';

const transfer = {
  paymentMethod: 'Bank Transfer', payeeBank: 'BDO Unibank', payeeAccountName: 'Metro Office Depot Inc', payeeAccountNumber: '0012-3456-78',
};
const release = overrides => ({
  method: 'Bank Transfer', bank: 'BDO Unibank', checkNumber: '', checkDate: '', amount: 850, payee: 'Metro Office Depot',
  datePrepared: '2026-09-25', dateReleased: '2026-09-25', receivedBy: 'Metro Office Depot', remarks: '', ...overrides,
});
const approved = (store, overrides = {}) => {
  const request = draftPayment(store, overrides);
  submitRequest(store, actors.maker, request.id);
  decideRequest(store, actors.signatory, request.id, 'approve', {});
  return request;
};

test('a payment request numbers itself in sequence and keeps every new field', () => {
  const store = newStore();
  const first = draftPayment(store, { ...transfer, currency: 'USD', remarks: 'Pay before cut-off' });
  const second = draftPayment(store);
  assert.equal(first.number, 'PR-2026-000001');
  assert.equal(second.number, 'PR-2026-000002');
  assert.equal(first.currency, 'USD');
  assert.equal(first.dueDate, '2026-09-30');
  assert.equal(first.paymentDate, '2026-09-28');
  assert.equal(first.remarks, 'Pay before cut-off');
  assert.equal(first.paymentMethod, 'Bank Transfer');
  assert.equal(first.payeeAccountNumber, '0012-3456-78');
  assert.equal(first.bankVerified, null);
  assert.equal(second.currency, 'PHP', 'PHP unless another currency is chosen');
});

test('a currency must be on the active currency list', () => {
  const store = newStore();
  assert.throws(() => draftPayment(store, { currency: 'XYZ' }), /not on the currency list/);
  store.run("UPDATE currencies SET active = 0 WHERE code = 'EUR'");
  assert.throws(() => draftPayment(store, { currency: 'EUR' }), /not in use/);
});

test('petty cash is always in pesos and carries no payment-only details', () => {
  const store = newStore();
  const request = draftPettyCash(store, { currency: 'USD', paymentMethod: 'Bank Transfer', payeeBank: 'BDO' });
  assert.equal(request.currency, 'PHP');
  assert.equal(request.paymentMethod, '');
  assert.equal(request.payeeBank, '');
});

test('a draft saves without documents, but submitting needs one', () => {
  const store = newStore();
  const request = draftPayment(store, {}, actors.maker, { attach: false });
  assert.throws(() => submitRequest(store, actors.maker, request.id), /supporting document/);
  attachDocument(store, request.id);
  assert.equal(submitRequest(store, actors.maker, request.id).status, 'submitted');
});

test('submitting needs payee, purpose, method and both dates', () => {
  const store = newStore();
  for (const [field, message] of [['payee', /payee/i], ['purpose', /purpose/i], ['paymentMethod', /payment method/i], ['dueDate', /due date/i], ['paymentDate', /requested payment date/i]]) {
    const request = draftPayment(store, { [field]: '' });
    assert.throws(() => submitRequest(store, actors.maker, request.id), message, field);
  }
});

test('a bank transfer needs the bank, account name and account number before submitting', () => {
  const store = newStore();
  const request = draftPayment(store, { ...transfer, payeeAccountNumber: '' });
  assert.throws(() => submitRequest(store, actors.maker, request.id), /account number/);
  const value = getRequest(store, actors.maker, request.id);
  updateRequest(store, actors.maker, request.id, { ...editable(value), payeeAccountNumber: '0012-3456-78' });
  assert.equal(submitRequest(store, actors.maker, request.id).status, 'submitted');
});

test('the releaser verifies bank details; the maker never can', () => {
  const store = newStore();
  const request = approved(store, transfer);
  assert.ok(getRequest(store, actors.releaser, request.id).actions.includes('verify-bank'));
  assert.ok(!getRequest(store, actors.maker, request.id).actions?.includes('verify-bank'));
  assert.throws(() => verifyBankDetails(store, actors.maker, request.id), /permission|not allowed|role/i);
  const verified = verifyBankDetails(store, actors.releaser, request.id);
  assert.equal(verified.bankVerified.by, 'Dina Releaser');
  assert.ok(verified.bankVerified.at);
  assert.ok(!verified.actions.includes('verify-bank'), 'offered once');
  assert.throws(() => verifyBankDetails(store, actors.releaser, request.id), /already verified/);
});

test('an administrator who prepared the request cannot verify its bank details', () => {
  const store = newStore();
  const request = draftPayment(store, transfer, actors.admin);
  submitRequest(store, actors.admin, request.id);
  assert.throws(() => verifyBankDetails(store, actors.admin, request.id), /maker/);
});

test('bank details cannot be verified on a check payment', () => {
  const store = newStore();
  const request = approved(store);
  assert.ok(!getRequest(store, actors.releaser, request.id).actions.includes('verify-bank'));
  assert.throws(() => verifyBankDetails(store, actors.releaser, request.id), /transfer/);
});

test('a transfer is not released until the bank details are verified', () => {
  const store = newStore();
  const request = approved(store, transfer);
  assert.throws(() => releasePayment(store, actors.releaser, request.id, release()), /Verify the payee's bank details/);
  verifyBankDetails(store, actors.releaser, request.id);
  assert.equal(releasePayment(store, actors.releaser, request.id, release()).status, 'paid');
});

test('a check payment releases without a bank verification', () => {
  const store = newStore();
  const request = approved(store);
  const paid = releasePayment(store, actors.releaser, request.id, release({ method: 'Check', signedBy: 'Vicente Cheng', dateSigned: '2026-09-21', checkNumber: '1001', checkDate: '2026-09-25' }));
  assert.equal(paid.status, 'paid');
});

test('list and dashboard totals never add different currencies together', () => {
  const store = newStore();
  draftPayment(store);
  draftPayment(store, { currency: 'USD' });
  const list = listRequests(store, actors.admin, { kind: 'payment' });
  assert.equal(list.amount, 850, 'the peso total holds pesos only');
  assert.deepEqual(list.foreign, [{ currency: 'USD', amount: 850 }]);
  assert.equal(list.rows.find(row => row.currency === 'USD').total, 850);
  assert.equal(listRequests(store, actors.admin, { kind: 'payment', currency: 'USD' }).rows.length, 1);
  const card = dashboard(store, actors.admin).payment;
  assert.equal(card.totalAmount, 850);
  assert.deepEqual(card.foreign, [{ currency: 'USD', amount: 850 }]);
});

test('reports total one currency at a time, pesos unless another is chosen', () => {
  const store = newStore();
  draftPayment(store);
  draftPayment(store, { currency: 'USD' });
  const pesos = runReport(store, actors.admin, 'payment-register', {});
  assert.equal(pesos.rows.length, 1);
  assert.equal(pesos.totals.amount, 850);
  const dollars = runReport(store, actors.admin, 'payment-register', { currency: 'USD' });
  assert.equal(dollars.rows.length, 1);
  assert.equal(dollars.currency, 'USD');
});

// The fields an edit sends back, from a request as the API returns it.
function editable(request) {
  return {
    dateRequested: request.dateRequested, requestedBy: request.requestedBy, payee: request.payee, purpose: request.purpose,
    finalApprover: request.finalApprover, currency: request.currency, dueDate: request.dueDate, paymentDate: request.paymentDate,
    remarks: request.remarks, paymentMethod: request.paymentMethod, payeeBank: request.payeeBank,
    payeeAccountName: request.payeeAccountName, payeeAccountNumber: request.payeeAccountNumber,
    lines: request.lines.map(({ particulars, quantity, unitAmount, categoryId }) => ({ particulars, quantity, unitAmount, categoryId })),
  };
}

test('the printed form carries the currency, dates, method, bank details and remarks', async () => {
  const { requestPdf } = await import('../src/pdf.mjs');
  const store = newStore();
  const request = approved(store, { ...transfer, currency: 'USD', remarks: 'Pay before cut-off' });
  const verified = verifyBankDetails(store, actors.releaser, request.id);
  const text = requestPdf(verified, store.config()).toString('latin1');
  assert.match(text, /USD 850\.00/);
  assert.doesNotMatch(text, /PHP 850\.00/, 'a dollar request never prints in pesos');
  for (const expected of [/Bank Transfer/, /2026-09-30/, /2026-09-28/, /BDO Unibank/, /0012-3456-78/, /Dina Releaser/, /Pay before cut-off/]) assert.match(text, expected);
});
