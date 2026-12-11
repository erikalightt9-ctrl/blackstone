// The single source of truth for request status. Every state change goes through
// `transition`, so no route can invent a status or skip a step.
//
// The flow is deliberately short. Three people move a request:
//   Maker     prepares it and submits it
//   Approver  approves or rejects it (the only role that can)
//   Releaser  then releases the payment or disburses the cash
// Final approval is a physical signature on the printed form, not a step in this system;
// the selected final approver's name is printed in the PDF's signature block.
import { DECIDER_ROLES } from './defaults.mjs';

export const KINDS = ['payment', 'petty_cash'];
// A Payment Request may be paid by several checks. While what has been released is less than
// the approved amount it is "partial"; once released in full it is "paid".
export const STATUSES = ['draft', 'submitted', 'approved', 'partial', 'paid', 'disbursed', 'rejected', 'cancelled'];
export const STATUS_LABELS = {
  draft: 'Draft', submitted: 'For Approval', approved: 'Approved', partial: 'Partially Disbursed',
  paid: 'Fully Disbursed', disbursed: 'Disbursed', rejected: 'Rejected', cancelled: 'CANCELLED',
};
export const KIND_LABELS = { payment: 'Payment Request', petty_cash: 'Petty Cash Request' };

const shared = {
  submit: { from: ['draft'], to: 'submitted', roles: ['admin', 'maker', 'requester'] },
  approve: { from: ['submitted'], to: 'approved', roles: DECIDER_ROLES },
  reject: { from: ['submitted'], to: 'rejected', roles: DECIDER_ROLES },
  // Before approval the Releaser or the Administrator may cancel. After approval - even once
  // money has gone out - only the Administrator may, and the checks and the money are not
  // touched by it: each check is cancelled on its own, and money that comes back is recorded
  // as a refund or return.
  cancel: { from: ['draft', 'submitted', 'approved', 'partial', 'paid', 'disbursed'], to: 'cancelled', roles: ['admin', 'approver'], adminOnlyFrom: ['approved', 'partial', 'paid', 'disbursed'] },
};
export const ACTIONS = {
  payment: {
    ...shared,
    // Adds one check or transfer, released at once or prepared now and released later (a
    // post-dated check). The request moves to Partially or Fully Released as checks go out.
    release: { from: ['approved', 'partial'], to: null, roles: ['admin', 'approver'] },
    // The releaser confirms the payee's bank account before a transfer goes out; the status is untouched.
    'verify-bank': { from: ['submitted', 'approved', 'partial'], to: null, roles: ['admin', 'approver'] },
  },
  petty_cash: {
    ...shared,
    disburse: { from: ['approved'], to: 'disbursed', roles: ['admin', 'approver'] },
    return: { from: ['disbursed', 'cancelled'], to: null, roles: ['admin', 'approver'] }, // A ledger reversal; the status is untouched.
  },
};

// Draft is the only status whose own particulars, amounts and categories may be rewritten.
export const isEditable = status => status === 'draft';
// From approval onward the financial record is permanent: correct it by cancelling and re-filing.
export const isFinanciallyLocked = status => ['approved', 'partial', 'paid', 'disbursed', 'rejected', 'cancelled'].includes(status);
export const isTerminal = status => ['paid', 'disbursed', 'rejected', 'cancelled'].includes(status);
export const isOpen = status => !isTerminal(status);

export function actionFor(kind, action) {
  const rule = ACTIONS[kind]?.[action];
  if (!rule) throw new WorkflowError(`Unknown action "${action}" for a ${KIND_LABELS[kind] || kind}.`, 404);
  return rule;
}
export class WorkflowError extends Error { constructor(message, status = 400) { super(message); this.status = status; } }

export function transition(kind, action, current) {
  const rule = actionFor(kind, action);
  if (!rule.from.includes(current)) {
    throw new WorkflowError(`A ${STATUS_LABELS[current] || current} ${KIND_LABELS[kind] || kind} cannot be ${pastTense(action)}. Allowed from: ${rule.from.map(s => STATUS_LABELS[s]).join(', ')}.`, 409);
  }
  return rule.to ?? current;
}
const pastTense = action => ({ submit: 'submitted', approve: 'approved', reject: 'rejected', cancel: 'cancelled', release: 'released', disburse: 'disbursed', return: 'reversed', 'verify-bank': 'bank-verified' })[action] || action;

// Actions a given role may attempt at all, used to shape the UI and to fail closed on the server.
export const permitsRole = (kind, action, role) => actionFor(kind, action).roles.includes(role);
// Whether this role may take this action at this status (some actions narrow to the
// administrator from a given status onward).
export const allowsAt = (rule, status, role) => rule.from.includes(status) && rule.roles.includes(role)
  && (!rule.adminOnlyFrom?.includes(status) || role === 'admin');
export const availableActions = (kind, status, role) => Object.entries(ACTIONS[kind] || {})
  .filter(([, rule]) => allowsAt(rule, status, role))
  .map(([action]) => action);
