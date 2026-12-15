import { randomUUID } from 'node:crypto';
import { releaseSchema, releaseCheckSchema, cancelCheckSchema, replaceCheckSchema, editCheckSchema, refundSchema, signCheckSchema, stageOf } from './schema.mjs';
import { saveAttachment } from './documents.mjs';
import { assertNotLiquidated } from './liquidation.mjs';
import { AppError, permit, found } from './errors.mjs';
import { toCentavos, toPeso } from './money.mjs';
import { transition } from './workflow.mjs';
import { requestRow, getRequest, shapeCheck, isTransfer, paymentFigures } from './requests.mjs';
import { payableBalanceCents } from './payables.mjs';
import { mailSettings, send } from './mailer.mjs';

// A Payment Request is paid by one or more checks or transfers, each a record of its own under
// the same request number: its bank, number, date and amount, when it was prepared and
// released, and who received it. The approved request itself is never modified. Together the
// checks may never come to more than the approved amount.
export const RELEASER_ROLES = ['admin', 'approver'];
// The Approver records that the check has been signed by an authorized signatory.
export const SIGNER_ROLES = ['admin', 'signatory'];

function paymentRequestRow(store, id) {
  const row = requestRow(store, id);
  if (row.kind !== 'payment') throw new AppError('Check and payment details apply to Payment Requests only. Petty cash is disbursed from the fund.', 409);
  return row;
}

const describe = check => (check.method === 'Check' ? `${check.bank || 'Check'} ${check.check_number}` : check.method);
const amountText = cents => toPeso(cents).toFixed(2);

// Partially Released until what has gone out covers the approved amount. A request that has
// been cancelled stays cancelled whatever happens to its checks afterwards.
function settle(store, row, at) {
  if (!['approved', 'partial', 'paid'].includes(row.status)) return row.status;
  const { releasedCents } = paymentFigures(store, row.id);
  const status = releasedCents === 0 ? 'approved' : releasedCents >= row.total_cents ? 'paid' : 'partial';
  store.run('UPDATE requests SET status = ?, settled_at = ?, updated_at = ? WHERE id = ?', status, status === 'paid' ? at : null, at, row.id);
  return status;
}

// Checks prepared against the same bill but not yet handed over are spoken for already.
const preparedOnBill = (store, payableId) => store.get(`SELECT COALESCE(SUM(pr.amount_cents), 0) AS n FROM payment_releases pr
  JOIN requests r ON r.id = pr.request_id WHERE r.payable_id = ? AND pr.status IN ('prepared', 'signed')`, payableId).n;

function guardAmount(store, row, amountCents, freedCents = 0) {
  const { committedCents } = paymentFigures(store, row.id);
  const remaining = row.total_cents - committedCents + freedCents;
  if (amountCents > remaining) {
    throw new AppError(`The payment of ${amountText(amountCents)} is more than the ${amountText(Math.max(remaining, 0))} remaining on this request (approved total ${amountText(row.total_cents)}). Cancel the request and file a corrected one if more is owed.`);
  }
  if (row.payable_id) {
    const { number, balanceCents } = payableBalanceCents(store, row.payable_id);
    const open = balanceCents - preparedOnBill(store, row.payable_id) + freedCents;
    if (amountCents > open) throw new AppError(`The payment of ${amountText(amountCents)} is more than the ${amountText(Math.max(open, 0))} still owed on bill ${number}.`, 409);
  }
}

// The same check cannot be written twice: one bank's check number belongs to one live check.
function guardCheckNumber(store, method, bank, checkNumber, exceptId = '') {
  if (method !== 'Check' || !checkNumber) return;
  const clash = store.get(`SELECT pr.position, r.number FROM payment_releases pr JOIN requests r ON r.id = pr.request_id
    WHERE pr.method = 'Check' AND pr.status != 'cancelled' AND pr.check_number = ? AND pr.bank = ? COLLATE NOCASE AND pr.id != ?`, checkNumber, bank || '', exceptId);
  if (clash) throw new AppError(`Check no. ${checkNumber}${bank ? ` (${bank})` : ''} is already recorded as payment ${clash.position} on ${clash.number}. Check the number.`, 409);
}

// Money sent to a bank account goes only to the account the request names, once a releaser
// has checked it. (A request filed before payment methods were recorded has none to check.)
function guardTransfer(row, method) {
  if (!row.payment_method || !isTransfer(method)) return;
  if (!isTransfer(row.payment_method)) throw new AppError(`This request is to be paid by ${row.payment_method} and names no bank account, so it cannot be released as a transfer.`, 409);
  if (!row.bank_verified_at) throw new AppError('Verify the payee\'s bank details before releasing a transfer. Use "Verify bank details" on the request.', 409);
}

function logCheck(store, actor, action, check, requestStatus, detail) {
  const shaped = shapeCheck(check);
  store.log(actor, action, 'check', check.id, { status: check.status, detail, after: shaped });
  store.log(actor, action, 'request', check.request_id, { status: requestStatus, detail, after: shaped });
}

export function releasePayment(store, actor, requestId, input) {
  permit(actor, RELEASER_ROLES);
  const value = releaseSchema.parse(input);
  return store.transaction(() => {
    const row = paymentRequestRow(store, requestId);
    transition('payment', 'release', row.status);
    const amountCents = toCentavos(value.amount);
    const replaced = value.replacesId ? replaceable(store, requestId, value.replacesId) : null;
    guardAmount(store, row, amountCents);
    guardCheckNumber(store, value.method, value.bank, value.checkNumber);
    const stage = stageOf(value);
    const releaseNow = stage === 'released';
    const signed = value.method === 'Check' && stage !== 'prepared';
    if (signed) guardSigner(store, value.signedBy);
    if (releaseNow) guardTransfer(row, value.method);
    const at = new Date().toISOString();
    const id = randomUUID();
    const position = store.get('SELECT COALESCE(MAX(position), 0) + 1 AS n FROM payment_releases WHERE request_id = ?', requestId).n;
    store.run(`INSERT INTO payment_releases(id, request_id, position, status, method, bank, check_number, check_date, amount_cents, payee,
        date_prepared, prepared_by, date_released, released_by, received_by, remarks, recorded_by, recorded_at, replaces_id,
        signed_by, date_signed, signed_recorded_by, signed_recorded_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, requestId, position, stage, value.method, value.bank, value.checkNumber, value.checkDate,
    amountCents, value.payee, value.datePrepared, actor.fullName,
    releaseNow ? value.dateReleased : '', releaseNow ? actor.fullName : '', releaseNow ? value.receivedBy : '',
    value.remarks, actor.fullName, at, replaced?.id ?? null,
    signed ? value.signedBy : '', signed ? value.dateSigned : '', signed ? actor.fullName : '', signed ? at : null);
    const check = store.get('SELECT * FROM payment_releases WHERE id = ?', id);
    const status = settle(store, row, at);
    const replacing = replaced ? ` (replaces cancelled payment ${replaced.position}, ${describe(replaced)})` : '';
    const signature = signed ? `, signed by ${value.signedBy} on ${value.dateSigned}` : '';
    const detail = (releaseNow
      ? `Payment ${position} released to ${value.receivedBy} on ${value.dateReleased} - ${describe(check)} for ${value.amount.toFixed(2)}${signature}`
      : stage === 'signed'
        ? `Payment ${position} prepared and signed - ${describe(check)} dated ${value.checkDate} for ${value.amount.toFixed(2)}${signature}, not yet released`
        : `Payment ${position} prepared - ${describe(check)}${value.checkDate ? ` dated ${value.checkDate}` : ''} for ${value.amount.toFixed(2)}, ${value.method === 'Check' ? 'awaiting signature' : 'not yet released'}`) + replacing;
    if (replaced) store.log(actor, 'replace', 'check', replaced.id, { status: 'cancelled', detail: `Replaced by payment ${position} - ${describe(check)}` });
    logCheck(store, actor, releaseNow ? 'release' : stage === 'signed' ? 'sign' : 'prepare', check, status, detail);
    if (value.method === 'Check' && stage === 'prepared') notifyRequester(store, row, check);
    return getRequest(store, actor, requestId);
  });
}

// Hands over a check that was prepared earlier, such as a post-dated one.
export function releaseCheck(store, actor, checkId, input) {
  permit(actor, RELEASER_ROLES);
  const value = releaseCheckSchema.parse(input);
  return store.transaction(() => {
    const check = found(store.get('SELECT * FROM payment_releases WHERE id = ?', checkId), 'Check');
    const signsNow = check.method === 'Check' && check.status === 'prepared';
    if (signsNow && !value.signedBy) throw new AppError(`Payment ${check.position} has not been signed yet. Choose who signed it (${store.config().finalApprovers.join(' or ')}).`, 409);
    const ready = check.method === 'Check' ? (signsNow ? 'prepared' : 'signed') : 'prepared';
    if (check.status !== ready) throw new AppError(`This check is already ${check.status}.`, 409);
    const row = paymentRequestRow(store, check.request_id);
    if (signsNow) {
      transition('payment', 'release', row.status);
      guardSigner(store, value.signedBy);
      store.run("UPDATE payment_releases SET status = 'signed', signed_by = ?, date_signed = ?, signed_recorded_by = ?, signed_recorded_at = ? WHERE id = ?",
        value.signedBy, value.dateSigned, actor.fullName, new Date().toISOString(), checkId);
    }
    const signed = signsNow || check.status === 'signed';
    // A signed check already counts as released, so its request may be Fully Released by now;
    // handing it over only records who received it.
    if (!signed) transition('payment', 'release', row.status);
    else if (!['approved', 'partial', 'paid'].includes(row.status)) throw new AppError(`A ${row.status} request's check cannot be handed over.`, 409);
    guardTransfer(row, check.method);
    const at = new Date().toISOString();
    store.run("UPDATE payment_releases SET status = 'released', date_released = ?, released_by = ?, received_by = ?, remarks = CASE WHEN ? = '' THEN remarks ELSE ? END WHERE id = ?",
      value.dateReleased, actor.fullName, value.receivedBy, value.remarks, value.remarks, checkId);
    const status = settle(store, row, at);
    const released = store.get('SELECT * FROM payment_releases WHERE id = ?', checkId);
    logCheck(store, actor, 'release', released, status,
      `Payment ${check.position} ${signsNow ? `signed by ${value.signedBy} on ${value.dateSigned} and ` : ''}released to ${value.receivedBy} on ${value.dateReleased} - ${describe(check)} for ${amountText(check.amount_cents)}`);
    return getRequest(store, actor, check.request_id);
  });
}

// Only the authorized signatories (Settings > final approvers) sign checks.
function guardSigner(store, name) {
  const signatories = store.config().finalApprovers;
  if (!signatories.includes(name)) throw new AppError(`${name} is not an authorized signatory. Choose one of: ${signatories.join(', ')}.`);
}

// The Approver records that a prepared check has been signed. A signed check counts as
// released for the request (Fully Released once the checks cover it), and the Releaser is told
// it is ready to hand over: in the "needs attention" list, and by email when email is set up.
export function signCheck(store, actor, checkId, input) {
  permit(actor, SIGNER_ROLES);
  const value = signCheckSchema.parse(input);
  return store.transaction(() => {
    const check = found(store.get('SELECT * FROM payment_releases WHERE id = ?', checkId), 'Check');
    if (check.method !== 'Check') throw new AppError('Only checks are signed. A transfer is released directly.', 409);
    if (check.status !== 'prepared') throw new AppError(`Payment ${check.position} is already ${check.status}.`, 409);
    const row = paymentRequestRow(store, check.request_id);
    transition('payment', 'release', row.status);
    guardSigner(store, value.signedBy);
    const at = new Date().toISOString();
    store.run("UPDATE payment_releases SET status = 'signed', signed_by = ?, date_signed = ?, signed_recorded_by = ?, signed_recorded_at = ?, remarks = CASE WHEN ? = '' THEN remarks ELSE ? END WHERE id = ?",
      value.signedBy, value.dateSigned, actor.fullName, at, value.remarks, value.remarks, checkId);
    const signed = store.get('SELECT * FROM payment_releases WHERE id = ?', checkId);
    const status = settle(store, row, at);
    logCheck(store, actor, 'sign', signed, status,
      `Payment ${check.position} signed by ${value.signedBy} on ${value.dateSigned} - ${describe(check)} for ${amountText(check.amount_cents)}, ready for release${value.remarks ? ` - ${value.remarks}` : ''}`);
    notifyReleasers(store, row, check, value);
    return getRequest(store, actor, check.request_id);
  });
}

// Tells the person who filed the request that the check has been issued and is waiting for
// its signature. On screen it is the "needs attention" list; by email when email is set up.
function notifyRequester(store, row, check) {
  if (!mailSettings().configured) return;
  const maker = store.get("SELECT email, full_name FROM users WHERE id = ? AND disabled = 0 AND email <> ''", row.maker_id);
  if (!maker) return;
  const { companyName } = store.config();
  send({
    to: maker.email,
    subject: `${companyName} - payment issued, check ready for signature: ${row.number}`,
    text: `Hello ${maker.full_name},\n\nThe payment for ${row.number} (${row.purpose || row.payee || row.requested_by}) has been issued: check ${describe(check)} for ${amountText(check.amount_cents)}.\n\nThe check is ready for signature. Once it is signed, the Approver marks it Signed in Financial Monitoring.`,
  }).catch(error => console.error(`Could not send the check-issued notice for ${row.number}: ${error.message}`));
}

// Emails every active Releaser that a check is signed and ready to hand over. Best effort and
// after the fact: a mail failure never undoes the signature (the bell still shows it).
function notifyReleasers(store, row, check, value) {
  if (!mailSettings().configured) return;
  const to = store.all("SELECT email FROM users WHERE role IN ('approver', 'admin') AND disabled = 0 AND email <> ''").map(user => user.email);
  if (!to.length) return;
  const { companyName } = store.config();
  send({
    to: to.join(', '),
    subject: `${companyName} - check signed, ready for release: ${row.number}`,
    text: `Check ${describe(check)} for ${amountText(check.amount_cents)} on ${row.number} (${row.payee || row.requested_by}) was signed by ${value.signedBy} on ${value.dateSigned}.\n\nIt is ready to be released to the payee. Open ${row.number} in Financial Monitoring and click Release to record who received it.`,
  }).catch(error => console.error(`Could not send the signed-check notice for ${row.number}: ${error.message}`));
}

// A replacement must name a cancelled check of the same request that nothing has replaced yet.
function replaceable(store, requestId, checkId) {
  const old = found(store.get('SELECT * FROM payment_releases WHERE id = ? AND request_id = ?', checkId, requestId), 'Check');
  if (old.status !== 'cancelled') throw new AppError('Only a cancelled check can be replaced. Cancel it first.', 409);
  if (store.get('SELECT 1 AS n FROM payment_releases WHERE replaces_id = ?', checkId)) throw new AppError(`Payment ${old.position} has already been replaced.`, 409);
  return old;
}

// Cancels one check or transfer - bounced, voided, to be replaced. The record stays, with who
// cancelled it, when, why and what it was before; the other checks under the request are not
// touched. Only the Administrator may. If the money had actually gone out and comes back,
// that is recorded separately as a refund: cancelling is not money recovered.
export function cancelCheck(store, actor, checkId, input) {
  permit(actor, ['admin']);
  const value = cancelCheckSchema.parse(input);
  return store.transaction(() => {
    const check = found(store.get('SELECT * FROM payment_releases WHERE id = ?', checkId), 'Check');
    if (check.status === 'cancelled') throw new AppError(`Payment ${check.position} is already cancelled.`, 409);
    const row = paymentRequestRow(store, check.request_id);
    const at = new Date().toISOString();
    store.run("UPDATE payment_releases SET status = 'cancelled', previous_status = ?, cancelled_by = ?, cancelled_at = ?, cancel_reason = ? WHERE id = ?",
      check.status, actor.fullName, at, `${value.reason}: ${value.details}`, checkId);
    const status = settle(store, row, at);
    const cancelled = store.get('SELECT * FROM payment_releases WHERE id = ?', checkId);
    logCheck(store, actor, 'cancel-check', cancelled, status,
      `Payment ${check.position} cancelled (was ${check.status}) - ${describe(check)} for ${amountText(check.amount_cents)}. ${value.reason}: ${value.details}`);
    return getRequest(store, actor, check.request_id);
  });
}

// Corrects a check that has not been handed over: a wrong number, date, bank or amount typed
// in. A signed check keeps its signature. What it said before is kept in the history; a
// released check is not edited - it is replaced, with a reason.
export function editCheck(store, actor, checkId, input) {
  permit(actor, RELEASER_ROLES);
  const value = editCheckSchema.parse(input);
  return store.transaction(() => {
    const check = found(store.get('SELECT * FROM payment_releases WHERE id = ?', checkId), 'Check');
    if (!['prepared', 'signed'].includes(check.status)) throw new AppError(`Payment ${check.position} is ${check.status} and can no longer be edited. Use Replace instead.`, 409);
    if (check.method === 'Check' && (!value.checkNumber || !value.checkDate)) throw new AppError('A check payment needs a check number and check date.');
    const row = paymentRequestRow(store, check.request_id);
    const amountCents = toCentavos(value.amount);
    guardAmount(store, row, amountCents, check.amount_cents);
    guardCheckNumber(store, check.method, value.bank, value.checkNumber, checkId);
    const before = shapeCheck(check);
    store.run('UPDATE payment_releases SET bank = ?, check_number = ?, check_date = ?, amount_cents = ?, date_prepared = ?, remarks = ? WHERE id = ?',
      value.bank, value.checkNumber, value.checkDate, amountCents, value.datePrepared, value.remarks, checkId);
    const after = store.get('SELECT * FROM payment_releases WHERE id = ?', checkId);
    const fields = [['Bank', 'bank'], ['Check no.', 'checkNumber'], ['Check date', 'checkDate'], ['Amount', 'amount'], ['Date prepared', 'datePrepared'], ['Remarks', 'remarks']];
    const shaped = shapeCheck(after);
    const changes = fields.filter(([, key]) => String(before[key] ?? '') !== String(shaped[key] ?? '')).map(([label, key]) => `${label}: ${before[key] || '-'} to ${shaped[key] || '-'}`);
    if (!changes.length) return getRequest(store, actor, check.request_id);
    const detail = `Payment ${check.position} corrected - ${changes.join('; ')}`;
    store.log(actor, 'edit-check', 'check', checkId, { status: after.status, detail, before, after: shaped });
    store.log(actor, 'edit-check', 'request', check.request_id, { status: row.status, detail, before, after: shaped });
    return getRequest(store, actor, check.request_id);
  });
}

// Replaces one check with a new one in a single step: the old check is cancelled with the
// reason, and the new one is recorded as prepared, linked to it, to be signed and released as
// usual. The Administrator and the Releasers may, as they prepare the checks. A cancelled
// check that was never replaced can be replaced the same way.
export function replaceCheck(store, actor, checkId, input) {
  permit(actor, RELEASER_ROLES);
  const value = replaceCheckSchema.parse(input);
  return store.transaction(() => {
    const check = found(store.get('SELECT * FROM payment_releases WHERE id = ?', checkId), 'Check');
    if (store.get('SELECT 1 AS n FROM payment_releases WHERE replaces_id = ?', checkId)) throw new AppError(`Payment ${check.position} has already been replaced.`, 409);
    const row = paymentRequestRow(store, check.request_id);
    const reason = `Replaced - ${value.reason}: ${value.details}`;
    if (check.status !== 'cancelled') {
      const at = new Date().toISOString();
      store.run("UPDATE payment_releases SET status = 'cancelled', previous_status = ?, cancelled_by = ?, cancelled_at = ?, cancel_reason = ? WHERE id = ?",
        check.status, actor.fullName, at, reason, checkId);
      const status = settle(store, row, at);
      logCheck(store, actor, 'cancel-check', store.get('SELECT * FROM payment_releases WHERE id = ?', checkId), status,
        `Payment ${check.position} cancelled to be replaced (was ${check.status}) - ${describe(check)} for ${amountText(check.amount_cents)}. ${value.reason}: ${value.details}`);
    }
    return releasePayment(store, actor, check.request_id, {
      method: check.method, bank: value.bank, checkNumber: value.checkNumber, checkDate: value.checkDate, amount: value.amount,
      payee: check.payee, datePrepared: value.datePrepared, stage: 'prepared', replacesId: checkId,
      remarks: (value.remarks || `Replacement for payment ${check.position} - ${value.reason}`).slice(0, 2000),
    });
  });
}

// Records money that actually came back, with the document that proves it.
export function recordRefund(store, actor, requestId, input) {
  permit(actor, RELEASER_ROLES);
  const value = refundSchema.parse(input);
  return store.transaction(() => {
    const row = paymentRequestRow(store, requestId);
    assertNotLiquidated(store, requestId);
    const amountCents = toCentavos(value.amount);
    const { handedOverCents: releasedCents, refundedCents } = paymentFigures(store, requestId);
    // What went out: released checks, and cancelled ones that had been released (a check
    // cancelled after it was encashed still paid out).
    const paidOut = releasedCents + store.get("SELECT COALESCE(SUM(amount_cents), 0) AS n FROM payment_releases WHERE request_id = ? AND status = 'cancelled' AND previous_status = 'released'", requestId).n;
    const open = paidOut - refundedCents;
    if (open <= 0) throw new AppError('Nothing has been paid out on this request, so there is nothing to refund.', 409);
    if (amountCents > open) throw new AppError(`Only ${amountText(open)} has been paid out and not yet refunded on ${row.number}.`);
    const at = new Date().toISOString();
    const documentId = saveAttachment(store, actor, requestId, value.document, at).id;
    store.run('INSERT INTO payment_refunds(id, request_id, amount_cents, date_received, reference, remarks, document_id, recorded_by, recorded_at) VALUES(?,?,?,?,?,?,?,?,?)',
      randomUUID(), requestId, amountCents, value.dateReceived, value.reference, value.remarks, documentId, actor.fullName, at);
    store.log(actor, 'refund', 'request', requestId, {
      status: row.status,
      detail: `Refund received: ${value.amount.toFixed(2)} on ${value.dateReceived} - ${value.reference}${value.remarks ? ` - ${value.remarks}` : ''}. Proof: ${value.document.name}`,
    });
    return getRequest(store, actor, requestId);
  });
}
