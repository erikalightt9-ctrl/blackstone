import test from 'node:test';
import assert from 'node:assert/strict';
import { newStore, actors, draftPayment, draftPettyCash } from './helpers.mjs';
import { submitRequest, decideRequest, cancelRequest, getRequest, verifyBankDetails, addComment, createRequest } from '../src/requests.mjs';
import { releasePayment } from '../src/payments.mjs';
import { disburse } from '../src/pettycash.mjs';
import { listBankRecords } from '../src/bank.mjs';
import { listPayables } from '../src/payables.mjs';
import { listRequests, dashboard } from '../src/search.mjs';
import { uploadDocument, getDocument, disposition } from '../src/documents.mjs';
import { userUpdateSchema } from '../src/schema.mjs';
import { ROLES, ROLE_LABELS, ACCOUNTING_COPY_ROLES } from '../src/defaults.mjs';

const submitted = (store, draft = draftPayment) => {
  const request = draft(store);
  submitRequest(store, actors.maker, request.id);
  return request;
};

test('Approver is a role an account can be given, separate from Releaser', () => {
  assert.equal(ROLE_LABELS.signatory, 'Approver');
  assert.equal(ROLE_LABELS.approver, 'Releaser');
  assert.deepEqual(ROLES.filter(role => !ROLE_LABELS[role]), []);
  assert.equal(userUpdateSchema.parse({ username: 'gina', fullName: 'Gina', email: 'gina@example.test', role: 'signatory' }).role, 'signatory');
});

test('an approver sees every request and approves, rejects and comments', () => {
  const store = newStore();
  const request = submitted(store);
  assert.equal(listRequests(store, actors.signatory, {}).total, 1);
  assert.deepEqual(getRequest(store, actors.signatory, request.id).actions.sort(), ['approve', 'reject']);
  addComment(store, actors.signatory, request.id, { text: 'Looks right.' });
  const approved = decideRequest(store, actors.signatory, request.id, 'approve', {});
  assert.equal(approved.status, 'approved');
  assert.equal(approved.approver.name, 'Gina Signatory');
  assert.ok(approved.history.some(entry => entry.detail === 'Approved by Gina Signatory'));
  assert.deepEqual(approved.actions, [], 'nothing further is theirs to do');
  const cash = submitted(store, draftPettyCash);
  assert.equal(decideRequest(store, actors.signatory, cash.id, 'reject', { remarks: 'No receipt' }).status, 'rejected');
});

test('an approver never moves money, files, cancels or attaches', () => {
  const store = newStore();
  const request = submitted(store);
  decideRequest(store, actors.signatory, request.id, 'approve', {});
  const who = actors.signatory;
  assert.throws(() => releasePayment(store, who, request.id, {}), /permission/);
  assert.throws(() => disburse(store, who, request.id, {}), /permission/);
  assert.throws(() => verifyBankDetails(store, who, request.id), /permission/);
  assert.throws(() => cancelRequest(store, who, request.id, { reason: 'No longer needed' }), /permission/);
  assert.throws(() => createRequest(store, who, {}), /permission/);
  assert.throws(() => uploadDocument(store, who, request.id, {}), /permission/);
  assert.throws(() => listBankRecords(store, who, {}), /permission/);
  assert.throws(() => listPayables(store, who, {}), /permission/);
  assert.equal(dashboard(store, who).pettyCash.balance, undefined);
});

test('someone who prepared a request cannot approve it after becoming an approver', () => {
  const store = newStore();
  const request = submitted(store);
  const promoted = { ...actors.maker, role: 'signatory' };
  assert.deepEqual(getRequest(store, promoted, request.id).actions, []);
  assert.throws(() => decideRequest(store, promoted, request.id, 'approve', {}), /cannot also approve/);
});

test('a viewer prints every copy and opens attached documents', () => {
  const store = newStore();
  const request = submitted(store);
  assert.ok(ACCOUNTING_COPY_ROLES.includes('viewer'));
  assert.ok(!ACCOUNTING_COPY_ROLES.includes('maker'));
  const [attached] = getRequest(store, actors.viewer, request.id).documents;
  const document = getDocument(store, actors.viewer, attached.id);
  assert.match(disposition(document, true), /^inline;/);
  assert.match(disposition(document, false), /^attachment;/);
  assert.match(disposition({ name: 'x.html', mime: 'text/html' }, true), /^attachment;/, 'only PDFs and images open in the browser');
  assert.deepEqual(getRequest(store, actors.viewer, request.id).actions, [], 'printing changes nothing else');
});
