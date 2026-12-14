import { createRequestsView } from './requests.js';
import { createPettyCashView } from './pettycash.js';
import { createReportsView } from './reports.js';
import { createBankView } from './bank.js';
import { createAccountsView } from './accounts.js';
import { createPayablesView } from './payables.js';

const root = document.querySelector('#app');
const dialog = document.querySelector('#dialog');
const toastBox = document.querySelector('#toast');

export const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const money = value => new Intl.NumberFormat('en-PH', { style: 'currency', currency: 'PHP', minimumFractionDigits: 2 }).format(Number(value) || 0);
// A bank account carries its own currency and its own number of decimal places, so amounts
// on the passbook are formatted from the account rather than assumed to be pesos.
// Amounts are typed, never stepped. A number input puts arrows on a money field and changes
// the figure if the wheel is scrolled over it, which is the last thing a ledger wants; and it
// silently rejects a pasted "1,250.00". This takes the text as written and reads the number
// from it, so separators, spaces and a currency symbol are all allowed.
export const amountField = (id, value) =>
  `<input id="${id}" type="text" inputmode="decimal" autocomplete="off" class="amount" value="${esc(value ?? '')}">`;

export const readAmount = text => {
  const cleaned = String(text ?? '').replace(/[\s,\u00a0\u20b1$\u20ac\u00a3\u00a5]/g, '');
  if (!cleaned) return 0;
  return /^\d*\.?\d*$/.test(cleaned) ? Number(cleaned) : NaN;
};

export const cash = (value, symbol = '', decimals = 2) =>
  `${symbol}${new Intl.NumberFormat('en-PH', { minimumFractionDigits: decimals, maximumFractionDigits: decimals }).format(Number(value) || 0)}`;
export const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(new Date());
export const longDate = () => new Intl.DateTimeFormat('en-PH', { timeZone: 'Asia/Manila', dateStyle: 'full' }).format(new Date());
export const stamp = value => (value ? new Date(value).toLocaleString('en-PH', { timeZone: 'Asia/Manila', dateStyle: 'medium', timeStyle: 'short' }) : '');
export const badge = (status, label) => `<span class="badge ${esc(status)}">${esc(label)}</span>`;
// The logo is optional: if public/brand/logo.png is absent the image removes itself and the
// wordmark beside it carries the branding. A CSP with no inline handlers means this is wired
// up in script rather than with an onerror attribute.
const hideMissingLogos = scope => scope.querySelectorAll('img[data-logo]').forEach(img => img.addEventListener('error', () => img.remove()));

let auth = null, boot = null, page = 'overview', stream = null;
const views = {};

// A change is sent once. The button that sent it stays disabled until the server answers, so
// a double click or an impatient second press cannot file the same thing twice.
// The button is the one the user pressed (recorded on click, which works in every browser,
// unlike focus); a change sent without a fresh press locks nothing.
let pressed = null;
document.addEventListener('click', event => {
  const button = event.target.closest?.('button');
  pressed = button ? { button, at: Date.now() } : null;
}, true);
const inFlight = new WeakMap(); // button -> number of its changes still being sent
export async function api(path, body, method = body === undefined ? 'GET' : 'POST') {
  const fresh = pressed && Date.now() - pressed.at < 1500 && pressed.button.isConnected ? pressed.button : null;
  const sender = method !== 'GET' && fresh && (inFlight.has(fresh) || !fresh.disabled) ? fresh : null;
  if (sender) {
    inFlight.set(sender, (inFlight.get(sender) || 0) + 1);
    sender.disabled = true; sender.setAttribute('aria-busy', 'true');
  }
  try { return await send(path, body, method); } finally {
    if (sender) {
      const left = inFlight.get(sender) - 1;
      if (left > 0) inFlight.set(sender, left);
      else { inFlight.delete(sender); sender.disabled = false; sender.removeAttribute('aria-busy'); }
    }
  }
}
async function send(path, body, method) {
  const response = await fetch(`/api${path}`, {
    method, credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': auth?.csrf || '' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = response.status === 204 ? {} : await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 401 && path !== '/login') { auth = null; renderLogin(); }
    throw new Error(data.error || 'The request could not be completed.');
  }
  return data;
}

// An open modal dialog covers the page and dims it, so while one is open the message is moved
// inside it: a validation error from a form must be readable while the form is still open.
export function toast(message, isError = false) {
  const holder = dialog.open ? dialog : document.body;
  const moved = toastBox.parentElement !== holder;
  if (moved) holder.append(toastBox);
  toastBox.classList.toggle('stop', isError);
  toastBox.classList.add('visible');
  // A live region that has just moved may miss a change made in the same moment, so the
  // text is set a frame later to make sure screen readers announce it.
  if (moved) { toastBox.textContent = ''; requestAnimationFrame(() => { toastBox.textContent = message; }); }
  else toastBox.textContent = message;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => toastBox.classList.remove('visible'), 5200);
}
export const fail = error => toast(error.message || String(error), true);

// Fields the server refuses to save without, wherever they appear. Taken from src/schema.mjs;
// a field that is required in one form only (a bank entry's particulars, a release's payee)
// is passed by that form as an extra.
const REQUIRED_FIELDS = ['dateRequested', 'requestedBy', 'supplier', 'billDate', 'dueDate', 'amount', 'entryDate',
  'receivedBy', 'datePrepared', 'dateReleased', 'reason', 'balance', 'accountName', 'code', 'name', 'username',
  'fullName', 'email', 'next', 'identifier', 'pay-amount', 'pay-date'];

// Marks each required field with a scarlet asterisk after its label text, tells assistive
// technology, and adds one legend to the dialog. The server still validates everything.
function markRequired(extra) {
  let marked = 0;
  for (const id of [...REQUIRED_FIELDS, ...extra]) {
    const control = dialog.querySelector(`.dialog-body [id="${id}"]`);
    const label = control?.closest('label.field');
    if (!label || control.disabled || label.classList.contains('check')) continue;
    control.setAttribute('aria-required', 'true');
    const text = [...label.childNodes].find(node => node.nodeType === Node.TEXT_NODE && node.textContent.trim());
    if (!text) continue;
    // The label is a column of text and control, so the text and its star share one line.
    const caption = document.createElement('span');
    caption.className = 'field-caption';
    text.before(caption);
    caption.append(text);
    const star = document.createElement('span');
    star.className = 'req'; star.setAttribute('aria-hidden', 'true'); star.textContent = '*';
    caption.append(star);
    marked++;
  }
  if (marked) dialog.querySelector('.dialog-body').insertAdjacentHTML('afterbegin', '<p class="req-note"><span class="req" aria-hidden="true">*</span>Required field</p>');
}

export function openDialog(title, bodyHtml, footerHtml = '', { required = [] } = {}) {
  dialog.innerHTML = `<form method="dialog"><div class="dialog-head"><h2>${esc(title)}</h2><button class="ghost" value="cancel" aria-label="Close">&#10005;</button></div></form>
    <div class="dialog-body">${bodyHtml}</div><div class="dialog-foot">${footerHtml}</div>`;
  markRequired(required);
  if (!dialog.open) dialog.showModal();
  // A message still showing stays readable above the dialog rather than under its backdrop.
  if (toastBox.classList.contains('visible')) dialog.append(toastBox);
  return dialog;
}
// Closing hands a message back to the page, so a confirmation given just before the dialog
// closes is not hidden with it.
export const closeDialog = () => {
  if (dialog.contains(toastBox)) document.body.append(toastBox);
  dialog.close();
};
// The close button and Escape close the dialog without closeDialog, so the same hand-back runs here.
dialog.addEventListener('close', () => { if (dialog.contains(toastBox)) document.body.append(toastBox); });
// Getters, not snapshots: a view is built once and must always read the live session and
// bootstrap data, which every committed change refreshes underneath it.
export const context = () => ({
  get auth() { return auth; },
  get boot() { return boot; },
  api, esc, money, cash, amountField, readAmount, today, stamp, badge, toast, fail, openDialog, closeDialog, refresh, setPage, categoriesFor,
});
export const categoriesFor = (selected = '') => boot.categories
  .filter(category => category.active || category.id === selected)
  .map(category => `<option value="${category.id}"${category.id === selected ? ' selected' : ''}>${esc(category.name)}${category.active ? '' : ' (inactive)'}</option>`).join('');

const can = (...roles) => roles.includes(auth.user.role);

// Line icons, drawn once here and reused by the navigation, top bar and dashboard.
const ICONS = {
  dashboard: '<rect x="3" y="3" width="7" height="9" rx="1.5"/><rect x="14" y="3" width="7" height="5" rx="1.5"/><rect x="14" y="12" width="7" height="9" rx="1.5"/><rect x="3" y="16" width="7" height="5" rx="1.5"/>',
  payables: '<rect x="3" y="4" width="18" height="17" rx="2"/><path d="M8 2v4M16 2v4M3 10h18M12 13.5v3l2 1.2"/>',
  payment: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h4"/>',
  petty_cash: '<path d="M5 3h14v18l-3-2-2 2-2-2-2 2-2-2-3 2z"/><path d="M9 8h6M9 12h6"/>',
  fund: '<path d="M3 7a2 2 0 0 1 2-2h12v4"/><path d="M3 7v11a2 2 0 0 0 2 2h15V9H5a2 2 0 0 1-2-2z"/><circle cx="16" cy="14.5" r="1.2"/>',
  bank: '<path d="M3 10l9-6 9 6"/><path d="M5 10v8M9.5 10v8M14.5 10v8M19 10v8M3 21h18"/>',
  accounts: '<rect x="2.5" y="5" width="19" height="14" rx="2"/><path d="M2.5 10h19M6.5 15h4"/>',
  reports: '<path d="M4 20V10M10 20V4M16 20v-7M21 20H3"/>',
  settings: '<path d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1"/><circle cx="15" cy="6" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="18" r="2"/>',
  bell: '<path d="M6 8a6 6 0 1 1 12 0c0 7 3 8 3 8H3s3-1 3-8"/><path d="M10 20a2 2 0 0 0 4 0"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>',
  menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
  collapse: '<path d="M11 17l-5-5 5-5M18 17l-5-5 5-5"/>',
  key: '<circle cx="8" cy="15" r="4"/><path d="M11 12l9-9M17 6l3 3"/>',
  logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>',
  alert: '<path d="M12 3l10 18H2z"/><path d="M12 10v5M12 18h.01"/>',
  pen: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>',
  send: '<path d="M22 2L11 13M22 2l-7 20-4-9-9-4z"/>',
  check: '<path d="M20 6L9 17l-5-5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
};
export const icon = name => `<span class="icon" aria-hidden="true"><svg viewBox="0 0 24 24">${ICONS[name] || ''}</svg></span>`;

// The sidebar groups modules by what they are for. The Dashboard is first, and the logo also
// leads home.
const NAV = [
  { group: 'Overview' },
  { id: 'overview', label: 'Dashboard', icon: 'dashboard' },
  { group: 'Transactions' },
  { id: 'payables', label: 'Payables', icon: 'payables', needs: b => b.canSeePayables, count: b => b.dashboard.payables?.alerts || 0 },
  { id: 'payment', label: 'Payment Requests', icon: 'payment', count: b => b.dashboard.payment.forApproval || 0 },
  { id: 'petty_cash', label: 'Petty Cash Requests', icon: 'petty_cash', count: b => b.dashboard.pettyCash.forApproval || 0 },
  { group: 'Cash & Bank' },
  { id: 'fund', label: 'Petty Cash Fund', icon: 'fund', needs: b => b.canSeePettyCashFund },
  { id: 'bank', label: 'Bank Records', icon: 'bank', needs: b => b.canEncodeBankRecords || b.user.role === 'viewer' },
  { id: 'accounts', label: 'Bank Accounts', icon: 'accounts', needs: b => b.canManageBankAccounts },
  { group: 'Insights' },
  { id: 'reports', label: 'Reports', icon: 'reports' },
  { group: 'Administration', needs: () => can('admin') },
  { id: 'settings', label: 'Settings', icon: 'settings', needs: () => can('admin') },
];
const pageItem = id => NAV.find(item => item.id === id);
const groupOf = id => {
  let group = '';
  for (const item of NAV) { if (item.group) group = item.group; else if (item.id === id) return group; }
  return '';
};

// A preset travels with a page change (a dashboard figure opening its records) and is used
// once, by the view that the change opens.
let preset = null;
export function setPage(next, filters = null) {
  // Opening a page from the menu starts it on its default filters, so a filter carried in from
  // a dashboard figure never lingers; staying on the same page keeps what the user chose.
  preset = filters || (next !== page ? {} : null);
  page = next;
  document.querySelector('.shell')?.classList.remove('open');
  window.scrollTo(0, 0);
  render();
}

export async function refresh({ silent = false } = {}) {
  try {
    boot = await api('/bootstrap');
    if (!silent) render();
    else { renderContent(); renderTopbar(); renderNav(); }
  } catch (error) { fail(error); }
}

// Counts on the menu: bills overdue or due soon, and requests awaiting approval, refreshed with
// every committed change so the indicators are current without a reload.
function navButtons() {
  const visible = NAV.filter(item => !item.needs || item.needs(boot));
  return visible.map((item, index) => {
    if (item.group) {
      const next = visible[index + 1];
      return next && !next.group ? `<div class="nav-group">${esc(item.group)}</div>` : '';
    }
    const count = item.count ? item.count(boot) : 0;
    const active = page === item.id;
    return `<button data-page="${item.id}" title="${esc(item.label)}"${active ? ' aria-current="page" class="active"' : ''}>${icon(item.icon)}<span class="nav-label">${esc(item.label)}</span>${count ? `<span class="nav-count">${count}</span>` : ''}</button>`;
  }).join('');
}
function renderNav() {
  const nav = document.querySelector('#nav');
  if (!nav) return;
  nav.innerHTML = navButtons();
  nav.querySelectorAll('[data-page]').forEach(button => button.addEventListener('click', () => setPage(button.dataset.page)));
}

// The balance pill's tooltip: what the available figure is made of.
const fundTitle = fund => fund.committed ? `Cash on hand ${money(fund.onHand)}, less ${money(fund.committed)} approved and not yet disbursed` : `Cash on hand ${money(fund.onHand)}`;

// What needs someone's attention, most urgent first. Each item opens the records it counts.
function attention() {
  const { payment, pettyCash, payables } = boot.dashboard;
  const items = [];
  const toReview = boot.dashboard.liquidationsToReview;
  for (const [kind, page] of [['payment', 'payment'], ['petty_cash', 'petty_cash']]) {
    const count = toReview?.[kind];
    if (count) items.push({ icon: 'pen', title: `${count} liquidation${count === 1 ? '' : 's'} filed for review`, note: `${kind === 'payment' ? 'Payment' : 'Petty cash'} - check the report and receipts`, amount: null, go: [page, { status: 'liquidation-review' }] });
  }
  if (payables?.overdue.length) items.push({ tone: 'warn', icon: 'alert', title: `${payables.overdue.length} overdue bill${payables.overdue.length === 1 ? '' : 's'}`, note: 'Past their due date', amount: payables.overdueAmount, go: ['payables', { status: 'overdue' }] });
  if (payables?.dueSoon.length) items.push({ icon: 'clock', title: `${payables.dueSoon.length} bill${payables.dueSoon.length === 1 ? '' : 's'} due soon`, note: `Within ${payables.dueSoonDays} days`, amount: payables.dueSoonAmount, go: ['payables', { status: 'open' }] });
  if (payment.forApproval) items.push({ icon: 'pen', title: `${payment.forApproval} payment request${payment.forApproval === 1 ? '' : 's'} for approval`, note: 'Submitted, awaiting signature', amount: payment.forApprovalAmount, go: ['payment', { status: 'submitted' }] });
  if (pettyCash.forApproval) items.push({ icon: 'pen', title: `${pettyCash.forApproval} petty cash request${pettyCash.forApproval === 1 ? '' : 's'} for approval`, note: 'Submitted, awaiting signature', amount: pettyCash.forApprovalAmount, go: ['petty_cash', { status: 'submitted' }] });
  const unsigned = payment.checksAwaitingSignature, signed = payment.checksToRelease;
  const role = auth?.user?.role;
  if (unsigned?.count) {
    const filer = ['maker', 'requester'].includes(role);
    items.push({
      icon: 'pen', amount: unsigned.amount, go: ['payment', { status: 'approved' }],
      title: filer ? `${unsigned.count} payment${unsigned.count === 1 ? '' : 's'} issued - check ready for signature`
        : role === 'signatory' ? `${unsigned.count} check${unsigned.count === 1 ? '' : 's'} to sign` : `${unsigned.count} check${unsigned.count === 1 ? '' : 's'} awaiting signature`,
      note: filer ? 'Your request\'s check has been issued' : role === 'signatory' ? 'Click Signed once Sir VCC or Sir Demry has signed' : 'Issued, not yet signed',
    });
  }
  if (signed?.count) items.push({ icon: 'send', title: `${signed.count} check${signed.count === 1 ? '' : 's'} signed, ready for release`, note: 'Signed by the Approver - hand over and click Release', amount: signed.amount, go: ['payment', { status: 'paid' }] });
  if (payment.count.approved) items.push({ icon: 'send', title: `${payment.count.approved} payment${payment.count.approved === 1 ? '' : 's'} ready to release`, note: 'Approved, not yet released', amount: payment.amount.approved, go: ['payment', { status: 'approved' }] });
  if (pettyCash.count.approved) items.push({ icon: 'send', title: `${pettyCash.count.approved} cash request${pettyCash.count.approved === 1 ? '' : 's'} ready to disburse`, note: 'Approved, not yet disbursed', amount: pettyCash.amount.approved, go: ['petty_cash', { status: 'approved' }] });
  const requested = pettyCash.replenishments?.requested?.count || 0;
  if (pettyCash.seesFund && requested) items.push({ icon: 'fund', title: `${requested} replenishment${requested === 1 ? '' : 's'} requested`, note: 'Petty cash fund', amount: pettyCash.replenishments.requested.amount, go: ['fund'] });
  return items;
}

function renderTopbar() {
  const bar = document.querySelector('#topbar');
  if (!bar || !boot) return;
  // A live refresh rebuilds the bar; whatever the user was doing in it carries over.
  const focusId = bar.contains(document.activeElement) ? document.activeElement.id : '';
  const caret = focusId === 'global-search' ? [document.activeElement.selectionStart, document.activeElement.selectionEnd] : null;
  const openMenus = [...bar.querySelectorAll('.popover:not(.hidden)')].map(menu => menu.id);
  const item = pageItem(page);
  const alerts = attention();
  const urgent = alerts.length;
  const role = boot.roles.find(r => r.id === auth.user.role)?.label || auth.user.role;
  const initials = auth.user.fullName.split(/\s+/).filter(Boolean).slice(0, 2).map(word => word[0].toUpperCase()).join('') || '?';
  const searchValue = bar.querySelector('#global-search')?.value || '';
  bar.innerHTML = `
    <button class="icon-btn ghost menu-toggle" id="menu-toggle" aria-label="Open the menu">${icon('menu')}</button>
    <nav class="crumbs" aria-label="Breadcrumb"><span class="crumb-root">${esc(groupOf(page) || 'Overview')}</span><span class="sep">/</span><strong>${esc(item?.label || 'Dashboard')}</strong></nav>
    <div class="search pop-wrap" role="search">${icon('search')}
      <input id="global-search" type="search" placeholder="Search anything&hellip;" autocomplete="off" aria-label="Search requests and bills" value="${esc(searchValue)}"><kbd>/</kbd>
      <div class="popover hidden" id="search-results"></div></div>
    <div class="top-actions">
      ${boot.dashboard.pettyCash.seesFund ? `<button class="balance-pill" data-go="fund" title="${esc(fundTitle(boot.dashboard.pettyCash))}"><span>Petty cash available</span><strong>${money(boot.dashboard.pettyCash.balance)}</strong></button>`
        : boot.dashboard.pettyCash.seesBalance ? `<div class="balance-pill" title="${esc(fundTitle(boot.dashboard.pettyCash))}"><span>Petty cash available</span><strong>${money(boot.dashboard.pettyCash.balance)}</strong></div>` : ''}
      <div class="pop-wrap"><button class="icon-btn" id="bell" aria-label="${urgent} item${urgent === 1 ? '' : 's'} need attention" aria-haspopup="true">${icon('bell')}${urgent ? `<span class="dot-count">${urgent}</span>` : ''}</button>
        <div class="popover wide hidden" id="bell-menu"><div class="pop-head">Needs attention</div>
          ${alerts.length ? alerts.map((alert, index) => `<button class="pop-item ${alert.tone || ''}" data-alert="${index}">${icon(alert.icon)}<span>${esc(alert.title)}<small>${esc(alert.note)}</small></span>${alert.amount == null ? '' : `<span class="pop-amount">${money(alert.amount)}</span>`}</button>`).join('')
            : '<div class="pop-empty">You are all caught up. Nothing is overdue or waiting.</div>'}</div></div>
      <div class="pop-wrap"><button class="user-chip" id="profile" aria-haspopup="true"><span class="avatar">${esc(initials)}</span>
          <span class="user-meta"><strong>${esc(auth.user.fullName)}</strong><span>${esc(role)}</span></span></button>
        <div class="popover hidden" id="profile-menu"><div class="pop-head">${esc(auth.user.fullName)} &middot; ${esc(role)}</div>
          ${can('admin') ? `<button class="pop-item" data-go="settings">${icon('settings')}<span>Settings<small>Users, categories, numbering</small></span></button>` : ''}
          <button class="pop-item" id="change-password">${icon('key')}<span>Change password</span></button>
          <div class="pop-sep"></div>
          <button class="pop-item signout" id="sign-out">${icon('logout')}<span>Sign out</span></button></div></div>
    </div>`;
  bar.querySelector('#menu-toggle').addEventListener('click', () => document.querySelector('.shell').classList.add('open'));
  bar.querySelectorAll('[data-go]').forEach(button => button.addEventListener('click', () => setPage(button.dataset.go)));
  bar.querySelectorAll('[data-alert]').forEach(button => button.addEventListener('click', () => setPage(...alerts[Number(button.dataset.alert)].go)));
  bar.querySelector('#change-password').addEventListener('click', () => { closePopovers(); passwordDialog(); });
  bar.querySelector('#sign-out').addEventListener('click', signOut);
  togglePopover(bar.querySelector('#bell'), bar.querySelector('#bell-menu'));
  togglePopover(bar.querySelector('#profile'), bar.querySelector('#profile-menu'));
  wireSearch(bar.querySelector('#global-search'), bar.querySelector('#search-results'));
  openMenus.filter(id => id !== 'search-results').forEach(id => bar.querySelector(`#${id}`)?.classList.remove('hidden'));
  syncExpanded();
  if (focusId) {
    const again = bar.querySelector(`#${focusId}`);
    again?.focus();
    if (caret && again) { again.setSelectionRange(...caret); if (openMenus.includes('search-results')) again.dispatchEvent(new Event('input')); }
  }
}

const syncExpanded = () => [['#bell', '#bell-menu'], ['#profile', '#profile-menu']].forEach(([button, menu]) =>
  document.querySelector(button)?.setAttribute('aria-expanded', String(!document.querySelector(menu)?.classList.contains('hidden'))));
const closePopovers = () => { document.querySelectorAll('.popover').forEach(menu => menu.classList.add('hidden')); syncExpanded(); };
function togglePopover(button, menu) {
  button.addEventListener('click', event => {
    event.stopPropagation();
    const wasHidden = menu.classList.contains('hidden');
    closePopovers();
    menu.classList.toggle('hidden', !wasHidden);
    syncExpanded();
  });
  // Tabbing away from a menu closes it, as a click elsewhere does.
  button.parentElement.addEventListener('focusout', event => {
    if (event.relatedTarget && !button.parentElement.contains(event.relatedTarget)) { menu.classList.add('hidden'); syncExpanded(); }
  });
}
document.addEventListener('click', event => { if (!event.target.closest('.popover')) closePopovers(); });
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') { closePopovers(); document.querySelector('.shell')?.classList.remove('open'); }
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '') || document.activeElement?.isContentEditable || dialog.open;
  const plain = !event.ctrlKey && !event.metaKey && !event.altKey;
  if (event.key === '/' && plain && !typing && document.querySelector('#global-search')) { event.preventDefault(); document.querySelector('#global-search')?.focus(); }
});

// One search box for the whole system: payment requests, petty cash requests and, for those who
// may see them, bills. Results open the record itself.
function wireSearch(input, results) {
  let timer = null, seq = 0;
  const run = async () => {
    const mine = ++seq;
    const text = input.value.trim();
    if (text.length < 2) { results.classList.add('hidden'); return; }
    let payments, cashes, bills;
    try {
      const query = kind => api(`/requests?${new URLSearchParams({ kind, text, limit: '5' })}`);
      [payments, cashes, bills] = await Promise.all([query('payment'), query('petty_cash'),
        boot.canSeePayables ? api(`/payables?${new URLSearchParams({ text, limit: '5' })}`) : { rows: [] }]);
    } catch (error) {
      if (mine !== seq) return;
      results.innerHTML = `<div class="pop-empty">The search could not be run: ${esc(error.message)}</div>`;
      results.classList.remove('hidden');
      return;
    }
    if (mine !== seq || document.activeElement !== input) return;
    const hits = [
      ...payments.rows.map(row => ({ kind: 'payment', row, icon: 'payment', title: row.number, note: `${row.requestedBy} · ${row.statusLabel}`, amount: row.total })),
      ...cashes.rows.map(row => ({ kind: 'petty_cash', row, icon: 'petty_cash', title: row.number, note: `${row.requestedBy} · ${row.statusLabel}`, amount: row.total })),
      ...bills.rows.map(row => ({ kind: 'payables', row, icon: 'payables', title: `${row.number} · ${row.supplier}`, note: `Due ${row.dueDate} · ${row.statusLabel}`, amount: row.balance })),
    ];
    closePopovers();
    results.innerHTML = hits.length ? `<div class="pop-head">${hits.length} match${hits.length === 1 ? '' : 'es'}</div>${hits.map((hit, index) => `<button class="pop-item" data-hit="${index}">${icon(hit.icon)}<span>${esc(hit.title)}<small>${esc(hit.note)}</small></span><span class="pop-amount">${money(hit.amount)}</span></button>`).join('')}`
      : `<div class="pop-empty">Nothing matches &ldquo;${esc(text)}&rdquo;.</div>`;
    results.classList.remove('hidden');
    results.querySelectorAll('[data-hit]').forEach(button => button.addEventListener('click', () => openHit(hits[Number(button.dataset.hit)])));
  };
  input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(run, 280); });
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter') { clearTimeout(timer); run(); }
    if (event.key === 'Escape') { clearTimeout(timer); seq++; }
  });
  input.addEventListener('click', event => { event.stopPropagation(); if (input.value.trim().length >= 2) run(); });
}
function openHit(hit) {
  closePopovers();
  setPage(hit.kind);
  if (hit.kind === 'payables') views.payables?.detail(hit.row.id);
  else views.requests?.detail(hit.row.id);
}

async function signOut() {
  await api('/logout', {}).catch(() => {});
  auth = null; boot = null; stream?.close(); stream = null; renderLogin();
}

const MINI_KEY = 'fm.sidebar.mini';
function render() {
  if (!auth?.user) { renderLogin(); return; }
  if (!boot) { root.innerHTML = '<div class="loading">Loading&hellip;</div>'; refresh(); return; }
  const mini = localStorage.getItem(MINI_KEY) === '1';
  root.innerHTML = `<div class="shell${mini ? ' mini' : ''}">
    <aside class="sidebar" aria-label="Main menu">
      <button class="brand" data-page="overview" title="Go to the dashboard" aria-label="${esc(boot.config.companyName)} - go to the dashboard">
        <span class="brand-emblem" aria-hidden="true"></span><span class="brand-text"><strong>BLACK STONE</strong><small>Mineral Resources Inc</small></span><span class="brand-name">Financial Monitoring</span></button>
      <nav class="nav" id="nav" aria-label="Finance modules">${navButtons()}</nav>
      <div class="sidebar-foot"><p class="tagline">Stronger resources,<br>brighter tomorrow.</p><button class="collapse" id="collapse" title="Collapse or expand the menu">${icon('collapse')}<span class="collapse-label">Collapse menu</span></button></div>
    </aside>
    <div class="scrim" id="scrim"></div>
    <main class="main"><header class="topbar" id="topbar"></header><div class="content" id="content"></div></main>
  </div>`;
  hideMissingLogos(root);
  root.querySelectorAll('.sidebar [data-page]').forEach(button => button.addEventListener('click', () => setPage(button.dataset.page)));
  root.querySelector('#scrim').addEventListener('click', () => root.querySelector('.shell').classList.remove('open'));
  root.querySelector('#collapse').addEventListener('click', () => {
    const shell = root.querySelector('.shell');
    shell.classList.toggle('mini');
    localStorage.setItem(MINI_KEY, shell.classList.contains('mini') ? '1' : '0');
  });
  renderTopbar();
  renderContent();
  listen();
}

function renderContent() {
  const host = document.querySelector('#content');
  if (!host) return;
  const filters = preset; preset = null;
  host.classList.toggle('dashboard-content', page === 'overview');
  if (page === 'overview') return renderOverview(host);
  if (page === 'payables') return (views.payables ||= createPayablesView(context())).render(host, filters);
  if (page === 'payment' || page === 'petty_cash') return (views.requests ||= createRequestsView(context())).render(host, page, filters);
  if (page === 'fund') return (views.fund ||= createPettyCashView(context())).render(host);
  if (page === 'bank') return (views.bank ||= createBankView(context())).render(host);
  if (page === 'accounts') return (views.accounts ||= createAccountsView(context())).render(host);
  if (page === 'reports') return (views.reports ||= createReportsView(context())).render(host);
  if (page === 'settings') return renderSettings(host);
  return undefined;
}

// Live updates: any committed change anywhere refreshes the figures without a reload.
function listen() {
  if (stream) return;
  stream = new EventSource('/api/events');
  stream.addEventListener('change', () => refresh({ silent: true }));
  stream.addEventListener('error', () => { stream.close(); stream = null; setTimeout(() => { if (auth?.user) listen(); }, 5000); });
}

// Every figure on the dashboard is a way in: a tile names the page it opens and, where it
// counts requests or bills of one status, the filter that shows exactly those records.
function tile(label, value, note = '', go = null, urgent = false) {
  const body = `<strong>${esc(value)}</strong><span>${esc(label)}</span>${note ? `<em>${esc(note)}</em>` : ''}`;
  if (!go) return `<div class="tile">${body}</div>`;
  const [target, status] = go;
  return `<button class="tile${urgent ? ' urgent' : ''}" data-go="${target}"${status !== undefined ? ` data-status="${esc(status)}"` : ''} title="Open these records">${body}</button>`;
}
const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

// Bills overdue or due within the warning window, most urgent first. Shown only to those who
// may see the register; for everyone else the panel is simply absent.
function alertsPanel(payables) {
  if (!payables) return '';
  const rows = [...payables.overdue, ...payables.dueSoon].slice(0, 8);
  const more = payables.alerts - rows.length;
  return `<section class="module alerts">
    <div class="module-head"><div><h2><span class="card-emoji">${icon('payables')}</span>Payables</h2>
      <p class="muted sub-note">${plural(payables.openCount, 'bill')} open &middot; ${money(payables.paid)} paid to date</p></div>
      <div class="lead">${money(payables.outstanding)}<small>Outstanding</small></div></div>
    <div class="tiles">
      ${tile('Overdue', money(payables.overdueAmount), plural(payables.overdue.length, 'bill'), ['payables', 'overdue'], payables.overdue.length > 0)}
      ${tile(`Due in the next ${payables.dueSoonDays} days`, money(payables.dueSoonAmount), plural(payables.dueSoon.length, 'bill'), ['payables', 'open'])}
      ${tile('Billed in total', money(payables.total), `${plural(payables.count, 'bill')} on file`, ['payables', ''])}
    </div>
    ${rows.length ? `<div class="scroll"><table><thead><tr><th>Bill</th><th>Supplier</th><th>Due</th><th class="right">Balance</th></tr></thead><tbody>
      ${rows.map(bill => `<tr class="clickable" data-bill="${bill.id}"><td><span class="ref">${esc(bill.number)}</span></td><td>${esc(bill.supplier)}</td>
        <td>${esc(bill.dueDate)}${bill.overdue ? `<small class="overdue">${plural(bill.daysOverdue, 'day')} overdue</small>`
          : `<small class="due-soon">${bill.daysUntilDue === 0 ? 'Due today' : `Due in ${plural(bill.daysUntilDue, 'day')}`}</small>`}</td>
        <td class="right">${money(bill.balance)}</td></tr>`).join('')}</tbody></table></div>`
      : '<div class="empty"><strong>Nothing due</strong>No bill is overdue or due soon.</div>'}
    <div class="module-foot"><span>${more > 0 ? `${more} more due or overdue &middot; ` : ''}Paid through Payment Requests</span><button class="small" data-go="payables">Open payables &rarr;</button></div>
  </section>`;
}

// Where the money goes: the largest categories across every request the viewer may see.
function categoriesPanel(categories) {
  if (!categories?.length) return '';
  const top = Math.max(...categories.map(row => row.amount), 1);
  return `<section class="module"><div class="module-head"><div><h2><span class="card-emoji">${icon('reports')}</span>Expenses by category</h2>
      <p class="muted sub-note">Payment and petty cash requests, excluding cancelled and rejected</p></div></div>
    <div class="bars">${categories.map(row => `<div class="bar-row"><span>${esc(row.name)}</span>
      <div class="bar"><i data-share="${(row.amount / top * 100).toFixed(1)}"></i></div><strong>${money(row.amount)}</strong></div>`).join('')}</div>
    <div class="module-foot"><span>Daily, weekly, monthly and annual figures are in Reports.</span><button class="small" data-go="reports">Open reports &rarr;</button></div>
  </section>`;
}

// The four headline figures. The first is the money on hand (or, for those who do not keep
// the fund, the bills owed); the rest are the work waiting on someone, flagged when urgent.
function headline({ payment, pettyCash, payables }) {
  const pending = payment.forApproval + pettyCash.forApproval;
  const pendingAmount = payment.forApprovalAmount + pettyCash.forApprovalAmount;
  const ready = payment.count.approved + pettyCash.count.approved;
  const readyAmount = payment.amount.approved + pettyCash.amount.approved;
  const card = ({ go, status, mark, iconName, label, value, note, hero = false, urgent = false, flag = '' }) =>
    `<button class="summary-item${hero ? ' hero' : ''}${urgent ? ' urgent' : ''}" data-go="${go}"${status !== undefined ? ` data-status="${esc(status)}"` : ''}>
      <span class="summary-mark ${mark}" aria-hidden="true"><svg viewBox="0 0 24 24">${ICONS[iconName]}</svg></span>
      <div><span>${esc(label)}</span><strong>${esc(value)}</strong><small>${esc(note)}</small></div>${flag ? `<span class="flag">${esc(flag)}</span>` : ''}</button>`;
  const first = pettyCash.seesBalance
    ? card({ go: pettyCash.seesFund ? 'fund' : 'petty_cash', mark: '', iconName: 'fund', label: 'Petty cash available', value: money(pettyCash.balance), note: !pettyCash.fundOpened ? 'Fund not yet opened' : pettyCash.committed ? `${money(pettyCash.onHand)} on hand, less ${money(pettyCash.committed)} approved` : 'Cash on hand', hero: true })
    : payables
      ? card({ go: 'payables', status: 'open', mark: '', iconName: 'payables', label: 'Payables outstanding', value: money(payables.outstanding), note: `${plural(payables.openCount, 'bill')} open`, hero: true })
      : card({ go: 'payment', status: '', mark: '', iconName: 'payment', label: 'Payment requests filed', value: money(payment.totalAmount), note: plural(payment.total, 'request'), hero: true });
  const approvalTarget = payment.forApproval || !pettyCash.forApproval ? 'payment' : 'petty_cash';
  const releaseTarget = payment.count.approved || !pettyCash.count.approved ? 'payment' : 'petty_cash';
  const last = payables
    ? card({ go: 'payables', status: 'overdue', mark: 'release', iconName: 'alert', label: 'Overdue bills', value: money(payables.overdueAmount), note: payables.overdue.length ? `${plural(payables.overdue.length, 'bill')} past due` : 'Nothing past due', urgent: payables.overdue.length > 0, flag: payables.overdue.length ? 'Urgent' : '' })
    : card({ go: 'payment', status: 'paid', mark: 'settled', iconName: 'check', label: 'Payments released', value: money(payment.amount.paid), note: plural(payment.count.paid, 'request') });
  return `<div class="overview-summary" aria-label="Headline figures">${first}
    ${card({ go: approvalTarget, status: 'submitted', mark: 'signature', iconName: 'pen', label: 'Pending approval', value: plural(pending, 'request'), note: `${money(pendingAmount)} awaiting signature`, flag: pending ? 'Action' : '' })}
    ${card({ go: releaseTarget, status: 'approved', mark: 'settled', iconName: 'send', label: 'Ready for release', value: plural(ready, 'request'), note: `${money(readyAmount)} approved, not yet paid out` })}
    ${last}</div>`;
}

// The dashboard follows the approved reference: a hero with the mascot and greeting, the
// headline figures, then every module card in turn.
const moduleFoot = (note, go, label = 'Open module') =>
  `<div class="module-foot"><span>${esc(note)}</span><button class="small" data-go="${go}">${esc(label)} &rarr;</button></div>`;

// Requests in other currencies are counted but never added into the peso figure; their own
// totals are listed beside it.
const foreignNote = foreign => (foreign?.length ? ` &middot; plus ${foreign.map(item => `${esc(item.currency)} ${cash(item.amount)}`).join(', ')}` : '');

function paymentCard(payment) {
  return `<section class="module">
    <div class="module-head"><div><h2><span class="card-emoji">${icon('payment')}</span>Payment Requests</h2><p class="muted sub-note">${plural(payment.total, 'request')} on file</p></div>
      <div class="lead">${money(payment.totalAmount)}<small>Total filed${foreignNote(payment.foreign)}</small></div></div>
    <div class="tiles">
      ${tile('Drafts', payment.count.draft, money(payment.amount.draft), ['payment', 'draft'])}
      ${tile('For approval', payment.forApproval, money(payment.forApprovalAmount), ['payment', 'submitted'])}
      ${tile('Approved, for release', payment.count.approved, money(payment.amount.approved), ['payment', 'approved'])}
      ${tile('Partially disbursed', payment.count.partial, money(payment.amount.partial), ['payment', 'partial'])}
      ${tile('Fully disbursed', payment.count.paid, money(payment.amount.paid), ['payment', 'paid'])}
      ${tile('Cancelled', payment.count.cancelled, money(payment.amount.cancelled), ['payment', 'cancelled'])}
      ${tile('Rejected', payment.count.rejected, money(payment.amount.rejected), ['payment', 'rejected'])}
    </div>
    ${moduleFoot('Maker prepares \u2192 Approver approves \u2192 Releaser releases', 'payment')}
  </section>`;
}
function pettyCashCard(pettyCash) {
  return `<section class="module">
    <div class="module-head"><div><h2><span class="card-emoji">${icon('petty_cash')}</span>Petty Cash Requests</h2><p class="muted sub-note">${plural(pettyCash.total ?? 0, 'request')} on file</p></div>
      <div class="lead">${money(pettyCash.totalAmount ?? 0)}<small>Total filed</small></div></div>
    <div class="tiles">
      ${tile('Drafts', pettyCash.count.draft, money(pettyCash.amount.draft), ['petty_cash', 'draft'])}
      ${tile('For approval', pettyCash.forApproval, money(pettyCash.forApprovalAmount), ['petty_cash', 'submitted'])}
      ${tile('Approved, for disbursement', pettyCash.count.approved, money(pettyCash.amount.approved), ['petty_cash', 'approved'])}
      ${tile('Disbursed', pettyCash.count.disbursed, money(pettyCash.amount.disbursed), ['petty_cash', 'disbursed'])}
      ${tile('Cancelled', pettyCash.count.cancelled, money(pettyCash.amount.cancelled), ['petty_cash', 'cancelled'])}
      ${tile('Rejected', pettyCash.count.rejected, money(pettyCash.amount.rejected), ['petty_cash', 'rejected'])}
    </div>
    ${moduleFoot('Cash requested \u2192 signed on paper \u2192 disbursed from the fund', 'petty_cash')}
  </section>`;
}
function fundCard(pettyCash) {
  const funded = pettyCash.replenishments.funded || { count: 0, amount: 0 };
  const requested = pettyCash.replenishments.requested || { count: 0, amount: 0 };
  return `<section class="module">
    <div class="module-head"><div><h2><span class="card-emoji">${icon('fund')}</span>Petty Cash Fund</h2><p class="muted sub-note">${pettyCash.fundOpened ? 'Fund is open' : 'Fund not yet opened'}</p></div>
      <div class="lead">${money(pettyCash.balance)}<small>Cash on hand</small></div></div>
    <div class="tiles">
      ${tile('Disbursed from the fund', pettyCash.count.disbursed, money(pettyCash.amount.disbursed), ['petty_cash', 'disbursed'])}
      ${tile('Waiting to be disbursed', pettyCash.count.approved, money(pettyCash.amount.approved), ['petty_cash', 'approved'])}
      ${tile('Replenishments funded', funded.count, money(funded.amount), ['fund'])}
      ${tile('Replenishments requested', requested.count, money(requested.amount), ['fund'], requested.count > 0)}
    </div>
    ${moduleFoot('Every movement is a permanent ledger entry with its running balance', 'fund')}
  </section>`;
}
function bankCard(bank) {
  return `<section class="module">
    <div class="module-head"><div><h2><span class="card-emoji">${icon('bank')}</span>Bank Records</h2><p class="muted sub-note">${bank.entries} passbook entr${bank.entries === 1 ? 'y' : 'ies'} encoded</p></div>
      ${bank.balances.length === 1 ? `<div class="lead">${cash(bank.balances[0].balance, bank.balances[0].symbol, bank.balances[0].decimals)}<small>${esc(bank.balances[0].currency)} balance</small></div>` : ''}</div>
    <div class="tiles">
      ${bank.balances.length ? bank.balances.slice(0, 5).map(item => tile(item.account, cash(item.balance, item.symbol, item.decimals), `${item.currency} \u00b7 as of ${item.asOf}`, ['bank'])).join('')
        : tile('Accounts opened', 0, 'enter a beginning balance to start', ['bank'])}
      ${bank.balances.length > 5 ? tile('Other accounts', bank.balances.length - 5, 'see Bank Records', ['bank']) : ''}
    </div>
    ${moduleFoot('Copied from the official passbook, every correction tracked', 'bank')}
  </section>`;
}

function renderOverview(host) {
  const { payment, pettyCash, bank, payables, categories } = boot.dashboard;
  const role = boot.roles.find(r => r.id === auth.user.role)?.label || auth.user.role;
  const modules = [
    paymentCard(payment),
    payables ? alertsPanel(payables) : '',
    pettyCashCard(pettyCash),
    pettyCash.seesFund ? fundCard(pettyCash) : '',
    bank ? bankCard(bank) : '',
  ].filter(Boolean);
  host.innerHTML = `<section class="dash-hero">
      <div class="hero-copy"><h1>Finance <span>Dashboard</span></h1>
        <p>Every request, approval, payment and petty cash movement in one place.</p></div>
      <img class="hero-mascot" src="/brand/mascot.png" alt="">
      <div class="hello-card"><strong>Hi, ${esc(auth.user.fullName)}!</strong><span>${esc(role)}</span><span class="hello-date">${esc(longDate())}</span></div>
    </section>
    ${headline(boot.dashboard)}
    <div class="dash-modules">${modules.join('')}</div>
    ${categoriesPanel(categories)}`;
  wireOverview(host);
}

function wireOverview(host) {
  host.querySelectorAll('[data-go]').forEach(button => button.addEventListener('click', () => {
    const status = button.dataset.status;
    setPage(button.dataset.go, status !== undefined ? { status } : null);
  }));
  // Set through the CSSOM: the security policy refuses inline style attributes.
  host.querySelectorAll('[data-share]').forEach(bar => { bar.style.width = `${Math.min(Number(bar.dataset.share) || 0, 100)}%`; });
  host.querySelectorAll('[data-bill]').forEach(row => row.addEventListener('click', () => {
    setPage('payables');
    views.payables?.detail(row.dataset.bill);
  }));
}

function passwordDialog() {
  openDialog('Change password', `<div class="form-grid">
      <label class="field full">Current password<input type="password" id="current" autocomplete="current-password"></label>
      <label class="field full">New password<input type="password" id="next" autocomplete="new-password"><small>At least 12 characters. You will be signed out afterwards.</small></label>
    </div>`, '<button id="cancel">Cancel</button><button class="primary" id="save">Change password</button>');
  dialog.querySelector('#cancel').addEventListener('click', closeDialog);
  dialog.querySelector('#save').addEventListener('click', async () => {
    try {
      await api('/password', { currentPassword: dialog.querySelector('#current').value, newPassword: dialog.querySelector('#next').value });
      closeDialog(); auth = null; boot = null; renderLogin();
      toast('Password changed. Please sign in again.');
    } catch (error) { fail(error); }
  });
}

// ---------------------------------------------------------------- settings
async function renderSettings(host) {
  host.innerHTML = '<div class="loading">Loading settings&hellip;</div>';
  const [categories, users, config] = await Promise.all([api('/categories?all=1'), api('/users'), api('/config')]);
  host.innerHTML = `<div class="page-head"><div><div class="eyebrow">Administration</div><h1>Settings</h1>
      <p class="muted">Accounting categories, numbering, approvers and the accounts that may sign in.</p></div></div>
    <section class="panel"><div class="panel-head"><div><h2>Accounting Category Master List</h2>
        <p>Categories are internal. They stay off the standard request copy and appear only on the Accounting / Internal copy.</p></div>
      <button class="primary small" id="new-category">Add category</button></div>
      <div class="scroll"><table><thead><tr><th>Code</th><th>Category</th><th>Status</th><th></th></tr></thead><tbody>
        ${categories.map(category => `<tr><td><strong>${esc(category.code)}</strong></td><td>${esc(category.name)}</td>
          <td>${badge(category.active ? 'approved' : 'cancelled', category.active ? 'Active' : 'Deactivated')}</td>
          <td class="right"><button class="small" data-category="${category.id}">Edit</button></td></tr>`).join('')}
      </tbody></table></div></section>

    <section class="panel"><div class="panel-head"><div><h2>Numbering, approvers and company</h2>
      <p>Reference number formats accept {YYYY}, {YY}, {MM} and {SEQ:n}.</p></div></div>
      <div class="panel-body"><div class="form-grid">
        <label class="field">Company name<input id="companyName" value="${esc(config.companyName)}"></label>
        <label class="field">Currency symbol<input id="currencySymbol" value="${esc(config.currencySymbol)}"></label>
        <label class="field">Payment Request numbering<input id="paymentNumberFormat" value="${esc(config.paymentNumberFormat)}"></label>
        <label class="field">Petty Cash numbering<input id="pettyCashNumberFormat" value="${esc(config.pettyCashNumberFormat)}"></label>
        <label class="field">Replenishment numbering<input id="replenishmentNumberFormat" value="${esc(config.replenishmentNumberFormat)}"></label>
        <label class="field">Payables (bill) numbering<input id="payableNumberFormat" value="${esc(config.payableNumberFormat)}"></label>
        <label class="field">Warn of bills due within (days)<input id="dueSoonDays" type="number" min="0" max="365" value="${esc(config.dueSoonDays ?? 7)}">
          <small>Bills due within this many days are flagged on the dashboard and the Payables menu.</small></label>
        <label class="field">Default approver<select id="defaultFinalApprover">
          ${config.finalApprovers.map(name => `<option${name === config.defaultFinalApprover ? ' selected' : ''}>${esc(name)}</option>`).join('')}</select></label>
        <label class="field full">Authorized approvers<input id="finalApprovers" value="${esc(config.finalApprovers.join(', '))}">
          <small>Comma separated. These are the choices in the Approved By dropdown, and the name printed on the Approved By line of the PDF.</small></label>
        <label class="field">Default currency for a new bank account<input id="baseCurrency" value="${esc(config.baseCurrency || '')}">
          <small>A code from the currency list. It only decides which one a new account is offered first.</small></label>
        <label class="field full">Bank account types<input id="accountTypes" value="${esc((config.accountTypes || []).join(', '))}">
          <small>Comma separated. Offered when adding a bank account; any other wording can still be typed in.</small></label>
      </div></div>
      <div class="dialog-foot"><button class="primary" id="save-config">Save configuration</button></div></section>

    <section class="panel"><div class="panel-head"><div><h2>Registered accounts</h2>
      <p>Only an address registered here can open the system: there is no self sign-up. People sign in with their email or username. Approval itself happens on paper, so Demry Cheng and Vicente Cheng hold no account.</p></div>
      <button class="primary small" id="new-user">Register account</button></div>
      ${boot.mailConfigured ? '' : '<div class="notice">Email is not configured, so reset links cannot be sent. Use <strong>Send reset link</strong> and the system will show you the one-time link to hand over instead. See DEPLOY.md to set up sending.</div>'}
      <div class="scroll"><table><thead><tr><th>Registered email</th><th>Name</th><th>Username</th><th>Role</th><th>Status</th><th></th></tr></thead><tbody>
        ${users.map(user => `<tr><td><strong>${esc(user.email || '\u2014 not registered')}</strong></td>
          <td>${esc(user.fullName)}</td><td>${esc(user.username)}</td>
          <td>${esc(boot.roles.find(r => r.id === user.role)?.label || user.role)}${user.seesFundBalance ? '<small>Sees petty cash balance</small>' : ''}</td>
          <td>${badge(user.disabled ? 'cancelled' : 'approved', user.disabled ? 'Disabled' : 'Active')}</td>
          <td class="right"><button class="small" data-edit-user="${user.id}">Edit</button>
            <button class="small" data-reset="${user.id}">Send reset link</button>
            <button class="small ${user.disabled ? '' : 'danger'}" data-access="${user.id}" data-disabled="${user.disabled}">${user.disabled ? 'Enable' : 'Disable'}</button></td></tr>`).join('')}
      </tbody></table></div></section>`;

  host.querySelector('#new-category').addEventListener('click', () => categoryDialog());
  host.querySelectorAll('[data-category]').forEach(button => button.addEventListener('click', () => categoryDialog(categories.find(c => c.id === button.dataset.category))));
  host.querySelector('#new-user').addEventListener('click', () => userDialog());
  host.querySelector('#save-config').addEventListener('click', async () => {
    const value = id => host.querySelector(`#${id}`).value.trim();
    try {
      await api('/config', {
        companyName: value('companyName'), currencySymbol: value('currencySymbol'),
        paymentNumberFormat: value('paymentNumberFormat'), pettyCashNumberFormat: value('pettyCashNumberFormat'),
        replenishmentNumberFormat: value('replenishmentNumberFormat'),
        payableNumberFormat: value('payableNumberFormat'),
        dueSoonDays: Number(value('dueSoonDays')),
        finalApprovers: value('finalApprovers').split(',').map(name => name.trim()).filter(Boolean),
        defaultFinalApprover: value('defaultFinalApprover'),
        accountTypes: value('accountTypes').split(',').map(name => name.trim()).filter(Boolean),
        baseCurrency: value('baseCurrency'),
      });
      toast('Configuration saved.');
      await refresh();
    } catch (error) { fail(error); }
  });
  host.querySelectorAll('[data-reset]').forEach(button => button.addEventListener('click', async () => {
    try {
      const result = await api(`/users/${button.dataset.reset}/send-reset`, {});
      if (result.sent) { toast(result.message); return; }
      // Nothing was sent, so the administrator is shown the link rather than misled.
      openDialog('Reset link', `<div class="notice">${esc(result.message)}</div>
        <div class="field full"><span>One-time link</span><input id="reset-link" value="${esc(result.link)}" readonly></div>`,
      '<button id="copy">Copy link</button><button class="primary" id="done">Done</button>');
      dialog.querySelector('#done').addEventListener('click', closeDialog);
      dialog.querySelector('#copy').addEventListener('click', async () => {
        const field = dialog.querySelector('#reset-link');
        field.select();
        try { await navigator.clipboard.writeText(field.value); toast('Link copied.'); } catch { toast('Select the link and copy it.', true); }
      });
    } catch (error) { fail(error); }
  }));
  host.querySelectorAll('[data-edit-user]').forEach(button => button.addEventListener('click', () => userDialog(users.find(u => u.id === button.dataset.editUser))));
  host.querySelectorAll('[data-access]').forEach(button => button.addEventListener('click', async () => {
    try { await api(`/users/${button.dataset.access}/access`, { disabled: button.dataset.disabled !== 'true' }); renderSettings(host); } catch (error) { fail(error); }
  }));
}

function categoryDialog(category = null) {
  openDialog(category ? 'Edit accounting category' : 'Add accounting category', `<div class="form-grid">
      <label class="field">Code<input id="code" value="${esc(category?.code || '')}"></label>
      <label class="field">Category name<input id="name" value="${esc(category?.name || '')}"></label>
      <label class="field full"><span><input type="checkbox" id="active"${category?.active !== false ? ' checked' : ''}> Active</span>
        <small>Deactivating keeps the category on existing records but removes it from new expense lines.</small></label>
    </div>`, '<button id="cancel">Cancel</button><button class="primary" id="save">Save category</button>');
  dialog.querySelector('#cancel').addEventListener('click', closeDialog);
  dialog.querySelector('#save').addEventListener('click', async () => {
    const body = { code: dialog.querySelector('#code').value.trim(), name: dialog.querySelector('#name').value.trim(), active: dialog.querySelector('#active').checked };
    try {
      await api(category ? `/categories/${category.id}` : '/categories', body);
      closeDialog(); toast('Accounting category saved.');
      await refresh();
      renderSettings(document.querySelector('#content'));
    } catch (error) { fail(error); }
  });
}

function userDialog(user = null) {
  openDialog(user ? `Edit ${user.username}` : 'Register an account', `
    <div class="notice">Registering an address is what grants access: nobody can sign up on their own, and an unregistered address matches no account.</div>
    <div class="form-grid">
      <label class="field full">Registered email<input id="email" type="email" autocomplete="off" value="${esc(user?.email || '')}">
        <small>Used to sign in and to receive password reset links.</small></label>
      <label class="field">Full name<input id="fullName" autocomplete="off" value="${esc(user?.fullName || '')}"><small>Printed on the request as Maker or Releaser.</small></label>
      <label class="field">Role<select id="role">${boot.roles.map(role => `<option value="${role.id}"${role.id === user?.role ? ' selected' : ''}>${esc(role.label)}</option>`).join('')}</select></label>
      <label class="field">Username<input id="username" autocomplete="off" value="${esc(user?.username || '')}"><small>A short name they may sign in with instead of the email. Renaming is safe: nothing is filed under it.</small></label>
      <label class="field full check"><input type="checkbox" id="seesFundBalance"${user?.seesFundBalance ? ' checked' : ''}> Can see the petty cash balance
        <small>For requesters: shows the current balance of the petty cash fund only, not its ledger. Releasers, Administrators and Viewers always see it.</small></label>
      ${user ? '' : '<label class="field">First password<input type="password" id="password" autocomplete="new-password"><small>At least 12 characters. They can change it, or use a reset link.</small></label>'}
    </div>`, `<button id="cancel">Cancel</button><button class="primary" id="save">${user ? 'Save account' : 'Register account'}</button>`, { required: ['password'] });
  dialog.querySelector('#cancel').addEventListener('click', closeDialog);
  dialog.querySelector('#save').addEventListener('click', async () => {
    const value = id => dialog.querySelector(`#${id}`)?.value.trim() || '';
    try {
      const seesFundBalance = dialog.querySelector('#seesFundBalance').checked;
      if (user) await api(`/users/${user.id}`, { username: value('username'), fullName: value('fullName'), email: value('email'), role: value('role'), seesFundBalance });
      else {
        await api('/users', {
          username: value('username'), fullName: value('fullName'), email: value('email'),
          role: value('role'), password: dialog.querySelector('#password').value, seesFundBalance,
        });
      }
      closeDialog(); toast(user ? 'Account updated.' : 'Account registered.');
      renderSettings(document.querySelector('#content'));
    } catch (error) { fail(error); }
  });
}

// ---------------------------------------------------------------- sign in
function renderLogin(setup = false, message = '') {
  root.innerHTML = `<div class="login">
    <div class="login-story">
      <div><img class="login-logo" data-logo src="/brand/logo.png" alt=""><h1>Financial Monitoring</h1>
        <p>Every request, approval, disbursement and replenishment is recorded, numbered and permanently traceable.</p></div>
      <div class="login-card"><span>Petty cash ledger</span><strong>Traceable to the centavo</strong>
        <div class="bars"><i></i><i></i><i></i><i></i><i></i></div></div>
      <p class="fine-print">Authorized users only. All actions are logged.</p>
    </div>
    <div class="login-form"><form id="form">
      <h2>${setup ? 'First-time setup' : 'Sign in'}</h2>
      <p class="muted lede">${setup ? 'Create the first administrator account using the setup code printed in the server console.' : 'Use the account issued to you by your administrator.'}</p>
      ${message ? `<div class="notice stop">${esc(message)}</div>` : ''}
      ${setup ? '<label>Setup code<input id="token" autocomplete="off"></label><label>Full name<input id="fullName" autocomplete="name"></label>' : ''}
      <label>${setup ? 'Username' : 'Email or username'}<input id="username" autocomplete="username"></label>
      ${setup ? '<label>Registered email<input id="email" type="email" autocomplete="email"></label>' : ''}
      <label>Password<input type="password" id="password" autocomplete="current-password"></label>
      <button class="primary" type="submit">${setup ? 'Create administrator' : 'Sign in'}</button>
      ${setup ? '' : '<p class="footnote"><button type="button" class="ghost small" id="forgot">Forgotten your password?</button><br>A reset link is emailed to your registered address. Nobody, including your administrator, can read your existing password.</p>'}
    </form></div></div>`;
  hideMissingLogos(root);
  root.querySelector('#forgot')?.addEventListener('click', forgotPassword);
  const form = root.querySelector('#form');
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const username = root.querySelector('#username').value.trim(), password = root.querySelector('#password').value;
    try {
      if (setup) {
        await api('/setup', { token: root.querySelector('#token').value.trim(), username, fullName: root.querySelector('#fullName').value.trim(), email: root.querySelector('#email').value.trim(), password });
      }
      auth = await api('/login', { username, password });
      boot = null; page = 'overview';
      render();
    } catch (error) { renderLogin(setup, error.message); }
  });
}

function forgotPassword() {
  openDialog('Forgotten password', `<div class="notice">Enter your registered email address. If it is registered, a one-time reset link is sent to it. The reply is the same either way, so nobody can use this to discover which addresses exist.</div>
    <div class="form-grid"><label class="field full">Registered email<input id="identifier" type="email" autocomplete="email"></label></div>`,
  '<button id="cancel">Cancel</button><button class="primary" id="send">Send reset link</button>');
  dialog.querySelector('#cancel').addEventListener('click', closeDialog);
  dialog.querySelector('#send').addEventListener('click', async () => {
    try {
      const result = await api('/password-reset/request', { identifier: dialog.querySelector('#identifier').value.trim() });
      closeDialog(); toast(result.message);
    } catch (error) { fail(error); }
  });
}

// Opened from the emailed link: /?reset=<token>
function renderReset(token) {
  root.innerHTML = `<div class="login">
    <div class="login-story">
      <div><img class="login-logo" data-logo src="/brand/logo.png" alt=""><h1>Choose a new password</h1>
        <p>The link works once. Setting a new password ends every other session on your account.</p></div>
      <p class="fine-print">Authorized users only. All actions are logged.</p>
    </div>
    <div class="login-form"><form id="reset-form">
      <h2>New password</h2>
      <p class="muted lede">At least 12 characters. Choose something you do not use anywhere else.</p>
      <div id="reset-error"></div>
      <label>New password<input type="password" id="new-password" autocomplete="new-password"></label>
      <label>Repeat it<input type="password" id="again" autocomplete="new-password"></label>
      <button class="primary" type="submit">Set password and sign in</button>
    </form></div></div>`;
  hideMissingLogos(root);
  root.querySelector('#reset-form').addEventListener('submit', async event => {
    event.preventDefault();
    const password = root.querySelector('#new-password').value, again = root.querySelector('#again').value;
    const problem = root.querySelector('#reset-error');
    if (password !== again) { problem.innerHTML = '<div class="notice stop">Those two passwords are different.</div>'; return; }
    try {
      await api('/password-reset/redeem', { token, password });
      history.replaceState(null, '', '/');
      renderLogin(false, '');
      toast('Password set. Sign in with your new password.');
    } catch (error) { problem.innerHTML = `<div class="notice stop">${esc(error.message)}</div>`; }
  });
}

// ---------------------------------------------------------------- sortable tables
// Any record table (not a form's line table) sorts by a column when its header is selected:
// amounts as numbers, everything else as text. Sorting moves the existing rows, so their
// click handlers come with them; it changes only the order on screen, never the records.
const sortValue = cell => {
  const text = cell.textContent.trim();
  // Any leading currency symbol or code is dropped, so ₱, $ and "USD 1,200.00" all sort as numbers.
  const amount = text.replace(/^[^\d(-]+/, '').replace(/[,\s]/g, '').replace(/^\((.*)\)$/, '-$1');
  return /^-?\d+(\.\d+)?$/.test(amount) ? Number(amount) : text.toLowerCase();
};
function sortable(scope) {
  scope.querySelectorAll('table:not(.line-table):not([data-sortable]):not([data-nosort])').forEach(table => {
    const body = table.tBodies[0];
    if (!body || body.rows.length < 2 || body.querySelector('input, select, textarea, [colspan]') || table.tHead?.querySelector('[colspan]')) return;
    table.dataset.sortable = '1';
    [...(table.tHead?.rows[0]?.cells || [])].forEach((th, column) => {
      if (!th.textContent.trim()) return;
      th.classList.add('sortable');
      th.tabIndex = 0;
      const sort = () => {
        const ascending = !th.classList.contains('sorted-asc');
        table.tHead.querySelectorAll('th').forEach(other => other.classList.remove('sorted-asc', 'sorted-desc'));
        th.classList.add(ascending ? 'sorted-asc' : 'sorted-desc');
        const rows = [...body.rows].sort((a, b) => {
          const x = sortValue(a.cells[column] || a), y = sortValue(b.cells[column] || b);
          const order = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), 'en', { numeric: true });
          return ascending ? order : -order;
        });
        body.append(...rows);
        table.repage?.(0);
      };
      th.addEventListener('click', sort);
      th.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); sort(); } });
    });
  });
}
// Long record lists show 25 rows at a time, with page controls under the table. Sorting
// returns to the first page; printing shows every row.
const PAGE_SIZE = 25;
function paginate(scope) {
  scope.querySelectorAll('table:not(.line-table):not([data-paged])').forEach(table => {
    const body = table.tBodies[0];
    // A row spanning columns (a total or a note) belongs on every page, so such tables are left whole.
    if (!body || body.rows.length <= PAGE_SIZE || body.querySelector('input, select, textarea, [colspan]')) return;
    table.dataset.paged = '1';
    const holder = table.closest('.scroll') || table;
    // The controls are built once and updated in place, so the button the user pressed keeps focus.
    const pager = document.createElement('div');
    pager.className = 'pager';
    pager.setAttribute('role', 'group');
    pager.setAttribute('aria-label', 'Table pages');
    pager.innerHTML = `<span data-range></span><span>
      <button type="button" class="small" data-step="-1">Previous</button>
      <span data-pages></span>
      <button type="button" class="small" data-step="1">Next</button></span>`;
    holder.after(pager);
    const [previous, next] = pager.querySelectorAll('[data-step]');
    let current = 0;
    table.repage = (to = current) => {
      const rows = [...body.rows];
      const pages = Math.ceil(rows.length / PAGE_SIZE);
      current = Math.min(Math.max(to, 0), pages - 1);
      rows.forEach((row, index) => row.classList.toggle('paged-out', Math.floor(index / PAGE_SIZE) !== current));
      const first = current * PAGE_SIZE + 1, last = Math.min(rows.length, first + PAGE_SIZE - 1);
      pager.querySelector('[data-range]').textContent = `Rows ${first}–${last} of ${rows.length}`;
      pager.querySelector('[data-pages]').textContent = `Page ${current + 1} of ${pages}`;
      // At either end the focus moves to the other button rather than being lost with a disabled one.
      const leaving = document.activeElement;
      previous.disabled = current === 0;
      next.disabled = current === pages - 1;
      if (leaving === previous && previous.disabled) next.focus();
      if (leaving === next && next.disabled) previous.focus();
    };
    [previous, next].forEach(button => button.addEventListener('click', () => {
      table.repage(current + Number(button.dataset.step));
      // Back to the top of the list: inside its scroll box, and on the page if the head is out of view.
      if (holder !== table) holder.scrollTop = 0;
      if (table.getBoundingClientRect().top < 0) table.scrollIntoView({ block: 'start' });
    }));
    table.repage(0);
    // Announced only after the first fill, so loading a page does not read the range aloud.
    pager.querySelector('[data-range]').setAttribute('aria-live', 'polite');
  });
}
// Every password box gets an eye button that shows what was typed, so a long first password
// can be checked before it is saved. It goes back to hidden on the next click.
const EYE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';
const EYE_OFF = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 3l18 18"/><path d="M10.6 5.1A10.4 10.4 0 0 1 12 5c6.4 0 10 7 10 7a17.6 17.6 0 0 1-3.2 4.1M6.6 6.6C3.8 8.4 2 12 2 12s3.6 7 10 7a9.7 9.7 0 0 0 5.4-1.6"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>';
function passwordToggles(scope) {
  scope.querySelectorAll('input[type="password"]:not([data-eye])').forEach(input => {
    input.dataset.eye = '1';
    const wrap = document.createElement('span');
    wrap.className = 'pw-wrap';
    input.before(wrap);
    wrap.append(input);
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'pw-eye';
    toggle.setAttribute('aria-label', 'Show password');
    toggle.setAttribute('aria-pressed', 'false');
    toggle.innerHTML = EYE;
    toggle.addEventListener('click', () => {
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      toggle.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
      toggle.setAttribute('aria-pressed', String(show));
      toggle.innerHTML = show ? EYE_OFF : EYE;
      input.focus();
    });
    wrap.append(toggle);
  });
}
new MutationObserver(() => {
  sortable(root); sortable(dialog); paginate(root); paginate(dialog);
  passwordToggles(root); passwordToggles(dialog);
}).observe(document.body, { childList: true, subtree: true });

(async function start() {
  const token = new URLSearchParams(location.search).get('reset');
  if (token) { renderReset(token); return; }
  try {
    const current = await api('/session');
    if (current.user) { auth = current; render(); } else renderLogin(current.setup);
  } catch (error) { renderLogin(false, error.message); }
}());
