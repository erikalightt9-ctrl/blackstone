import { randomUUID } from 'node:crypto';
import { payableSchema, payableVoidSchema, payableListSchema, documentSchema } from './schema.mjs';
import { AppError, permit, found } from './errors.mjs';
import { toCentavos, toPeso } from './money.mjs';
import { requireActiveCategory } from './categories.mjs';
import { nextNumber } from './numbering.mjs';
import { STATUS_LABELS } from './workflow.mjs';
import { seesAllRequests } from './requests.mjs';
import { ALLOWED_MIME, MAX_BYTES } from './documents.mjs';
import { PAYABLE_READ_ROLES, PAYABLE_WRITE_ROLES, PAYABLE_VOID_ROLES } from './defaults.mjs';

// Accounts Payable: the register of what the company owes. A bill is paid down by Payment
// Requests filed against it, so approval and release work exactly as they always have, and
// a bill's paid amount, balance and status are always worked out from those requests rather
// than typed in. Nothing here can be made to disagree with the payments actually released.

export const PAYABLE_STATUS_LABELS = { unpaid: 'Unpaid', partial: 'Partially Paid', paid: 'Paid', void: 'Void' };
// Requests still on their way to a payment. Their amount is held against the bill so two
// requests cannot between them ask for more than is owed.
const IN_FLIGHT = "('draft', 'submitted', 'approved')";

// The single query every payable figure comes from. Paid is every amount actually released
// against the bill. A released request that is later cancelled still counts: the check or
// transfer has already left the company, and letting the bill reopen would invite a second
// payment to the same supplier.
const FIGURES = `
  SELECT pa.*, c.code AS category_code, c.name AS category_name,
    COALESCE((SELECT SUM(p.amount_cents) FROM requests r JOIN payments p ON p.request_id = r.id
      WHERE r.payable_id = pa.id), 0) AS paid_cents,
    COALESCE((SELECT SUM(r.total_cents) FROM requests r WHERE r.payable_id = pa.id AND r.status IN ${IN_FLIGHT}), 0) AS pending_cents
  FROM payables pa JOIN categories c ON c.id = pa.category_id`;
const WITH_STATUS = `
  SELECT f.*, f.amount_cents - f.paid_cents AS balance_cents,
    CASE WHEN f.voided = 1 THEN 'void' WHEN f.paid_cents >= f.amount_cents THEN 'paid' WHEN f.paid_cents > 0 THEN 'partial' ELSE 'unpaid' END AS status
  FROM (${FIGURES}) f`;

// "Today" is the company's calendar day, not the server's: a bill due on the 15th in Manila
// is not overdue at 7 a.m. on the 16th Manila time just because the server runs on UTC.
export const todayIn = timeZone => new Intl.DateTimeFormat('en-CA', { timeZone: timeZone || 'Asia/Manila' }).format(new Date());
const todayFor = (store, options) => options?.today || todayIn(store.config().timeZone);

const DAY_MS = 86_400_000;
const daysBetween = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
export const addDays = (date, days) => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

const isOpenStatus = status => status === 'unpaid' || status === 'partial';

function shapeSummary(row, today) {
  const overdue = isOpenStatus(row.status) && row.due_date < today;
  return {
    id: row.id, number: row.number, supplier: row.supplier, invoiceNumber: row.invoice_number,
    billDate: row.bill_date, dueDate: row.due_date, description: row.description,
    categoryId: row.category_id, categoryCode: row.category_code, categoryName: row.category_name,
    amount: toPeso(row.amount_cents), paid: toPeso(row.paid_cents), pending: toPeso(row.pending_cents), balance: toPeso(row.balance_cents),
    status: row.status, statusLabel: PAYABLE_STATUS_LABELS[row.status],
    overdue, daysOverdue: overdue ? daysBetween(row.due_date, today) : 0,
    daysUntilDue: isOpenStatus(row.status) ? daysBetween(today, row.due_date) : null,
    createdBy: row.created_by, createdAt: row.created_at, updatedAt: row.updated_at,
    voidReason: row.void_reason, voidedBy: row.voided_by, voidedAt: row.voided_at,
  };
}

const payableFigures = (store, id) => found(store.get(`${WITH_STATUS} WHERE f.id = ?`, id), 'Bill');

// A maker sees the bill's totals, which they need to file against it, but only their own
// requests by number: other makers' requests stay as private here as they are everywhere else.
function linkedRequests(store, actor, id) {
  const rows = store.all(`SELECT r.id, r.number, r.status, r.total_cents, r.maker_id, r.date_requested,
      p.amount_cents AS released_cents, p.date_released, p.method, p.check_number
    FROM requests r LEFT JOIN payments p ON p.request_id = r.id WHERE r.payable_id = ? ORDER BY r.date_requested, r.number`, id);
  return rows.filter(row => seesAllRequests(actor) || row.maker_id === actor.id).map(row => ({
    id: row.id, number: row.number, status: row.status, statusLabel: STATUS_LABELS[row.status], dateRequested: row.date_requested,
    total: toPeso(row.total_cents), released: row.released_cents === null ? null : toPeso(row.released_cents),
    dateReleased: row.date_released || '', method: row.method || '', checkNumber: row.check_number || '',
  }));
}

function shapePayable(store, actor, row, today) {
  const requests = linkedRequests(store, actor, row.id);
  return {
    ...shapeSummary(row, today),
    requests,
    payments: requests.filter(request => request.released !== null)
      .map(request => ({ requestId: request.id, number: request.number, amount: request.released, dateReleased: request.dateReleased, method: request.method, checkNumber: request.checkNumber })),
    documents: store.all('SELECT id, name, mime, size, uploaded_by AS uploadedBy, uploaded_at AS uploadedAt FROM payable_documents WHERE payable_id = ? ORDER BY uploaded_at', row.id),
    history: store.history('payable', row.id),
    canEdit: PAYABLE_WRITE_ROLES.includes(actor.role) && !row.voided && !hasRequests(store, row.id),
    canVoid: PAYABLE_VOID_ROLES.includes(actor.role) && !row.voided && !row.paid_cents && !row.pending_cents,
  };
}

// Any request against the bill that has not been cancelled or rejected fixes its terms.
const hasRequests = (store, id) => !!store.get("SELECT 1 AS n FROM requests WHERE payable_id = ? AND status NOT IN ('cancelled', 'rejected') LIMIT 1", id);

export function getPayable(store, actor, id, options = {}) {
  permit(actor, PAYABLE_READ_ROLES);
  return shapePayable(store, actor, payableFigures(store, id), todayFor(store, options));
}

export function createPayable(store, actor, input, options = {}) {
  permit(actor, PAYABLE_WRITE_ROLES);
  const value = payableSchema.parse(input);
  return store.transaction(() => {
    requireActiveCategory(store, value.categoryId);
    const { number } = nextNumber(store, store.config().payableNumberFormat, value.billDate);
    const id = randomUUID(), now = new Date().toISOString();
    store.run(`INSERT INTO payables(id, number, supplier, invoice_number, bill_date, due_date, category_id, description, amount_cents, created_by_id, created_by, created_at, updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, number, value.supplier, value.invoiceNumber, value.billDate, value.dueDate,
    value.categoryId, value.description, toCentavos(value.amount), actor.id, actor.fullName, now, now);
    store.log(actor, 'create', 'payable', id, { status: 'unpaid', detail: `Bill ${number} recorded: ${value.supplier}, ${value.amount.toFixed(2)} due ${value.dueDate}` });
    return getPayable(store, actor, id, options);
  });
}

export function updatePayable(store, actor, id, input, options = {}) {
  permit(actor, PAYABLE_WRITE_ROLES);
  const value = payableSchema.parse(pickPayableFields(input));
  return store.transaction(() => {
    const row = payableFigures(store, id);
    if (row.voided) throw new AppError('A void bill cannot be edited.', 409);
    if (hasRequests(store, id)) throw new AppError('This bill already has a payment request against it, so its details are fixed. Cancel that request first, or void the bill and record it again.', 409);
    if (value.categoryId !== row.category_id) requireActiveCategory(store, value.categoryId);
    const today = todayFor(store, options);
    const before = shapeSummary(row, today);
    store.run(`UPDATE payables SET supplier = ?, invoice_number = ?, bill_date = ?, due_date = ?, category_id = ?, description = ?, amount_cents = ?, updated_at = ? WHERE id = ?`,
      value.supplier, value.invoiceNumber, value.billDate, value.dueDate, value.categoryId, value.description, toCentavos(value.amount), new Date().toISOString(), id);
    const after = shapeSummary(payableFigures(store, id), today);
    store.log(actor, 'update', 'payable', id, { status: after.status, detail: `Bill ${row.number} edited`, before, after });
    return getPayable(store, actor, id, options);
  });
}
// The detail view sends back more than the form: only the bill's own fields are taken.
const pickPayableFields = input => {
  const { supplier, invoiceNumber, billDate, dueDate, categoryId, description, amount } = input ?? {};
  return Object.fromEntries(Object.entries({ supplier, invoiceNumber, billDate, dueDate, categoryId, description, amount }).filter(([, v]) => v !== undefined));
};

export function voidPayable(store, actor, id, input, options = {}) {
  permit(actor, PAYABLE_VOID_ROLES);
  const value = payableVoidSchema.parse(input ?? {});
  return store.transaction(() => {
    const row = payableFigures(store, id);
    if (row.voided) throw new AppError(`Bill ${row.number} is already void.`, 409);
    if (row.paid_cents || row.pending_cents) throw new AppError('This bill has a payment released or a payment request in progress against it. Cancel those first; a bill with money against it cannot be voided.', 409);
    const at = new Date().toISOString();
    store.run('UPDATE payables SET voided = 1, void_reason = ?, voided_by = ?, voided_at = ?, updated_at = ? WHERE id = ?', value.reason, actor.fullName, at, at, id);
    store.log(actor, 'void', 'payable', id, { status: 'void', detail: `Bill ${row.number} voided - ${value.reason}` });
    return getPayable(store, actor, id, options);
  });
}

function listClauses(query, today) {
  const where = ['1 = 1'], params = [];
  if (query.status === 'open') where.push("x.status IN ('unpaid', 'partial')");
  else if (query.status === 'overdue') { where.push("x.status IN ('unpaid', 'partial') AND x.due_date < ?"); params.push(today); }
  else if (query.status) { where.push('x.status = ?'); params.push(query.status); }
  if (query.supplier) { where.push('x.supplier LIKE ?'); params.push(`%${query.supplier}%`); }
  if (query.categoryId) { where.push('x.category_id = ?'); params.push(query.categoryId); }
  if (query.dueFrom) { where.push('x.due_date >= ?'); params.push(query.dueFrom); }
  if (query.dueTo) { where.push('x.due_date <= ?'); params.push(query.dueTo); }
  if (query.from) { where.push('x.bill_date >= ?'); params.push(query.from); }
  if (query.to) { where.push('x.bill_date <= ?'); params.push(query.to); }
  if (query.text) {
    where.push('(x.number LIKE ? OR x.supplier LIKE ? OR x.invoice_number LIKE ? OR x.description LIKE ?)');
    params.push(...Array(4).fill(`%${query.text}%`));
  }
  return { sql: where.join(' AND '), params };
}

// Used by the list page and by the reports, which want every matching bill rather than a page.
export function matchingPayables(store, actor, input = {}, options = {}) {
  permit(actor, PAYABLE_READ_ROLES);
  const query = payableListSchema.parse(input);
  const today = todayFor(store, options);
  const { sql, params } = listClauses(query, today);
  const rows = store.all(`SELECT * FROM (${WITH_STATUS}) x WHERE ${sql} ORDER BY x.due_date, x.number`, ...params);
  return { query, today, rows };
}

export function listPayables(store, actor, input = {}, options = {}) {
  const { query, today, rows } = matchingPayables(store, actor, input, options);
  const live = rows.filter(row => row.status !== 'void');
  return {
    total: rows.length, limit: query.limit, offset: query.offset,
    amount: toPeso(live.reduce((sum, row) => sum + row.amount_cents, 0)),
    paid: toPeso(live.reduce((sum, row) => sum + row.paid_cents, 0)),
    outstanding: toPeso(live.reduce((sum, row) => sum + row.balance_cents, 0)),
    rows: rows.slice(query.offset, query.offset + query.limit).map(row => shapeSummary(row, today)),
  };
}

// The dashboard's view of the register, and the source of the due and overdue alerts. Null
// for anyone who may not see payables, so the figures are absent rather than hidden.
export function payablesSummary(store, actor, options = {}) {
  if (!PAYABLE_READ_ROLES.includes(actor.role)) return null;
  const today = todayFor(store, options);
  const dueSoonDays = Number(store.config().dueSoonDays ?? 7);
  const horizon = addDays(today, dueSoonDays);
  const rows = store.all(`SELECT * FROM (${WITH_STATUS}) x WHERE x.status <> 'void' ORDER BY x.due_date, x.number`);
  const open = rows.filter(row => isOpenStatus(row.status));
  const overdue = open.filter(row => row.due_date < today);
  const dueSoon = open.filter(row => row.due_date >= today && row.due_date <= horizon);
  const sum = (list, key) => toPeso(list.reduce((total, row) => total + row[key], 0));
  return {
    today, dueSoonDays,
    total: sum(rows, 'amount_cents'), paid: sum(rows, 'paid_cents'), outstanding: sum(open, 'balance_cents'),
    count: rows.length, openCount: open.length, paidCount: rows.filter(row => row.status === 'paid').length,
    overdue: overdue.map(row => shapeSummary(row, today)), overdueAmount: sum(overdue, 'balance_cents'),
    dueSoon: dueSoon.map(row => shapeSummary(row, today)), dueSoonAmount: sum(dueSoon, 'balance_cents'),
    alerts: overdue.length + dueSoon.length,
  };
}

// ---------------------------------------------------------------- payment requests against a bill

// Called by the request service before a request filed against a bill is saved. The request
// may not ask for more than is left once what is paid and what other requests hold are taken
// off - which is what stops a bill being paid twice.
export function checkPayableLink(store, actor, { kind, payableId, totalCents, requestId = null }) {
  if (!payableId) return null;
  permit(actor, PAYABLE_READ_ROLES);
  if (kind !== 'payment') throw new AppError('Only a Payment Request can be filed against a bill on the payables register.');
  const row = payableFigures(store, payableId);
  if (row.voided) throw new AppError(`Bill ${row.number} is void and can no longer be paid.`, 409);
  const others = store.get(`SELECT COALESCE(SUM(total_cents), 0) AS n FROM requests WHERE payable_id = ? AND status IN ${IN_FLIGHT} AND id <> ?`, payableId, requestId ?? '').n;
  const remaining = row.amount_cents - row.paid_cents - others;
  if (totalCents > remaining) {
    throw new AppError(`This request for ${toPeso(totalCents).toFixed(2)} is more than the ${toPeso(Math.max(remaining, 0)).toFixed(2)} remaining on bill ${row.number} after what is paid and what other requests already hold.`, 409);
  }
  return row;
}

// The release-time check: what is released may not take the bill past fully paid.
export function payableBalanceCents(store, payableId) {
  const row = payableFigures(store, payableId);
  return { number: row.number, balanceCents: row.amount_cents - row.paid_cents };
}

// ---------------------------------------------------------------- documents

export function uploadPayableDocument(store, actor, payableId, input) {
  permit(actor, PAYABLE_WRITE_ROLES);
  const value = documentSchema.parse(input);
  if (!ALLOWED_MIME.includes(value.mime)) throw new AppError(`Attach a PDF or an image. "${value.mime}" is not accepted.`);
  const content = Buffer.from(value.content, 'base64');
  if (!content.length) throw new AppError('The attached file is empty.');
  if (content.length > MAX_BYTES) throw new AppError(`Attachments are limited to ${Math.floor(MAX_BYTES / 1_000_000)} MB.`, 413);
  return store.transaction(() => {
    const row = payableFigures(store, payableId);
    if (row.voided) throw new AppError(`Bill ${row.number} is void; nothing more can be attached to it.`, 409);
    const document = { id: randomUUID(), name: value.name, mime: value.mime, size: content.length, uploadedBy: actor.fullName, uploadedAt: new Date().toISOString() };
    store.run('INSERT INTO payable_documents(id, payable_id, name, mime, size, uploaded_by, uploaded_at, content) VALUES(?,?,?,?,?,?,?,?)',
      document.id, payableId, document.name, document.mime, document.size, document.uploadedBy, document.uploadedAt, content);
    store.log(actor, 'attach', 'payable', payableId, { status: row.status, detail: `Document attached: ${document.name}` });
    return document;
  });
}

export function getPayableDocument(store, actor, id) {
  permit(actor, PAYABLE_READ_ROLES);
  const row = found(store.get('SELECT d.*, p.number FROM payable_documents d JOIN payables p ON p.id = d.payable_id WHERE d.id = ?', id), 'Document');
  return { name: row.name, mime: row.mime, content: row.content, payableNumber: row.number };
}
