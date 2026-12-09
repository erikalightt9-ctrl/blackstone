import test from 'node:test';
import assert from 'node:assert/strict';
import { newStore, actors, categoryId, attachDocument } from './helpers.mjs';
import {
  createPayable, updatePayable, voidPayable, getPayable, listPayables, payablesSummary,
  uploadPayableDocument, getPayableDocument,
} from '../src/payables.mjs';
import { createRequest, updateRequest, submitRequest, decideRequest, cancelRequest, verifyBankDetails } from '../src/requests.mjs';
import { releasePayment } from '../src/payments.mjs';

const TODAY = '2026-10-15';

function bill(store, overrides = {}, actor = actors.maker) {
  return createPayable(store, actor, {
    supplier: 'Meralco',
    invoiceNumber: 'INV-1001',
    billDate: '2026-10-01',
    dueDate: '2026-10-20',
    categoryId: categoryId(store, 'UTILITIES'),
    description: 'October electricity',
    amount: 10000,
    ...overrides,
  }, { today: TODAY });
}

function requestFor(store, payable, amount, actor = actors.maker) {
  return createRequest(store, actor, {
    kind: 'payment', dateRequested: '2026-10-10', requestedBy: actor.fullName, payee: payable.supplier,
    purpose: `Payment of ${payable.number}`, finalApprover: 'Vicente Cheng', payableId: payable.id,
    paymentMethod: 'Bank Transfer', payeeBank: 'BDO', payeeAccountName: payable.supplier, payeeAccountNumber: '0012-3456',
    dueDate: '2026-10-31', paymentDate: '2026-10-12',
    lines: [{ particulars: payable.description, quantity: 1, unitAmount: amount, categoryId: payable.categoryId }],
  });
}

function payThrough(store, payable, amount, released = amount) {
  const request = requestFor(store, payable, amount);
  attachDocument(store, request.id);
  submitRequest(store, actors.maker, request.id);
  decideRequest(store, actors.signatory, request.id, 'approve', {});
  verifyBankDetails(store, actors.releaser, request.id);
  releasePayment(store, actors.releaser, request.id, {
    method: 'Bank Transfer', bank: 'BDO', checkNumber: '', checkDate: '', amount: released, payee: payable.supplier,
    datePrepared: '2026-10-12', dateReleased: '2026-10-12', receivedBy: payable.supplier, remarks: '',
  });
  return request;
}

const view = (store, payable, actor = actors.admin) => getPayable(store, actor, payable.id, { today: TODAY });

test('a recorded bill gets an AP number and starts unpaid with its full balance outstanding', () => {
  const store = newStore();
  const payable = bill(store);
  assert.equal(payable.number, 'AP-2026-000001');
  assert.equal(payable.status, 'unpaid');
  assert.equal(payable.amount, 10000);
  assert.equal(payable.paid, 0);
  assert.equal(payable.balance, 10000);
  assert.equal(payable.overdue, false);
  assert.equal(payable.categoryName, 'Utilities');
  assert.equal(bill(store).number, 'AP-2026-000002');
  store.close();
});

test('a bill is validated: due date not before the bill date, an active category, a positive amount', () => {
  const store = newStore();
  assert.throws(() => bill(store, { dueDate: '2026-09-30' }), /due date/i);
  assert.throws(() => bill(store, { amount: 0 }), /greater than zero/);
  assert.throws(() => bill(store, { supplier: '' }), /supplier/i);
  assert.throws(() => bill(store, { categoryId: '00000000-0000-4000-8000-000000000000' }), /category/i);
  store.close();
});

test('only filers and releasers record bills; a viewer reads them and a requester sees none', () => {
  const store = newStore();
  assert.throws(() => bill(store, {}, actors.viewer), /permission/);
  assert.throws(() => bill(store, {}, actors.requester), /permission/);
  const payable = bill(store, {}, actors.approver);
  assert.equal(view(store, payable, actors.viewer).id, payable.id);
  assert.throws(() => view(store, payable, actors.requester), /permission/);
  assert.throws(() => listPayables(store, actors.requester, {}, { today: TODAY }), /permission/);
  store.close();
});

test('a payment request filed against a bill pays it down, in parts, until it is paid', () => {
  const store = newStore();
  const payable = bill(store);
  payThrough(store, payable, 4000);
  let current = view(store, payable);
  assert.equal(current.status, 'partial');
  assert.equal(current.paid, 4000);
  assert.equal(current.balance, 6000);
  assert.equal(current.payments.length, 1);
  assert.equal(current.payments[0].amount, 4000);

  payThrough(store, payable, 6000);
  current = view(store, payable);
  assert.equal(current.status, 'paid');
  assert.equal(current.balance, 0);
  assert.equal(current.payments.length, 2);
  store.close();
});

test('the released amount, not the requested amount, is what counts as paid', () => {
  const store = newStore();
  const payable = bill(store);
  payThrough(store, payable, 5000, 3000);
  const current = view(store, payable);
  assert.equal(current.paid, 3000);
  assert.equal(current.balance, 7000);
  store.close();
});

test('requests in flight are pending, and cannot together ask for more than the balance', () => {
  const store = newStore();
  const payable = bill(store);
  const first = requestFor(store, payable, 7000);
  assert.equal(view(store, payable).pending, 7000);
  assert.throws(() => requestFor(store, payable, 3500), /remaining/i);
  const second = requestFor(store, payable, 3000);
  assert.equal(view(store, payable).pending, 10000);
  // Editing a draft is checked against what the others already hold.
  assert.throws(() => updateRequest(store, actors.maker, second.id, {
    dateRequested: '2026-10-10', requestedBy: 'Ana Maker', payee: 'Meralco', purpose: 'x', finalApprover: 'Vicente Cheng', payableId: payable.id,
    lines: [{ particulars: 'x', quantity: 1, unitAmount: 3001, categoryId: payable.categoryId }],
  }), /remaining/i);
  cancelRequest(store, actors.approver, first.id, { reason: 'Filed twice' });
  assert.equal(view(store, payable).pending, 3000);
  store.close();
});

test('money once released keeps counting against the bill even if its request is cancelled', () => {
  const store = newStore();
  const payable = bill(store);
  const request = payThrough(store, payable, 10000);
  assert.equal(view(store, payable).status, 'paid');
  // The check or transfer has already left the company: cancelling the record of it must not
  // reopen the bill, or the supplier could be paid a second time.
  cancelRequest(store, actors.approver, request.id, { reason: 'Payee name misspelled' });
  const current = view(store, payable);
  assert.equal(current.status, 'paid');
  assert.equal(current.balance, 0);
  assert.throws(() => requestFor(store, payable, 1), /remaining/i);
  store.close();
});

test('editing a draft keeps the bill it was filed against, whatever the edit sends', () => {
  const store = newStore();
  const payable = bill(store);
  const other = bill(store, { supplier: 'PLDT' });
  const request = requestFor(store, payable, 1000);
  const edit = payableId => updateRequest(store, actors.maker, request.id, {
    dateRequested: '2026-10-10', requestedBy: 'Ana Maker', payee: 'Meralco', purpose: 'x', finalApprover: 'Vicente Cheng',
    ...(payableId === undefined ? {} : { payableId }),
    lines: [{ particulars: 'x', quantity: 1, unitAmount: 2000, categoryId: payable.categoryId }],
  });
  assert.equal(edit(undefined).payableId, payable.id, 'an edit that omits the link keeps it');
  assert.equal(edit('').payableId, payable.id, 'an edit cannot clear the link');
  assert.throws(() => edit(other.id), /cannot be moved/);
  assert.equal(view(store, payable).pending, 2000);
  store.close();
});

test('only a payment request can settle a bill, and never a void one', () => {
  const store = newStore();
  const payable = bill(store);
  assert.throws(() => createRequest(store, actors.maker, {
    kind: 'petty_cash', dateRequested: '2026-10-10', requestedBy: 'Ana', payee: '', purpose: 'x', finalApprover: 'Vicente Cheng', payableId: payable.id,
    lines: [{ particulars: 'x', quantity: 1, unitAmount: 10, categoryId: payable.categoryId }],
  }), /Payment Request/);
  voidPayable(store, actors.approver, payable.id, { reason: 'Entered twice' });
  assert.throws(() => requestFor(store, payable, 100), /void/i);
  assert.throws(() => requestFor(store, { ...payable, id: '00000000-0000-4000-8000-000000000000' }, 100), /not found/i);
  store.close();
});

test('a requester cannot file against a bill they are not allowed to see', () => {
  const store = newStore();
  const payable = bill(store);
  assert.throws(() => requestFor(store, payable, 100, actors.requester), /permission/);
  store.close();
});

test('a bill is overdue once its due date passes with money still owed', () => {
  const store = newStore();
  const late = bill(store, { dueDate: '2026-10-10' });
  const onTime = bill(store, { dueDate: '2026-10-15' });
  assert.equal(view(store, late).overdue, true);
  assert.equal(view(store, late).daysOverdue, 5);
  assert.equal(view(store, onTime).overdue, false);
  payThrough(store, late, 10000);
  assert.equal(view(store, late).overdue, false);
  store.close();
});

test('a bill can be edited until money moves against it, and every edit is in its history', () => {
  const store = newStore();
  const payable = bill(store);
  const edited = updatePayable(store, actors.maker, payable.id, {
    supplier: 'Manila Electric Company', invoiceNumber: 'INV-1001', billDate: '2026-10-01', dueDate: '2026-10-25',
    categoryId: payable.categoryId, description: 'October electricity', amount: 12000,
  }, { today: TODAY });
  assert.equal(edited.supplier, 'Manila Electric Company');
  assert.equal(edited.amount, 12000);
  assert.ok(edited.history.some(entry => entry.action === 'update'));
  requestFor(store, payable, 100);
  assert.throws(() => updatePayable(store, actors.maker, payable.id, { ...edited, amount: 13000 }, { today: TODAY }), /payment request/i);
  store.close();
});

test('voiding needs a reason and a releaser, and is refused once money has moved', () => {
  const store = newStore();
  const payable = bill(store);
  assert.throws(() => voidPayable(store, actors.maker, payable.id, { reason: 'Entered twice' }), /permission/);
  assert.throws(() => voidPayable(store, actors.approver, payable.id, { reason: 'x' }), /five characters/);
  const voided = voidPayable(store, actors.approver, payable.id, { reason: 'Entered twice' });
  assert.equal(voided.status, 'void');
  assert.equal(voided.voidReason, 'Entered twice');
  assert.throws(() => voidPayable(store, actors.approver, payable.id, { reason: 'Again please' }), /already void/i);

  const paid = bill(store);
  payThrough(store, paid, 100);
  assert.throws(() => voidPayable(store, actors.approver, paid.id, { reason: 'Entered twice' }), /payment/i);
  store.close();
});

test('bills are never deleted', () => {
  const store = newStore();
  const payable = bill(store);
  assert.throws(() => store.run('DELETE FROM payables WHERE id = ?', payable.id), /never deleted/);
  store.close();
});

test('the payables list filters by status, supplier, category, due dates and text, with totals', () => {
  const store = newStore();
  const meralco = bill(store);
  bill(store, { supplier: 'PLDT', categoryId: categoryId(store, 'COMMUNICATION'), dueDate: '2026-10-05', amount: 2500, description: 'Fiber internet' });
  const rent = bill(store, { supplier: 'Ayala Land', categoryId: categoryId(store, 'OFFICE-RENT'), dueDate: '2026-11-01', amount: 50000, description: 'November rent' });
  payThrough(store, rent, 50000);
  payThrough(store, meralco, 1000);

  const list = input => listPayables(store, actors.admin, input, { today: TODAY });
  assert.equal(list({}).rows.length, 3);
  assert.equal(list({}).outstanding, 9000 + 2500);
  assert.deepEqual(list({ status: 'overdue' }).rows.map(row => row.supplier), ['PLDT']);
  assert.deepEqual(list({ status: 'paid' }).rows.map(row => row.supplier), ['Ayala Land']);
  assert.deepEqual(list({ status: 'partial' }).rows.map(row => row.supplier), ['Meralco']);
  assert.deepEqual(list({ status: 'open' }).rows.map(row => row.supplier).sort(), ['Meralco', 'PLDT']);
  assert.deepEqual(list({ supplier: 'pld' }).rows.map(row => row.supplier), ['PLDT']);
  assert.deepEqual(list({ categoryId: categoryId(store, 'OFFICE-RENT') }).rows.map(row => row.supplier), ['Ayala Land']);
  assert.deepEqual(list({ dueFrom: '2026-10-10', dueTo: '2026-10-31' }).rows.map(row => row.supplier), ['Meralco']);
  assert.deepEqual(list({ text: 'fiber' }).rows.map(row => row.supplier), ['PLDT']);
  assert.throws(() => list({ status: 'bogus' }), /status/);
  store.close();
});

test('the summary gives outstanding, paid, due-soon and overdue bills for the dashboard', () => {
  const store = newStore();
  bill(store, { supplier: 'Late Co', dueDate: '2026-10-01', amount: 1000 });
  bill(store, { supplier: 'Soon Co', dueDate: '2026-10-20', amount: 2000 });
  bill(store, { supplier: 'Later Co', dueDate: '2026-12-31', amount: 4000 });
  const paid = bill(store, { supplier: 'Paid Co', dueDate: '2026-10-02', amount: 500 });
  payThrough(store, paid, 500);
  const voided = bill(store, { supplier: 'Void Co', dueDate: '2026-10-02', amount: 9999 });
  voidPayable(store, actors.admin, voided.id, { reason: 'Not ours' });

  const summary = payablesSummary(store, actors.admin, { today: TODAY });
  assert.equal(summary.outstanding, 7000);
  assert.equal(summary.paid, 500);
  assert.equal(summary.openCount, 3);
  assert.equal(summary.dueSoonDays, 7);
  assert.deepEqual(summary.overdue.map(row => row.supplier), ['Late Co']);
  assert.equal(summary.overdueAmount, 1000);
  assert.deepEqual(summary.dueSoon.map(row => row.supplier), ['Soon Co']);
  assert.equal(summary.dueSoonAmount, 2000);
  assert.equal(summary.alerts, 2);

  store.setConfig('dueSoonDays', 90);
  assert.deepEqual(payablesSummary(store, actors.admin, { today: TODAY }).dueSoon.map(row => row.supplier), ['Soon Co', 'Later Co']);
  assert.equal(payablesSummary(store, actors.requester, { today: TODAY }), null);
  store.close();
});

test('invoices and billing statements attach to a bill and download back', () => {
  const store = newStore();
  const payable = bill(store);
  const content = Buffer.from('%PDF-1.4 statement').toString('base64');
  const document = uploadPayableDocument(store, actors.maker, payable.id, { name: 'statement.pdf', mime: 'application/pdf', content });
  assert.equal(document.size, 18);
  assert.equal(view(store, payable).documents.length, 1);
  const back = getPayableDocument(store, actors.viewer, document.id);
  assert.equal(Buffer.from(back.content).toString(), '%PDF-1.4 statement');
  assert.throws(() => getPayableDocument(store, actors.requester, document.id), /permission/);
  assert.throws(() => uploadPayableDocument(store, actors.maker, payable.id, { name: 'x.html', mime: 'text/html', content }), /PDF or an image/);
  assert.throws(() => uploadPayableDocument(store, actors.maker, payable.id, { name: 'x.pdf', mime: 'application/pdf', content: '' }), /empty/);
  assert.throws(() => uploadPayableDocument(store, actors.viewer, payable.id, { name: 'x.pdf', mime: 'application/pdf', content }), /permission/);
  voidPayable(store, actors.approver, payable.id, { reason: 'Entered twice' });
  assert.throws(() => uploadPayableDocument(store, actors.maker, payable.id, { name: 'late.pdf', mime: 'application/pdf', content }), /void/i);
  store.close();
});

test('a maker sees the totals of a bill but only their own requests against it', () => {
  const store = newStore();
  const payable = bill(store);
  requestFor(store, payable, 1000, actors.maker2);
  const mine = requestFor(store, payable, 2000, actors.maker);
  const seen = view(store, payable, actors.maker);
  assert.equal(seen.pending, 3000);
  assert.deepEqual(seen.requests.map(request => request.id), [mine.id]);
  assert.equal(view(store, payable, actors.admin).requests.length, 2);
  store.close();
});
