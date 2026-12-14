import { randomUUID } from 'node:crypto';
import { expenseSchema, liquidationSubmitSchema, liquidationReviewSchema, liquidationReturnSchema } from './schema.mjs';
import { mailSettings, send } from './mailer.mjs';
import { AppError, permit, found } from './errors.mjs';
import { toCentavos, toPeso } from './money.mjs';
import { requestRow, getRequest, MAKER_ROLES } from './requests.mjs';
import { saveAttachment } from './documents.mjs';

// Liquidation: the person who asked for the money shows what it was spent on, one expense at a
// time, each with its receipt, and what was not spent is returned. A Releaser checks the
// receipts and the return, then marks the request Liquidated or sends it back with remarks.
//
//   For Liquidation -> Liquidation Submitted -> Liquidated
//                            \-> Returned for correction -> Liquidation Submitted ...
//
// It applies to every Payment and Petty Cash Request once money has gone out. Recording an
// expense never moves money; the petty cash fund grows only when a return is recorded, and a
// Payment Request's money comes back only as a recorded refund.
export const REVIEWER_ROLES = ['admin', 'approver'];
export const LIQUIDATION_LABELS = {
  open: 'For Liquidation', submitted: 'Liquidation Submitted', returned: 'Returned for correction', liquidated: 'Liquidated',
};
const EDITABLE = ['open', 'returned'];

// What went out, what was spent and what came back, in centavos.
export function liquidationFigures(store, row) {
  const releasedCents = row.kind === 'petty_cash'
    ? store.get("SELECT COALESCE(SUM(out_cents), 0) AS n FROM ledger WHERE request_id = ? AND type = 'disbursement'", row.id).n
    : store.get("SELECT COALESCE(SUM(amount_cents), 0) AS n FROM payment_releases WHERE request_id = ? AND status IN ('signed', 'released')", row.id).n;
  const returnedCents = row.kind === 'petty_cash'
    ? store.get("SELECT COALESCE(SUM(in_cents), 0) AS n FROM ledger WHERE request_id = ? AND type = 'return'", row.id).n
    : store.get('SELECT COALESCE(SUM(amount_cents), 0) AS n FROM payment_refunds WHERE request_id = ?', row.id).n;
  const spentCents = store.get('SELECT COALESCE(SUM(amount_cents), 0) AS n FROM liquidation_expenses WHERE request_id = ? AND removed_at IS NULL', row.id).n;
  return {
    releasedCents, spentCents, returnedCents,
    unusedCents: Math.max(releasedCents - spentCents, 0),
    remainingCents: releasedCents - spentCents - returnedCents,
  };
}

const record = (store, id) => store.get('SELECT * FROM liquidations WHERE request_id = ?', id);
export const liquidationStatus = (store, row) => record(store, row.id)?.status
  ?? (liquidationFigures(store, row).releasedCents > 0 ? 'open' : null);

// The liquidation as the detail page shows it, or null before any money has gone out.
export function shapeLiquidation(store, row, actor) {
  const status = liquidationStatus(store, row);
  if (!status) return null;
  const saved = record(store, row.id);
  const figures = liquidationFigures(store, row);
  const owner = actor && row.maker_id === actor.id;
  const reviewer = actor && REVIEWER_ROLES.includes(actor.role) && !owner;
  return {
    status, statusLabel: LIQUIDATION_LABELS[status],
    // What the review checks: approved vs released, and released vs expenses plus returns.
    approved: toPeso(row.total_cents),
    tallies: figures.remainingCents === 0,
    report: saved?.report_id ? { id: saved.report_id, name: store.get('SELECT name FROM documents WHERE id = ?', saved.report_id)?.name || 'Liquidation report' } : null,
    originals: saved?.originals_received_at ? { by: saved.originals_received_by, at: saved.originals_received_at } : null,
    released: toPeso(figures.releasedCents), spent: toPeso(figures.spentCents), unused: toPeso(figures.unusedCents),
    returned: toPeso(figures.returnedCents), remaining: toPeso(figures.remainingCents),
    expenses: store.all(`SELECT e.*, d.name AS receipt_name FROM liquidation_expenses e LEFT JOIN documents d ON d.id = e.receipt_id
      WHERE e.request_id = ? ORDER BY e.expense_date, e.recorded_at`, row.id).map(e => ({
      id: e.id, expenseDate: e.expense_date, description: e.description, amount: toPeso(e.amount_cents),
      receiptId: e.receipt_id, receiptName: e.receipt_name || '', recordedBy: e.recorded_by, recordedAt: e.recorded_at,
      removed: e.removed_at ? { by: e.removed_by, at: e.removed_at } : null,
    })),
    submitted: saved?.submitted_at ? { by: saved.submitted_by, at: saved.submitted_at } : null,
    reviewed: saved?.reviewed_at ? { by: saved.reviewed_by, at: saved.reviewed_at, remarks: saved.review_remarks } : null,
    canEdit: !!owner && EDITABLE.includes(status),
    canReview: !!reviewer && status === 'submitted',
  };
}

// Only the person who filed the request liquidates it.
function ownedRow(store, actor, id) {
  permit(actor, MAKER_ROLES);
  const row = requestRow(store, id);
  if (row.maker_id !== actor.id) throw new AppError('Only the person who filed this request can liquidate it.', 403);
  return row;
}
function requireStatus(store, row, allowed, doing) {
  const status = liquidationStatus(store, row);
  if (!status) throw new AppError('Nothing has been released on this request yet, so there is nothing to liquidate.', 409);
  if (!allowed.includes(status)) throw new AppError(`The liquidation is ${LIQUIDATION_LABELS[status]}; it cannot be ${doing} now.`, 409);
  return status;
}
function setStatus(store, id, fields) {
  const at = new Date().toISOString();
  if (!record(store, id)) store.run("INSERT INTO liquidations(request_id, status, updated_at) VALUES(?, 'open', ?)", id, at);
  const names = Object.keys(fields);
  store.run(`UPDATE liquidations SET ${names.map(name => `${name} = ?`).join(', ')}, updated_at = ? WHERE request_id = ?`, ...names.map(name => fields[name]), at, id);
  return at;
}
const pesos = cents => toPeso(cents).toFixed(2);

export function addExpense(store, actor, id, input) {
  const value = expenseSchema.parse(input);
  return store.transaction(() => {
    const row = ownedRow(store, actor, id);
    requireStatus(store, row, EDITABLE, 'changed');
    const amountCents = toCentavos(value.amount);
    const { releasedCents, spentCents } = liquidationFigures(store, row);
    if (spentCents + amountCents > releasedCents) {
      throw new AppError(`Expenses cannot come to more than the ${pesos(releasedCents)} released. ${pesos(releasedCents - spentCents)} is left to account for.`);
    }
    const at = new Date().toISOString();
    const receipt = saveAttachment(store, actor, id, value.receipt, at);
    store.run(`INSERT INTO liquidation_expenses(id, request_id, expense_date, description, amount_cents, receipt_id, recorded_by, recorded_at)
      VALUES(?,?,?,?,?,?,?,?)`, randomUUID(), id, value.expenseDate, value.description, amountCents, receipt.id, actor.fullName, at);
    store.log(actor, 'liquidation-expense', 'request', id, {
      status: row.status, detail: `Liquidation expense added: ${value.description} on ${value.expenseDate}, ${value.amount.toFixed(2)}. Receipt: ${value.receipt.name}`,
    });
    return getRequest(store, actor, id);
  });
}

// An expense entered by mistake is struck out, not deleted: it stays on file with who removed it.
export function removeExpense(store, actor, id, input = {}) {
  const expenseId = String(input.expenseId || '');
  return store.transaction(() => {
    const row = ownedRow(store, actor, id);
    requireStatus(store, row, EDITABLE, 'changed');
    const expense = found(store.get('SELECT * FROM liquidation_expenses WHERE id = ? AND request_id = ?', expenseId, id), 'Expense');
    if (expense.removed_at) throw new AppError('That expense has already been removed.', 409);
    store.run('UPDATE liquidation_expenses SET removed_by = ?, removed_at = ? WHERE id = ?', actor.fullName, new Date().toISOString(), expenseId);
    store.log(actor, 'liquidation-remove', 'request', id, { status: row.status, detail: `Liquidation expense removed: ${expense.description}, ${pesos(expense.amount_cents)}` });
    return getRequest(store, actor, id);
  });
}

// The requester submits with the liquidation report attached. The Releasers are told a
// liquidation is waiting for review: in their "needs attention" list, and by email when set up.
export function submitLiquidation(store, actor, id, input = {}) {
  const value = liquidationSubmitSchema.parse(input);
  return store.transaction(() => {
    const row = ownedRow(store, actor, id);
    requireStatus(store, row, EDITABLE, 'submitted');
    const { releasedCents, spentCents, unusedCents, returnedCents } = liquidationFigures(store, row);
    if (!spentCents) throw new AppError('Add at least one expense with its receipt before submitting.', 409);
    const at = new Date().toISOString();
    const report = saveAttachment(store, actor, id, value.report, at);
    setStatus(store, id, { status: 'submitted', submitted_by: actor.fullName, submitted_at: at, report_id: report.id });
    store.log(actor, 'liquidation-submit', 'request', id, {
      status: row.status,
      detail: `Liquidation submitted with report ${value.report.name}: released ${pesos(releasedCents)}, expenses ${pesos(spentCents)}, unused ${pesos(unusedCents)}, returned so far ${pesos(returnedCents)}`,
    });
    notifyReviewers(store, row, actor);
    return getRequest(store, actor, id);
  });
}

function notifyReviewers(store, row, actor) {
  if (!mailSettings().configured) return;
  const to = store.all("SELECT email FROM users WHERE role IN ('approver', 'admin') AND disabled = 0 AND email <> '' AND id <> ?", actor.id).map(user => user.email);
  if (!to.length) return;
  const { companyName } = store.config();
  send({
    to: to.join(', '),
    subject: `${companyName} - liquidation filed for review: ${row.number}`,
    text: `${actor.fullName} has submitted the liquidation for ${row.number} (${row.purpose}).\n\nOpen it in Financial Monitoring to check the report and receipts against the approved request and the money released. The original receipts must also be handed to you before you verify it.`,
  }).catch(error => console.error(`Could not send the liquidation notice for ${row.number}: ${error.message}`));
}

function reviewedRow(store, actor, id) {
  permit(actor, REVIEWER_ROLES);
  const row = requestRow(store, id);
  if (row.maker_id === actor.id) throw new AppError('The person who filed a request cannot verify its liquidation. Another Releaser must.', 403);
  requireStatus(store, row, ['submitted'], 'reviewed');
  return row;
}

// Liquidated only when every peso released is covered by a receipt or by a recorded return.
export function verifyLiquidation(store, actor, id, input = {}) {
  const value = liquidationReviewSchema.parse(input);
  return store.transaction(() => {
    const row = reviewedRow(store, actor, id);
    const { remainingCents, spentCents, returnedCents } = liquidationFigures(store, row);
    if (remainingCents > 0) throw new AppError(`${pesos(remainingCents)} is still not accounted for. Record the return of the unused money first, or send the liquidation back.`, 409);
    if (remainingCents < 0) throw new AppError(`The expenses and returns come to ${pesos(-remainingCents)} more than was released. Send the liquidation back to be corrected.`, 409);
    const at = new Date().toISOString();
    setStatus(store, id, { status: 'liquidated', reviewed_by: actor.fullName, reviewed_at: at, review_remarks: value.remarks, originals_received_by: actor.fullName, originals_received_at: at });
    store.log(actor, 'liquidation-verify', 'request', id, {
      status: row.status,
      detail: `Liquidation verified, original receipts received: expenses ${pesos(spentCents)}, returned ${pesos(returnedCents)}${value.remarks ? ` - ${value.remarks}` : ''}`,
    });
    return getRequest(store, actor, id);
  });
}

export function returnLiquidation(store, actor, id, input) {
  const value = liquidationReturnSchema.parse(input);
  return store.transaction(() => {
    const row = reviewedRow(store, actor, id);
    setStatus(store, id, { status: 'returned', reviewed_by: actor.fullName, reviewed_at: new Date().toISOString(), review_remarks: value.remarks });
    store.log(actor, 'liquidation-return', 'request', id, { status: row.status, detail: `Liquidation returned for correction - ${value.remarks}` });
    return getRequest(store, actor, id);
  });
}

// Once liquidated the figures are closed: no further return or refund may change them.
export function assertNotLiquidated(store, id) {
  if (record(store, id)?.status === 'liquidated') throw new AppError('This request has been liquidated; its figures are closed.', 409);
}
