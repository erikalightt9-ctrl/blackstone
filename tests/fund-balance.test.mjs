import test from 'node:test';
import assert from 'node:assert/strict';
import { newStore, actors } from './helpers.mjs';
import { dashboard } from '../src/search.mjs';
import { addUser, updateUser, shapeUser, login, session, SESSION_COOKIE } from '../src/auth.mjs';
import { setOpeningBalance } from '../src/pettycash.mjs';

const account = (store, username, role, seesFundBalance) => addUser(store, {
  username, fullName: `${username} name`, email: `${username}@example.test`, password: 'a long enough password', role, ...(seesFundBalance === undefined ? {} : { seesFundBalance }),
}, actors.admin);
const reload = (store, id) => shapeUser(store.get('SELECT * FROM users WHERE id = ?', id));

test('a requester sees the petty cash balance only when the administrator ticks it', async () => {
  const store = newStore();
  setOpeningBalance(store, actors.admin, { entryDate: '2026-09-01', amount: 25000, source: '', remarks: 'Opening fund' });
  const plain = await account(store, 'plainreq', 'requester');
  const ticked = await account(store, 'tickedreq', 'requester', true);
  assert.equal(plain.seesFundBalance, false, 'off unless ticked');

  const hidden = dashboard(store, reload(store, plain.id)).pettyCash;
  assert.equal(hidden.seesBalance, false);
  assert.equal(hidden.balance, undefined, 'the figure is left out of the payload entirely');

  const shown = dashboard(store, reload(store, ticked.id)).pettyCash;
  assert.deepEqual([shown.seesBalance, shown.seesFund, shown.balance], [true, false, 25000]);
  assert.equal(shown.replenishments, undefined, 'the balance only, never the fund records');
  // The tick travels with a signed-in session, as the website sees it.
  const { token } = await login(store, 'tickedreq', 'a long enough password', 'test-client');
  assert.equal(session(store, `${SESSION_COOKIE}=${token}`).user.seesFundBalance, true);

  // Ticking and unticking later, from the account form.
  const user = reload(store, plain.id);
  const after = updateUser(store, actors.admin, plain.id, { username: user.username, fullName: user.fullName, email: user.email, role: user.role, seesFundBalance: true });
  assert.equal(after.seesFundBalance, true);
  assert.equal(dashboard(store, reload(store, plain.id)).pettyCash.balance, 25000);
  assert.match(store.all("SELECT detail FROM audit WHERE action = 'update' AND entity_id = ?", plain.id).at(-1).detail, /seesFundBalance "false" to "true"/);
  // Saving without the field leaves the tick as it was.
  updateUser(store, actors.admin, plain.id, { username: user.username, fullName: 'Renamed', email: user.email, role: user.role });
  assert.equal(reload(store, plain.id).seesFundBalance, true);

  for (const actor of [actors.admin, actors.releaser, actors.viewer]) assert.equal(dashboard(store, actor).pettyCash.seesBalance, true, actor.role);
  assert.equal(dashboard(store, actors.maker).pettyCash.seesBalance, false);
  store.close();
});

test('the balance shown is cash on hand less approved petty cash not yet disbursed', async () => {
  const { draftPettyCash } = await import('./helpers.mjs');
  const { submitRequest, decideRequest } = await import('../src/requests.mjs');
  const store = newStore();
  setOpeningBalance(store, actors.admin, { entryDate: '2026-09-01', amount: 25000, source: '', remarks: 'Opening fund' });
  const request = draftPettyCash(store);
  submitRequest(store, actors.maker, request.id);
  let fund = dashboard(store, actors.admin).pettyCash;
  assert.deepEqual([fund.balance, fund.onHand, fund.committed], [25000, 25000, 0], 'a request awaiting approval does not count');
  decideRequest(store, actors.signatory, request.id, 'approve', {});
  fund = dashboard(store, actors.admin).pettyCash;
  assert.deepEqual([fund.balance, fund.onHand, fund.committed], [21500, 25000, 3500], 'an approval lowers it at once');
  store.close();
});
