import test from 'node:test';
import assert from 'node:assert/strict';
import { newStore, actors } from './helpers.mjs';
import { setOpeningBalance, addReplenishment, ledger, listReplenishments } from '../src/pettycash.mjs';
import { dashboard } from '../src/search.mjs';

test('a Releaser adds a replenishment in one step and the balance rises at once', () => {
  const store = newStore();
  setOpeningBalance(store, actors.admin, { entryDate: '2026-12-01', amount: 20000, source: '', remarks: '' });
  const added = addReplenishment(store, actors.releaser, { entryDate: '2026-12-14', amount: 5000.5, source: 'Check 1234', remarks: 'Top up' });
  assert.equal(added.status, 'funded');
  assert.equal(dashboard(store, actors.admin).pettyCash.balance, 25000.5);
  const entry = ledger(store).entries.find(e => e.reference === added.number);
  assert.equal(entry.type, 'replenishment');
  assert.match(entry.description, /Check 1234 - Top up/);
  assert.equal(listReplenishments(store).find(r => r.id === added.id).status, 'funded');
  store.close();
});

test('only the Administrator and Releasers add replenishments, with a positive amount', () => {
  const store = newStore();
  const input = { entryDate: '2026-12-14', amount: 100, source: '', remarks: '' };
  for (const who of ['maker', 'requester', 'signatory', 'encoder', 'viewer']) assert.throws(() => addReplenishment(store, actors[who], input), /permission/, who);
  assert.throws(() => addReplenishment(store, actors.admin, { ...input, amount: 0 }));
  store.close();
});
