import test from 'node:test';
import assert from 'node:assert/strict';
import { newStore, actors, demoBankAccount, draftPettyCash } from './helpers.mjs';
import { createBankRecord, openBankAccount } from '../src/bank.mjs';
import { createBank } from '../src/accounts.mjs';
import { submitRequest, decideRequest, getRequest, createRequest, cancelRequest } from '../src/requests.mjs';
import { setOpeningBalance, disburse } from '../src/pettycash.mjs';
import { addExpense, submitLiquidation, verifyLiquidation, returnLiquidation } from '../src/liquidation.mjs';
import { dashboard, listRequests } from '../src/search.mjs';
import { getDocument } from '../src/documents.mjs';
import { PETTY_CASH_FUND_ROLES } from '../src/defaults.mjs';

const pdf = name => ({ name, mime: 'application/pdf', content: Buffer.from('%PDF-1.4 x').toString('base64') });

test('an Encoder encodes bank records but does not manage the bank accounts', () => {
  const store = newStore();
  const account = demoBankAccount(store);
  openBankAccount(store, actors.encoder, { accountId: account.id, entryDate: '2026-12-01', balance: 1000, remarks: '' });
  const entry = createBankRecord(store, actors.encoder, { accountId: account.id, entryDate: '2026-12-10', reference: 'DS-1', type: 'Deposit', description: 'Collection', debit: 0, credit: 1000, remarks: '' });
  assert.equal(entry.createdBy ?? entry.recordedBy ?? actors.encoder.fullName, actors.encoder.fullName);
  assert.throws(() => createBank(store, actors.encoder, { name: 'Another Bank' }), /permission/);
  store.close();
});

test('an Encoder sees the petty cash balance but not the fund records', () => {
  const store = newStore();
  setOpeningBalance(store, actors.admin, { entryDate: '2026-09-01', amount: 25000, source: '', remarks: 'Opening fund' });
  const fund = dashboard(store, actors.encoder).pettyCash;
  assert.deepEqual([fund.seesBalance, fund.seesFund, fund.balance], [true, false, 25000]);
  assert.ok(!PETTY_CASH_FUND_ROLES.includes('encoder'), 'the fund screen and ledger stay closed');
  store.close();
});

test('an Encoder reads every liquidation with its report and receipts, and changes nothing', () => {
  const store = newStore();
  setOpeningBalance(store, actors.admin, { entryDate: '2026-09-01', amount: 25000, source: '', remarks: 'Opening fund' });
  const request = draftPettyCash(store);
  submitRequest(store, actors.maker, request.id);
  decideRequest(store, actors.signatory, request.id, 'approve', {});
  disburse(store, actors.releaser, request.id, { entryDate: '2026-09-20', receivedBy: 'Ana Maker', remarks: '' });
  addExpense(store, actors.maker, request.id, { expenseDate: '2026-09-21', description: 'Taxi fare', amount: 3500, receipt: pdf('or.pdf') });
  submitLiquidation(store, actors.maker, request.id, { report: pdf('report.pdf') });

  assert.ok(listRequests(store, actors.encoder, {}).rows.some(r => r.id === request.id), 'sees requests filed by others');
  const view = getRequest(store, actors.encoder, request.id);
  assert.deepEqual([view.liquidation.released, view.liquidation.spent, view.liquidation.tallies], [3500, 3500, true]);
  assert.deepEqual([view.liquidation.canEdit, view.liquidation.canReview], [false, false]);
  assert.deepEqual(view.actions, [], 'no buttons');
  assert.ok(getDocument(store, actors.encoder, view.liquidation.report.id), 'may open the report');
  assert.ok(getDocument(store, actors.encoder, view.liquidation.expenses[0].receiptId), 'and each receipt');

  assert.throws(() => verifyLiquidation(store, actors.encoder, request.id, { originalsReceived: true }), /permission/);
  assert.throws(() => returnLiquidation(store, actors.encoder, request.id, { remarks: 'Please correct this' }), /permission/);
  assert.throws(() => cancelRequest(store, actors.encoder, request.id, { reason: 'Not mine to cancel' }), /permission/);
  assert.throws(() => createRequest(store, actors.encoder, { kind: 'petty_cash' }), /permission|Invalid/);
  store.close();
});
