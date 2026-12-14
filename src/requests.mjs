import { randomUUID } from 'node:crypto';
import { DECIDER_ROLES } from './defaults.mjs';
import { createRequestSchema, requestSchema, decisionSchema, cancelSchema, commentSchema } from './schema.mjs';
import { AppError, permit, found } from './errors.mjs';
import { toCentavos, toPeso, lineAmountCentavos, sumCentavos } from './money.mjs';
import { requireActiveCategory } from './categories.mjs';
import { nextNumber } from './numbering.mjs';
import { transition, availableActions, isEditable, STATUS_LABELS, KIND_LABELS, ACTIONS } from './workflow.mjs';
import { shapeLiquidation } from './liquidation.mjs';
import { checkPayableLink } from './payables.mjs';

export const MAKER_ROLES = ['admin', 'maker', 'requester'];
// Methods that send money to a bank account, so the account must be named and then verified.
export const TRANSFER_METHODS = ['Bank Transfer', 'Online Payment'];
export const isTransfer = method => TRANSFER_METHODS.includes(method);
const NUMBER_FORMAT = { payment: 'paymentNumberFormat', petty_cash: 'pettyCashNumberFormat' };

// Makers see the requests they prepared. Approvers, viewers and administrators
// see every request, because approval and payment are their work.
export const seesAllRequests = actor => ['admin', 'approver', 'signatory', 'encoder', 'viewer'].includes(actor.role);
function assertVisible(actor, row) {
  if (!seesAllRequests(actor) && row.maker_id !== actor.id) throw new AppError('Request not found.', 404);
  return row;
}

export function shapeLine(row) {
  return {
    id: row.id, particulars: row.particulars, quantity: row.quantity,
    unitAmount: toPeso(row.unit_cents), amount: toPeso(row.amount_cents),
    categoryId: row.category_id, categoryCode: row.code ?? '', categoryName: row.name ?? '',
  };
}
export function linesOf(store, requestId) {
  return store.all('SELECT l.*, c.code, c.name FROM request_lines l JOIN categories c ON c.id = l.category_id WHERE l.request_id = ? ORDER BY l.position', requestId).map(shapeLine);
}

export function shapeRequest(store, row, actor = null) {
  const request = {
    id: row.id, kind: row.kind, kindLabel: KIND_LABELS[row.kind], number: row.number,
    status: row.status, statusLabel: STATUS_LABELS[row.status],
    dateRequested: row.date_requested, requestedBy: row.requested_by, payee: row.payee, purpose: row.purpose,
    finalApprover: row.final_approver, total: toPeso(row.total_cents),
    currency: row.currency || 'PHP', dueDate: row.due_date || '', paymentDate: row.payment_date || '', remarks: row.remarks || '',
    paymentMethod: row.payment_method || '', payeeBank: row.payee_bank || '', payeeAccountName: row.payee_account_name || '',
    payeeAccountNumber: row.payee_account_number || '',
    bankVerified: row.bank_verified_at ? { by: row.bank_verified_by, at: row.bank_verified_at } : null,
    payableId: row.payable_id || '',
    payableNumber: row.payable_id ? (store.get('SELECT number FROM payables WHERE id = ?', row.payable_id)?.number ?? '') : '',
    maker: { id: row.maker_id, name: row.maker_name },
    approver: row.approver_id ? { id: row.approver_id, name: row.approver_name } : null,
    createdAt: row.created_at, updatedAt: row.updated_at, submittedAt: row.submitted_at,
    decidedAt: row.decided_at, decisionRemarks: row.decision_remarks,
    previousStatus: row.previous_status, cancelledBy: row.cancelled_by, cancelledAt: row.cancelled_at,
    cancelReason: row.cancel_reason, settledAt: row.settled_at,
    cancelled: row.status === 'cancelled',
    lines: linesOf(store, row.id),
    documents: store.all('SELECT id, name, mime, size, uploaded_by AS uploadedBy, uploaded_at AS uploadedAt FROM documents WHERE request_id = ? ORDER BY uploaded_at', row.id),
    history: store.history('request', row.id),
    comments: store.history('request', row.id).filter(entry => entry.action === 'comment').map(entry => ({ id: entry.id, at: entry.at, actor: entry.actor, text: entry.detail })),
  };
  const payment = store.get('SELECT * FROM payments WHERE request_id = ?', row.id);
  if (payment) request.payment = shapePayment(payment);
  if (row.kind === 'payment') {
    request.checks = store.all('SELECT * FROM payment_releases WHERE request_id = ? ORDER BY position', row.id)
      .map(check => ({ ...shapeCheck(check), history: store.history('check', check.id) }));
    const figures = paymentFigures(store, row.id);
    request.paymentSummary = {
      approved: toPeso(row.total_cents), released: toPeso(figures.releasedCents), prepared: toPeso(figures.preparedCents),
      remaining: toPeso(Math.max(row.total_cents - figures.releasedCents, 0)),
      available: toPeso(Math.max(row.total_cents - figures.committedCents, 0)),
      cancelled: toPeso(figures.cancelledCents), refunded: toPeso(figures.refundedCents),
    };
    request.refunds = store.all(`SELECT f.*, d.name AS document_name FROM payment_refunds f LEFT JOIN documents d ON d.id = f.document_id
      WHERE f.request_id = ? ORDER BY f.recorded_at`, row.id).map(f => ({
      id: f.id, amount: toPeso(f.amount_cents), dateReceived: f.date_received, reference: f.reference, remarks: f.remarks,
      documentId: f.document_id, documentName: f.document_name || '', recordedBy: f.recorded_by, recordedAt: f.recorded_at,
    }));
  }
  const ledger = store.all('SELECT id, entry_date AS entryDate, reference, type, description, in_cents, out_cents, balance_cents, actor FROM ledger WHERE request_id = ? ORDER BY seq', row.id);
  if (ledger.length) request.ledger = ledger.map(e => ({ ...e, in: toPeso(e.in_cents), out: toPeso(e.out_cents), balance: toPeso(e.balance_cents) }));
  if (actor) {
    // Ownership narrows the role's actions: only the maker submits their own request, and
    // the maker of a request is never offered the decision on it.
    const own = row.maker_id === actor.id;
    request.actions = availableActions(row.kind, row.status, actor.role)
      .filter(action => (action === 'submit' ? own : !(own && ['approve', 'reject', 'verify-bank'].includes(action))))
      .filter(action => action !== 'verify-bank' || (isTransfer(row.payment_method) && !row.bank_verified_at));
    request.liquidation = shapeLiquidation(store, row, actor);
    if (row.kind === 'payment') {
      const { handedOverCents: releasedCents, refundedCents } = paymentFigures(store, row.id);
      // Money that came back is recorded by the people who release it, whatever the status.
      if (['admin', 'approver'].includes(actor.role) && releasedCents > refundedCents) request.actions.push('refund');
      request.canCancelChecks = actor.role === 'admin';
      request.canSignChecks = ['admin', 'signatory'].includes(actor.role) && ['approved', 'partial'].includes(row.status);
    }
    // Once liquidated the figures are closed: no more returns or refunds.
    if (request.liquidation?.status === 'liquidated') request.actions = request.actions.filter(action => !['return', 'refund'].includes(action));
    request.canEdit = row.status === 'draft' && own;
  }
  return request;
}
// A check is prepared, signed, then released (a transfer skips signing); a cancelled one
// stays on file (see payments.mjs).
export const CHECK_STATUS_LABELS = { prepared: 'Prepared, awaiting signature', signed: 'Signed, ready for release', released: 'Released', cancelled: 'CANCELLED' };
export const shapeCheck = row => ({
  id: row.id, requestId: row.request_id, number: row.position, status: row.status, statusLabel: CHECK_STATUS_LABELS[row.status] || row.status,
  method: row.method, bank: row.bank, checkNumber: row.check_number, checkDate: row.check_date, amount: toPeso(row.amount_cents),
  payee: row.payee, datePrepared: row.date_prepared, preparedBy: row.prepared_by,
  dateReleased: row.date_released, releasedBy: row.released_by, receivedBy: row.received_by, remarks: row.remarks,
  recordedBy: row.recorded_by, recordedAt: row.recorded_at,
  cancelled: row.status === 'cancelled' ? { by: row.cancelled_by, at: row.cancelled_at, reason: row.cancel_reason, previousStatus: row.previous_status } : null,
  replacesId: row.replaces_id || '',
  signed: row.signed_by ? { by: row.signed_by, date: row.date_signed, recordedBy: row.signed_recorded_by, at: row.signed_recorded_at } : null,
});
// What a request's checks add up to: released (handed over), prepared (written, not yet handed
// over) and committed (both), cancelled ones excluded.
export function paymentFigures(store, requestId) {
  const sum = status => store.get('SELECT COALESCE(SUM(amount_cents), 0) AS n FROM payment_releases WHERE request_id = ? AND status = ?', requestId, status).n;
  // A signed check counts as released for the request: the Approver's "Signed" makes it
  // Fully Released. handedOverCents is what has actually reached the payee.
  const handedOverCents = sum('released');
  const releasedCents = handedOverCents + sum('signed');
  const preparedCents = sum('prepared');
  const refundedCents = store.get('SELECT COALESCE(SUM(amount_cents), 0) AS n FROM payment_refunds WHERE request_id = ?', requestId).n;
  return { releasedCents, handedOverCents, preparedCents, committedCents: releasedCents + preparedCents, cancelledCents: sum('cancelled'), refundedCents };
}

export const shapePayment = row => ({
  id: row.id, requestId: row.request_id, method: row.method, bank: row.bank, checkNumber: row.check_number,
  checkDate: row.check_date, amount: toPeso(row.amount_cents), payee: row.payee, datePrepared: row.date_prepared,
  dateReleased: row.date_released, releasedBy: row.released_by, receivedBy: row.received_by,
  remarks: row.remarks, recordedBy: row.recorded_by, recordedAt: row.recorded_at,
});

// The currencies a Payment Request may be filed in. Only codes and names: nothing about the
// company's bank accounts, so every user who files requests may have the list.
export const requestCurrencies = store => store.all('SELECT code, name, symbol, decimals FROM currencies WHERE active = 1 ORDER BY code = \'PHP\' DESC, code');

export function requestRow(store, id) { return found(store.get('SELECT * FROM requests WHERE id = ?', id), 'Request'); }
export function getRequest(store, actor, id) { return shapeRequest(store, assertVisible(actor, requestRow(store, id)), actor); }

function priceLines(store, lines) {
  return lines.map((line, index) => {
    const category = requireActiveCategory(store, line.categoryId);
    const unitCents = toCentavos(line.unitAmount);
    return { id: randomUUID(), position: index + 1, particulars: line.particulars, quantity: line.quantity, unitCents, amountCents: lineAmountCentavos(line.quantity, unitCents), categoryId: category.id };
  });
}
function writeLines(store, requestId, priced) {
  store.run('DELETE FROM request_lines WHERE request_id = ?', requestId);
  for (const line of priced) {
    store.run('INSERT INTO request_lines(id, request_id, position, particulars, quantity, unit_cents, amount_cents, category_id) VALUES(?,?,?,?,?,?,?,?)',
      line.id, requestId, line.position, line.particulars, line.quantity, line.unitCents, line.amountCents, line.categoryId);
  }
  const total = sumCentavos(priced.map(line => line.amountCents));
  store.run('UPDATE requests SET total_cents = ? WHERE id = ?', total, requestId);
  return total;
}
function assertFinalApprover(store, name) {
  const approvers = store.config().finalApprovers;
  if (!approvers.includes(name)) throw new AppError(`"${name}" is not an authorized final approver. Choose one of: ${approvers.join(', ')}.`);
  return name;
}

// Petty cash is paid from the peso fund, so it carries none of a Payment Request's payment details.
function paymentDetails(store, kind, value) {
  if (kind !== 'payment') return { currency: 'PHP', dueDate: '', paymentDate: '', remarks: value.remarks, paymentMethod: '', payeeBank: '', payeeAccountName: '', payeeAccountNumber: '' };
  const currency = store.get('SELECT code, active FROM currencies WHERE code = ?', value.currency);
  if (!currency) throw new AppError(`${value.currency} is not on the currency list. Ask an administrator to add it under Currencies.`);
  if (!currency.active) throw new AppError(`${value.currency} is not in use. Choose another currency or ask an administrator to reactivate it.`);
  if (value.payableId && value.currency !== 'PHP') throw new AppError('A request that pays a bill on the payables register is in pesos, like the bill.');
  const transfer = isTransfer(value.paymentMethod);
  return {
    currency: value.currency, dueDate: value.dueDate, paymentDate: value.paymentDate, remarks: value.remarks, paymentMethod: value.paymentMethod,
    // Bank details belong only to a transfer; a check or cash payment does not keep stale ones.
    payeeBank: transfer ? value.payeeBank : '', payeeAccountName: transfer ? value.payeeAccountName : '', payeeAccountNumber: transfer ? value.payeeAccountNumber : '',
  };
}
const DETAIL_COLUMNS = 'currency = ?, due_date = ?, payment_date = ?, remarks = ?, payment_method = ?, payee_bank = ?, payee_account_name = ?, payee_account_number = ?';
const detailValues = d => [d.currency, d.dueDate, d.paymentDate, d.remarks, d.paymentMethod, d.payeeBank, d.payeeAccountName, d.payeeAccountNumber];

export function createRequest(store, actor, input) {
  permit(actor, MAKER_ROLES);
  const value = createRequestSchema.parse(input);
  return store.transaction(() => {
    assertFinalApprover(store, value.finalApprover);
    const details = paymentDetails(store, value.kind, value);
    const priced = priceLines(store, value.lines);
    checkPayableLink(store, actor, { kind: value.kind, payableId: value.payableId, totalCents: sumCentavos(priced.map(line => line.amountCents)) });
    const now = new Date().toISOString();
    const { number } = nextNumber(store, store.config()[NUMBER_FORMAT[value.kind]], value.dateRequested);
    const id = randomUUID();
    store.run(`INSERT INTO requests(id, kind, number, status, date_requested, requested_by, payee, purpose, final_approver, total_cents, maker_id, maker_name, created_at, updated_at, payable_id)
      VALUES(?,?,?,'draft',?,?,?,?,?,0,?,?,?,?,?)`, id, value.kind, number, value.dateRequested, value.requestedBy, value.payee, value.purpose, value.finalApprover, actor.id, actor.fullName, now, now, value.payableId || null);
    store.run(`UPDATE requests SET ${DETAIL_COLUMNS} WHERE id = ?`, ...detailValues(details), id);
    writeLines(store, id, priced);
    store.log(actor, 'create', 'request', id, { status: 'draft', detail: `${KIND_LABELS[value.kind]} ${number} created` });
    return getRequest(store, actor, id);
  });
}

export function updateRequest(store, actor, id, input) {
  permit(actor, MAKER_ROLES);
  const value = requestSchema.parse(input);
  return store.transaction(() => {
    const row = assertVisible(actor, requestRow(store, id));
    // Read access is wide; write access to a maker's own words and figures is not. An
    // administrator reviews and comments, but never rewrites what the maker submitted.
    if (row.maker_id !== actor.id) throw new AppError('Only the maker who prepared this request may edit it. Leave a comment for them instead.', 403);
    if (!isEditable(row.status)) throw new AppError(`A ${STATUS_LABELS[row.status]} request can no longer be edited. Cancel it and file a new request if a correction is needed.`, 409);
    assertFinalApprover(store, value.finalApprover);
    const priced = priceLines(store, value.lines);
    // The bill a request pays is fixed when it is filed. An edit that leaves the link out, or
    // sends it blank, keeps it; an edit cannot move the request to another bill.
    const payableId = row.payable_id || null;
    if (value.payableId && value.payableId !== payableId) throw new AppError('A request cannot be moved to a different bill. Cancel it and file a new one from the bill.', 409);
    const details = paymentDetails(store, row.kind, { ...value, payableId });
    checkPayableLink(store, actor, { kind: row.kind, payableId, totalCents: sumCentavos(priced.map(line => line.amountCents)), requestId: id });
    const before = shapeRequest(store, row);
    store.run('UPDATE requests SET date_requested = ?, requested_by = ?, payee = ?, purpose = ?, final_approver = ?, payable_id = ?, updated_at = ? WHERE id = ?',
      value.dateRequested, value.requestedBy, value.payee, value.purpose, value.finalApprover, payableId, new Date().toISOString(), id);
    store.run(`UPDATE requests SET ${DETAIL_COLUMNS} WHERE id = ?`, ...detailValues(details), id);
    writeLines(store, id, priced);
    const after = shapeRequest(store, requestRow(store, id));
    store.log(actor, 'update', 'request', id, { status: 'draft', detail: 'Draft request edited', before, after });
    return getRequest(store, actor, id);
  });
}

export function submitRequest(store, actor, id) {
  permit(actor, MAKER_ROLES);
  return store.transaction(() => {
    const row = assertVisible(actor, requestRow(store, id));
    if (row.maker_id !== actor.id) throw new AppError('Only the maker who prepared this request may submit it.', 403);
    const status = transition(row.kind, 'submit', row.status);
    if (!store.get('SELECT COUNT(*) AS n FROM request_lines WHERE request_id = ?', id).n) throw new AppError('Add at least one expense line before submitting.');
    if (row.kind === 'payment') assertReadyToSubmit(store, row);
    const at = new Date().toISOString();
    store.run('UPDATE requests SET status = ?, submitted_at = ?, updated_at = ? WHERE id = ?', status, at, at, id);
    store.log(actor, 'submit', 'request', id, { status, detail: `${KIND_LABELS[row.kind]} ${row.number} submitted for approval` });
    return getRequest(store, actor, id);
  });
}

// What a Payment Request must carry before it goes for approval. A draft may be saved without
// any of it; the first missing item is named, so the maker knows what to fill in.
function assertReadyToSubmit(store, row) {
  const transfer = isTransfer(row.payment_method);
  const missing = [
    [!row.payee, 'the payee or vendor name'],
    [!row.purpose, 'the payment purpose'],
    [!row.payment_method, 'the payment method'],
    [!row.due_date, 'the due date'],
    [!row.payment_date, 'the requested payment date'],
    [transfer && !row.payee_bank, "the payee's bank"],
    [transfer && !row.payee_account_name, 'the bank account name'],
    [transfer && !row.payee_account_number, 'the bank account number'],
  ].find(([absent]) => absent);
  if (missing) throw new AppError(`Add ${missing[1]} before submitting.`);
  if (!store.get('SELECT COUNT(*) AS n FROM documents WHERE request_id = ?', row.id).n) throw new AppError('Attach at least one supporting document before submitting.');
}

// The releaser confirms the payee's bank account before a transfer is released. Recorded with
// their name and the time; the maker of the request can never verify their own details.
export function verifyBankDetails(store, actor, id) {
  permit(actor, ['admin', 'approver']);
  return store.transaction(() => {
    const row = requestRow(store, id);
    transition(row.kind, 'verify-bank', row.status);
    if (row.maker_id === actor.id) throw new AppError('The maker of a request cannot verify its bank details. Another releaser must check them.', 403);
    if (!isTransfer(row.payment_method)) throw new AppError('Bank details are verified only for a bank transfer or online payment.', 409);
    if (row.bank_verified_at) throw new AppError(`These bank details were already verified by ${row.bank_verified_by}.`, 409);
    const at = new Date().toISOString();
    store.run('UPDATE requests SET bank_verified_by = ?, bank_verified_at = ?, updated_at = ? WHERE id = ?', actor.fullName, at, at, id);
    store.log(actor, 'verify-bank', 'request', id, { status: row.status, detail: `Bank details verified: ${row.payee_bank}, ${row.payee_account_name}, account ${row.payee_account_number}` });
    return getRequest(store, actor, id);
  });
}

export function decideRequest(store, actor, id, action, input) {
  const value = decisionSchema.parse(input ?? {});
  return store.transaction(() => {
    const row = requestRow(store, id);
    permit(actor, DECIDER_ROLES);
    const status = transition(row.kind, action, row.status);
    // Maker-Approver separation: preparing a request disqualifies you from approving it.
    if (action !== 'review' && row.maker_id === actor.id) throw new AppError('The maker of a request cannot also approve or reject it. Another Approver must decide.', 403);
    const at = new Date().toISOString();
    if (action === 'review') store.run('UPDATE requests SET status = ?, updated_at = ? WHERE id = ?', status, at, id);
    else store.run('UPDATE requests SET status = ?, approver_id = ?, approver_name = ?, decided_at = ?, decision_remarks = ?, updated_at = ? WHERE id = ?', status, actor.id, actor.fullName, at, value.remarks, at, id);
    const detail = { approve: `Approved by ${actor.fullName}`, reject: 'Request rejected' }[action];
    store.log(actor, action, 'request', id, { status, detail: value.remarks ? `${detail} - ${value.remarks}` : detail });
    return getRequest(store, actor, id);
  });
}

export function cancelRequest(store, actor, id, input) {
  const value = cancelSchema.parse(input ?? {});
  return store.transaction(() => {
    const row = requestRow(store, id);
    permit(actor, ['admin', 'approver']);
    const status = transition(row.kind, 'cancel', row.status);
    if (ACTIONS[row.kind].cancel.adminOnlyFrom.includes(row.status) && actor.role !== 'admin') {
      throw new AppError('Once money has been released on a request, only the Administrator can cancel it.', 403);
    }
    const at = new Date().toISOString();
    store.run('UPDATE requests SET status = ?, previous_status = ?, cancelled_by = ?, cancelled_at = ?, cancel_reason = ?, updated_at = ? WHERE id = ?',
      status, row.status, actor.fullName, at, value.reason, at, id);
    // A disbursed petty cash request keeps its ledger effect. Restoring the fund is a
    // separate, recorded return so the running balance is never rewritten in place.
    const disbursed = row.status === 'disbursed';
    const released = ['partial', 'paid'].includes(row.status);
    store.log(actor, 'cancel', 'request', id, {
      status,
      detail: `Cancelled from ${STATUS_LABELS[row.status]} - ${value.reason}${disbursed ? ' (cash already released: record a return to restore the fund)' : ''}${released ? ' (checks already released are unchanged: cancel each check separately, and record any refund that comes back)' : ''}`,
    });
    return getRequest(store, actor, id);
  });
}

// Review feedback. A comment is an immutable audit entry: it is visible to the maker, it is
// part of the permanent history, and it changes nothing about the request itself. This is how
// a reviewer raises a discrepancy without touching the maker's figures.
export const COMMENT_ROLES = ['admin', 'approver', 'signatory', 'maker', 'requester'];
export function addComment(store, actor, id, input) {
  permit(actor, COMMENT_ROLES);
  const value = commentSchema.parse(input);
  return store.transaction(() => {
    const row = assertVisible(actor, requestRow(store, id));
    store.log(actor, 'comment', 'request', id, { status: row.status, detail: value.text });
    return getRequest(store, actor, id);
  });
}
