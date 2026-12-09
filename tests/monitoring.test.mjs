import test from 'node:test';
import assert from 'node:assert/strict';
import { newStore, actors, categoryId, draftPayment, draftPettyCash } from './helpers.mjs';
import { submitRequest, decideRequest } from '../src/requests.mjs';
import { releasePayment } from '../src/payments.mjs';
import { setOpeningBalance, disburse, recordReturn, recordAdjustment, createReplenishment, decideReplenishment, fundReplenishment, periodSummary } from '../src/pettycash.mjs';
import { createPayable } from '../src/payables.mjs';
import { dashboard } from '../src/search.mjs';
import { runReport, reportsFor } from '../src/reports.mjs';

function cashOut(store, date, amount) {
  const request = draftPettyCash(store, { dateRequested: date, lines: [{ particulars: 'Taxi', quantity: 1, unitAmount: amount, categoryId: categoryId(store, 'TRANSPORTATION') }] });
  submitRequest(store, actors.maker, request.id);
  decideRequest(store, actors.signatory, request.id, 'approve', {});
  disburse(store, actors.releaser, request.id, { entryDate: date, receivedBy: 'Ana', remarks: '' });
  return request;
}
function replenish(store, date, amount) {
  const replenishment = createReplenishment(store, actors.releaser, { entryDate: date, amount, source: 'BDO', remarks: '' });
  decideReplenishment(store, actors.approver, replenishment.id, true);
  fundReplenishment(store, actors.releaser, replenishment.id, { entryDate: date, remarks: '' });
}

function fund() {
  const store = newStore();
  setOpeningBalance(store, actors.admin, { entryDate: '2026-09-01', amount: 10000, source: '', remarks: 'Opening' });
  cashOut(store, '2026-09-10', 2000);
  replenish(store, '2026-09-30', 2000);
  cashOut(store, '2026-10-05', 1500);
  const returned = cashOut(store, '2026-10-06', 500);
  recordReturn(store, actors.releaser, returned.id, { entryDate: '2026-10-07', amount: 200, reason: 'Unused fare' });
  recordAdjustment(store, actors.admin, { entryDate: '2026-10-08', amount: 50, reason: 'Count shortage', direction: 'out' });
  replenish(store, '2026-10-20', 1000);
  cashOut(store, '2026-11-02', 300);
  return store;
}

test('the petty cash period summary reconciles beginning, replenishments, expenses and ending balance', () => {
  const store = fund();
  const october = periodSummary(store, { from: '2026-10-01', to: '2026-10-31' });
  assert.equal(october.beginning, 10000);
  assert.equal(october.replenishments, 1000);
  assert.equal(october.expenses, 2000);
  assert.equal(october.otherIn, 200);
  assert.equal(october.otherOut, 50);
  assert.equal(october.ending, 9150);
  assert.equal(october.ending, october.beginning + october.replenishments + october.otherIn - october.expenses - october.otherOut);

  const all = periodSummary(store, {});
  assert.equal(all.beginning, 0);
  assert.equal(all.replenishments, 13000, 'the opening funding counts as money put into the fund');
  assert.equal(all.ending, 8850);
  store.close();
});

test('the petty cash ledger report carries the period summary in its totals', () => {
  const store = fund();
  const report = runReport(store, actors.admin, 'petty-cash-ledger', { from: '2026-10-01', to: '2026-10-31' });
  assert.equal(report.totals.beginning, 10000);
  assert.equal(report.totals.ending, 9150);
  store.close();
});

test('the expense report buckets by day, week, month or year', () => {
  const store = fund();
  const months = runReport(store, actors.admin, 'by-period', { period: 'month', kind: 'petty_cash' });
  assert.deepEqual(months.rows.map(row => [row.bucket, row.amount]), [['2026-09', 2000], ['2026-10', 2000], ['2026-11', 300]]);
  assert.equal(months.title, 'Expenses by Period');
  const years = runReport(store, actors.admin, 'by-period', { period: 'year' });
  assert.deepEqual(years.rows.map(row => row.bucket), ['2026']);
  const weeks = runReport(store, actors.admin, 'by-period', { period: 'week' });
  assert.ok(weeks.rows.every(row => /^2026-W\d{2}$/.test(row.bucket)), weeks.rows.map(row => row.bucket).join());
  const days = runReport(store, actors.admin, 'by-period', {});
  assert.equal(days.rows[0].bucket, '2026-09-10');
  assert.throws(() => runReport(store, actors.admin, 'by-period', { period: 'fortnight' }));
  store.close();
});

function bills() {
  const store = newStore();
  const make = (supplier, dueDate, amount) => createPayable(store, actors.maker, {
    supplier, invoiceNumber: '', billDate: '2020-01-01', dueDate, categoryId: categoryId(store, 'UTILITIES'), description: '', amount,
  });
  make('Current Co', '2099-01-01', 100);
  make('Thirty Co', addDaysFromToday(-10), 200);
  make('Ninety Plus Co', addDaysFromToday(-120), 400);
  return store;
}
const addDaysFromToday = days => {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(new Date());
  return new Date(Date.parse(`${today}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
};

test('the payables register and ageing reports list what is owed and how late it is', () => {
  const store = bills();
  const register = runReport(store, actors.admin, 'payables-register', {});
  assert.equal(register.rows.length, 3);
  assert.equal(register.totals.balance, 700);

  const ageing = runReport(store, actors.admin, 'payables-aging', {});
  const bucket = supplier => ageing.rows.find(row => row.supplier === supplier);
  assert.equal(bucket('Current Co').current, 100);
  assert.equal(bucket('Thirty Co').d1to30, 200);
  assert.equal(bucket('Ninety Plus Co').over90, 400);
  assert.equal(ageing.totals.over90, 400);
  assert.equal(ageing.totals.balance, 700);
  // The Reports page offers request statuses; they mean nothing for a bill and are ignored.
  assert.equal(runReport(store, actors.admin, 'payables-register', { status: 'submitted' }).rows.length, 3);
  store.close();
});

test('payables reports are offered only to those who may see the register', () => {
  const store = bills();
  assert.ok(reportsFor(actors.viewer).some(report => report.id === 'payables-aging'));
  assert.ok(!reportsFor(actors.requester).some(report => report.id === 'payables-register'));
  assert.throws(() => runReport(store, actors.requester, 'payables-aging', {}), /permission/);
  store.close();
});

test('the dashboard carries payables, alerts and the expense breakdown by category', () => {
  const store = bills();
  const paid = draftPayment(store);
  submitRequest(store, actors.maker, paid.id);
  decideRequest(store, actors.signatory, paid.id, 'approve', {});
  releasePayment(store, actors.releaser, paid.id, { method: 'Cash', bank: '', checkNumber: '', checkDate: '', amount: 850, payee: 'Metro', datePrepared: '2026-09-22', dateReleased: '2026-09-23', receivedBy: 'Metro', remarks: '' });

  const board = dashboard(store, actors.admin);
  assert.equal(board.payables.outstanding, 700);
  assert.equal(board.payables.overdue.length, 2);
  assert.equal(board.payables.alerts, 2);
  assert.deepEqual(board.categories.map(row => row.name), ['Office Supplies', 'Freight & Delivery']);
  assert.equal(board.categories[0].amount, 500);
  assert.equal(dashboard(store, actors.requester).payables, null);
  store.close();
});
