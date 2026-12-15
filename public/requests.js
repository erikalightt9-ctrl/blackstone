import { createLiquidation } from './liquidation.js';

// Payment Requests and Petty Cash Requests share this screen: the same list, the same
// form and the same detail view, differing only in the actions the workflow allows.
export function createRequestsView(ctx) {
  const { api, esc, money, amountField, readAmount, today, stamp, badge, toast, fail, openDialog, closeDialog, refresh, categoriesFor } = ctx;
  const KIND = { payment: { title: 'Payment Requests', eyebrow: 'Disbursement by check or transfer' }, petty_cash: { title: 'Petty Cash Requests', eyebrow: 'Cash released from the petty cash fund' } };
  const ACTION_LABELS = { submit: 'Submit for approval', approve: 'Record approval', reject: 'Reject', cancel: 'Cancel request', release: 'Add check / payment', refund: 'Record refund', disburse: 'Disburse cash', return: 'Record return to fund', 'verify-bank': 'Verify bank details' };
  const PRIMARY = new Set(['submit', 'approve', 'release', 'disburse', 'verify-bank']);
  // Methods that send money to a bank account: the account is named and then verified.
  const TRANSFER_METHODS = ['Bank Transfer', 'Online Payment'];
  // Pesos keep the peso sign; any other currency is shown with its code, so a dollar amount is
  // never mistaken for pesos.
  const amount = (value, currency = 'PHP') => (currency === 'PHP' ? money(value)
    : `${currency} ${new Intl.NumberFormat('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Number(value) || 0)}`);
  const otherCurrencies = foreign => (foreign?.length ? ` + ${foreign.map(item => amount(item.amount, item.currency)).join(' + ')}` : '');
  // Releasing money is the step that cannot be taken back, so it carries the scarlet accent.
  const MONEY_OUT = new Set(['release', 'disburse']);
  // How far along a check is when it is recorded. A check is normally written first and
  // signed by an authorized signatory before it is handed over.
  const STAGES = [
    { id: 'prepared', label: 'Prepared only (awaiting signature)' },
    { id: 'signed', label: 'Signed, not yet released' },
    { id: 'released', label: 'Released now (signed and handed over)' },
  ];

  const liquidation = createLiquidation(ctx, { reopen: id => detail(id), afterChange: async () => { await refresh({ silent: true }); await render(host, kind); } });
  let kind = 'payment', filters = { text: '', status: '', from: '', to: '', categoryId: '' }, host = null, lines = [];

  const auth = () => ctx.auth;
  const boot = () => ctx.boot;
  const canCreate = () => ['admin', 'maker', 'requester'].includes(auth().user.role);

  async function load() {
    const params = new URLSearchParams({ kind, limit: '200' });
    for (const [key, value] of Object.entries(filters)) if (value) params.set(key, value);
    return api(`/requests?${params}`);
  }

  // A preset (from a dashboard figure) replaces the filters, so the list opens on exactly the
  // records that figure counted.
  async function render(target, nextKind, preset = null) {
    host = target; kind = nextKind;
    if (preset) filters = { text: '', status: '', from: '', to: '', categoryId: '', ...preset };
    host.innerHTML = '<div class="loading">Loading requests&hellip;</div>';
    let data;
    try { data = await load(); } catch (error) { fail(error); host.innerHTML = '<div class="empty">Could not load requests.</div>'; return; }
    const card = boot().dashboard[kind === 'payment' ? 'payment' : 'pettyCash'];
    host.innerHTML = `<div class="page-head"><div><div class="eyebrow">${esc(KIND[kind].eyebrow)}</div><h1>${esc(KIND[kind].title)}</h1>
        <p class="muted">${data.total} shown &middot; ${money(data.amount)}${otherCurrencies(data.foreign)} total</p></div>
      <div class="actions">${kind === 'petty_cash' && canReplenish() ? '<button id="add-replenishment">+ Add replenishment</button>' : ''}${canCreate() ? `<button class="primary" id="new">New ${kind === 'payment' ? 'payment request' : 'petty cash request'}</button>` : ''}</div></div>
      ${statusTiles(card)}
      <section class="panel">
        <div class="toolbar">
          <label class="grow">Search<input id="f-text" value="${esc(filters.text)}" placeholder="Reference, requester, payee or particulars"></label>
          <label>Status<select id="f-status"><option value="">All statuses</option>
            ${boot().statuses.map(status => `<option value="${status.id}"${filters.status === status.id ? ' selected' : ''}>${esc(status.label)}</option>`).join('')}</select></label>
          <label>Category<select id="f-categoryId"><option value="">All categories</option>${categoriesFor(filters.categoryId)}</select></label>
          <label>From<input type="date" id="f-from" value="${esc(filters.from)}"></label>
          <label>To<input type="date" id="f-to" value="${esc(filters.to)}"></label>
          <button id="apply">Apply</button><button id="clear" class="ghost">Clear</button>
        </div>
        <div class="scroll">${data.rows.length ? table(data.rows) : `<div class="empty"><strong>No requests yet</strong>${canCreate() ? 'Use the New request button to prepare the first one.' : 'Requests prepared by makers will appear here.'}</div>`}</div>
        <div class="module-foot"><span>${esc(card.total)} on file in this module</span><span>Approved figures are permanently locked.</span></div>
      </section>`;
    host.querySelector('#new')?.addEventListener('click', () => form(null));
    host.querySelector('#add-replenishment')?.addEventListener('click', () => addReplenishmentDialog(() => render(host, kind)));
    host.querySelectorAll('[data-filter]').forEach(button => button.addEventListener('click', () => {
      filters = { text: '', status: button.dataset.filter, from: '', to: '', categoryId: '' };
      render(host, kind);
    }));
    host.querySelector('[data-go-fund]')?.addEventListener('click', () => ctx.setPage('fund'));
    host.querySelector('#apply').addEventListener('click', apply);
    host.querySelector('#clear').addEventListener('click', () => { filters = { text: '', status: '', from: '', to: '', categoryId: '' }; render(host, kind); });
    host.querySelectorAll('button[data-id]').forEach(button => button.addEventListener('click', () => detail(button.dataset.id)));
    host.querySelectorAll('[data-quick]').forEach(button => button.addEventListener('click', () => quickMenu(button)));
    host.querySelector('#f-text').addEventListener('keydown', event => { if (event.key === 'Enter') apply(); });
  }
  // The module's figures at a glance, one card per stage; a card filters the list to it.
  // The selected stage is marked so the cards double as a status filter.
  function statusTiles(card) {
    const paid = kind === 'payment' ? 'paid' : 'disbursed';
    const fund = boot().dashboard.pettyCash;
    const balanceFirst = kind === 'petty_cash' && fund.seesBalance;
    const stages = [
      ...(balanceFirst ? [] : [['draft', 'Drafts', card.count.draft, card.amount.draft]]),
      ['submitted', 'Pending approval', card.forApproval, card.forApprovalAmount],
      ['approved', kind === 'payment' ? 'Approved, for release' : 'Approved, for disbursement', card.count.approved, card.amount.approved],
      ...(kind === 'payment' ? [['partial', 'Partially disbursed', card.count.partial, card.amount.partial]] : []),
      [paid, kind === 'payment' ? 'Fully disbursed' : 'Disbursed', card.count[paid], card.amount[paid]],
      ...(kind === 'payment' ? [] : [['cancelled', 'Cancelled', card.count.cancelled, card.amount.cancelled]]),
    ];
    // A second row, under the stages: where the checks stand, and what was cancelled.
    const more = kind === 'payment' ? [
      ...([['check-issued', 'Check issued', card.checkIssued?.count ?? 0, card.checkIssued?.amount ?? 0],
        ['check-released', 'Released', card.checkReleased?.count ?? 0, card.checkReleased?.amount ?? 0]]),
      ['cancelled', 'Cancelled', card.count.cancelled, card.amount.cancelled],
    ] : [];
    const tile = ([status, label, count, amount]) => `<button class="tile${filters.status === status ? ' selected' : ''}" data-filter="${status}" aria-pressed="${filters.status === status}">
        <strong>${esc(count)}</strong><span>${esc(label)}</span><em>${money(amount)}</em></button>`;
    // The petty cash balance: cash on hand less approved requests not yet disbursed.
    const balanceTile = balanceFirst ? `<button class="tile balance-tile"${fund.seesFund ? ' data-go-fund' : ' disabled'} title="Cash on hand ${money(fund.onHand)}${fund.committed ? `, less ${money(fund.committed)} approved and not yet disbursed` : ''}">
        <strong>${money(fund.balance)}</strong><span>Petty cash balance</span><em>${fund.committed ? `${money(fund.onHand)} on hand, less ${money(fund.committed)} approved` : 'Cash on hand'}</em></button>` : '';
    return `<section class="module"><div class="tiles">${balanceTile}${stages.map(tile).join('')}</div></section>
      ${more.length ? `<section class="module check-tiles"><div class="tiles">${more.map(tile).join('')}</div></section>` : ''}`;
  }
  function apply() {
    for (const key of Object.keys(filters)) filters[key] = host.querySelector(`#f-${key}`)?.value || '';
    render(host, kind);
  }

  // A status badge in the list opens a menu of what may be done with that transaction now,
  // the same choices as the buttons in its window, plus opening the window itself. An
  // approved payment's release is offered as Fully released or Partially released.
  // A Releaser hands over checks while the request is approved or released: the Approver's
  // "Signed" makes it Fully Released before the check reaches the payee.
  const mayHandOver = request => (request.actions || []).includes('release')
    || (['admin', 'approver'].includes(auth().user.role) && ['approved', 'partial', 'paid'].includes(request.status));

  // A payment's status menu is always these four choices, the current one ticked. What each
  // one does depends on the checks already on file (see payChoice).
  const PAY_CHOICES = [['pay:issued', 'Check issued'], ['pay:partial', 'Partially disbursed'], ['pay:full', 'Fully disbursed'], ['pay:cancel', 'Cancelled']];
  const pendingChecks = request => (request.checks || []).filter(c => c.status === 'prepared' || c.status === 'signed');
  function currentChoice(request) {
    if (request.status === 'cancelled') return 'pay:cancel';
    if (pendingChecks(request).length) return 'pay:issued';
    if (request.status === 'paid') return 'pay:full';
    if (request.status === 'partial') return 'pay:partial';
    return '';
  }
  async function quickMenu(button) {
    document.querySelector('.quick-menu')?.remove();
    const id = button.dataset.quick;
    let request;
    try { request = await api(`/requests/${id}`); } catch (error) { fail(error); return; }
    let choices;
    if (kind === 'payment') {
      const current = currentChoice(request);
      choices = PAY_CHOICES.map(([choice, label]) => [choice, label, choice === current ? 'Current status' : '']);
      // The Approver records the signature from here too.
      if (request.canSignChecks) choices.unshift(...pendingChecks(request).filter(c => c.status === 'prepared' && c.method === 'Check')
        .map(c => [`sign:${c.id}`, `Signed - check ${c.checkNumber || c.number}`, 'Sir VCC or Sir Demry has signed it']));
    } else {
      choices = (request.actions || []).map(action => [action, action === 'approve' && isApprover() ? 'Approve' : action === 'disburse' ? 'Disbursed' : action === 'cancel' ? 'Cancelled' : ACTION_LABELS[action] || action, '']);
      const last = c => ['cancel', 'reject'].includes(c[0]);
      choices.sort((x, y) => last(x) - last(y));
    }
    choices.push(['open', 'Open details', '']);
    const menu = document.createElement('div');
    menu.className = 'quick-menu';
    menu.setAttribute('role', 'menu');
    menu.innerHTML = `<div class="quick-menu-head">${esc(request.number)} &middot; ${esc(request.statusLabel)}</div>`
      + choices.map(([choice, label, note]) => `<button type="button" role="menuitem" data-choice="${choice}"${note === 'Current status' ? ' class="current"' : choice === 'cancel' || choice === 'reject' || choice === 'pay:cancel' ? ' class="danger"' : ''}><strong>${note === 'Current status' ? '&#10003; ' : ''}${esc(label)}</strong>${note ? `<small>${esc(note)}</small>` : ''}</button>`).join('');
    document.body.append(menu);
    const box = button.getBoundingClientRect();
    menu.style.top = `${window.scrollY + box.bottom + 6}px`;
    menu.style.left = `${Math.max(8, Math.min(window.scrollX + box.left, window.scrollX + document.documentElement.clientWidth - menu.offsetWidth - 8))}px`;
    const close = event => { if (!menu.contains(event.target)) { menu.remove(); document.removeEventListener('click', close, true); } };
    setTimeout(() => document.addEventListener('click', close, true));
    menu.querySelectorAll('[data-choice]').forEach(item => item.addEventListener('click', () => {
      menu.remove();
      document.removeEventListener('click', close, true);
      const [action, mode = ''] = item.dataset.choice.split(':');
      if (action === 'open') detail(id);
      else if (action === 'sign') signLater(request, mode);
      else if (action === 'pay') payChoice(request, mode);
      else act(request, action, '', { mode });
    }));
  }

  function payChoice(request, which) {
    const actions = request.actions || [];
    const remaining = request.paymentSummary?.available ?? request.total;
    const pending = pendingChecks(request);
    const name = check => check.method === 'Check' && check.checkNumber ? `Check ${check.checkNumber}` : `Payment ${check.number}`;
    if (which === 'cancel') {
      if (request.status === 'cancelled') { toast(`${request.number} is already cancelled.`); return; }
      if (!actions.includes('cancel')) { toast('Once money has been released, only the Administrator can cancel the request.', true); return; }
      act(request, 'cancel');
      return;
    }
    if (!mayHandOver(request)) { toast('Only a Releaser records checks and disbursements.', true); return; }
    if (which === 'issued') {
      if (remaining > 0 && actions.includes('release')) { act(request, 'release', '', { mode: 'issued' }); return; }
      toast(pending.length ? `${pending.map(name).join(', ')} is already issued for ${request.number}.` : `${request.number} has no amount left to pay.`);
      return;
    }
    // Partially or fully disbursed: hand over a check already issued, or record a new payment.
    const ready = pending.find(c => c.status === 'signed') || pending[0];
    if (ready) { releaseLater(request, ready.id, `${which === 'partial' ? 'Partially' : 'Fully'} disbursed - ${name(ready)}`); return; }
    if (remaining > 0 && actions.includes('release')) { act(request, 'release', '', { mode: which }); return; }
    toast(`${request.number} is already fully disbursed.`);
  }

  const table = rows => `<table><thead><tr><th>Reference</th><th>Date</th><th>Requested by</th><th>Payee</th><th>Purpose</th>
      ${kind === 'payment' ? '<th>Check</th>' : ''}<th class="right">Amount</th><th>Status</th></tr></thead><tbody>
    ${rows.map(row => `<tr>
      <td><button type="button" class="ref ref-link" data-id="${row.id}" title="Open ${esc(row.number)}">${esc(row.number)}</button></td>
      <td>${esc(row.dateRequested)}</td>
      <td>${esc(row.requestedBy)}</td>
      <td>${esc(row.payee || row.requestedBy)}</td>
      <td>${esc((row.purpose || '').slice(0, 70))}${row.cancelled ? `<small>Cancelled: ${esc(row.cancelReason)}</small>` : ''}</td>
      ${kind === 'payment' ? `<td>${esc(row.checkNumber || '')}${row.dateReleased ? `<small>Released ${esc(row.dateReleased)}</small>` : ''}
        ${(row.pendingChecks || []).map(check => `<div>${esc(check.checkNumber || check.method)}</div>`).join('')}</td>` : ''}
      <td class="right">${amount(row.total, row.currency)}</td>
      <td><button type="button" class="badge-button" data-quick="${row.id}" title="Change the status of ${esc(row.number)}">${row.status === 'approved' && (row.pendingChecks || []).length ? badge('issued', 'Check Issued') : badge(row.status, row.statusLabel)}<span class="caret" aria-hidden="true">&#9662;</span></button>${row.liquidation ? `<small>${esc(row.liquidation)}</small>` : ''}
        </td></tr>`).join('')}
  </tbody></table>`;

  // ------------------------------------------------------------- create / edit
  const lineAmount = line => amount((Number(line.quantity) || 0) * (Number(line.unitAmount) || 0), formCurrency());
  // Digits and one decimal point; a pasted "1,250.00" loses its comma.
  const decimalText = value => value.replace(/[^\d.]/g, '').replace(/^(\d*\.)(.*)$/, (_, whole, rest) => whole + rest.replace(/\./g, ''));
  function lineRows() {
    return lines.map((line, index) => `<tr>
      <td><input data-line="${index}" data-field="particulars" value="${esc(line.particulars)}" placeholder="Describe the expense"></td>
      <td><select data-line="${index}" data-field="categoryId">${categoriesFor(line.categoryId)}</select></td>
      <td class="col-qty"><input data-line="${index}" data-field="quantity" type="number" step="0.001" min="0" value="${esc(line.quantity)}"></td>
      <td class="col-unit"><input data-line="${index}" data-field="unitAmount" type="text" inputmode="decimal" autocomplete="off" placeholder="0.00" value="${esc(line.unitAmount || '')}"></td>
      <td class="amount right">${lineAmount(line)}</td>
      <td><button class="small ghost danger" data-remove="${index}" title="Remove line">&#10005;</button></td></tr>`).join('');
  }
  function paintLines() {
    const body = document.querySelector('#lines');
    if (!body) return;
    body.innerHTML = lineRows();
    paintTotal();
    body.querySelectorAll('[data-line]').forEach(input => {
      input.addEventListener('input', () => {
        const { field } = input.dataset;
        const index = Number(input.dataset.line);
        if (field === 'unitAmount') {
          const clean = decimalText(input.value);
          if (clean !== input.value) input.value = clean;
        }
        const value = field === 'particulars' || field === 'categoryId' ? input.value : Number(input.value);
        lines = lines.map((line, i) => i === index ? { ...line, [field]: value } : line);
        // Only the figures are refreshed: redrawing the row would take the cursor out of the box being typed in.
        input.closest('tr').querySelector('.amount').textContent = lineAmount(lines[index]);
        paintTotal();
      });
    });
    body.querySelectorAll('[data-remove]').forEach(button => button.addEventListener('click', () => { lines.splice(Number(button.dataset.remove), 1); paintLines(); }));
  }
  function paintTotal() {
    const total = lines.reduce((sum, line) => sum + Math.round((Number(line.quantity) || 0) * (Number(line.unitAmount) || 0) * 100) / 100, 0);
    document.querySelector('#total').textContent = amount(total, formCurrency());
  }

  const formCurrency = () => document.querySelector('#currency')?.value || 'PHP';
  const PAYMENT_REQUIRED = ['payee', 'purpose', 'paymentMethod', 'dueDate', 'paymentDate', 'payeeBank', 'payeeAccountName', 'payeeAccountNumber'];

  // A Payment Request's own details: currency, dates, how it is paid and to which account.
  // Petty cash is paid in pesos from the fund and has none of these.
  function paymentFields(request) {
    const currencies = boot().requestCurrencies || [{ code: 'PHP', name: 'Philippine Peso' }];
    const chosen = request?.currency || 'PHP';
    const method = request?.paymentMethod || '';
    const hidden = TRANSFER_METHODS.includes(method) ? '' : ' hidden';
    return `<h3 class="gap-lg">Payment details</h3>
      <div class="form-grid">
        <label class="field">Currency<select id="currency">${currencies.map(c => `<option value="${esc(c.code)}"${c.code === chosen ? ' selected' : ''}>${esc(c.code)} &middot; ${esc(c.name)}</option>`).join('')}</select></label>
        <label class="field">Payment method<select id="paymentMethod"><option value="">Choose a method</option>
          ${boot().paymentMethods.map(m => `<option${m === method ? ' selected' : ''}>${esc(m)}</option>`).join('')}</select></label>
        <label class="field">Due date<input type="date" id="dueDate" value="${esc(request?.dueDate || '')}"></label>
        <label class="field">Requested payment date<input type="date" id="paymentDate" value="${esc(request?.paymentDate || '')}"></label>
        <label class="field bank-field${hidden}">Payee's bank<input id="payeeBank" value="${esc(request?.payeeBank || '')}" placeholder="e.g. BDO Unibank"></label>
        <label class="field bank-field${hidden}">Account name<input id="payeeAccountName" value="${esc(request?.payeeAccountName || '')}"></label>
        <label class="field bank-field${hidden}">Account number<input id="payeeAccountNumber" value="${esc(request?.payeeAccountNumber || '')}"></label>
        <p class="field full muted small-text bank-field${hidden}">The releaser checks these bank details and marks them verified before the money is sent.</p>
      </div>`;
  }

  function form(request) {
    const config = boot().config;
    const payment = kind === 'payment';
    lines = request ? request.lines.map(line => ({ particulars: line.particulars, categoryId: line.categoryId, quantity: line.quantity, unitAmount: line.unitAmount }))
      : [{ particulars: '', categoryId: boot().categories.find(c => c.active)?.id || '', quantity: 1, unitAmount: 0 }];
    openDialog(request ? `Edit draft ${request.number}` : `New ${KIND[kind].title.replace(/s$/, '')}`, `
      ${payment ? `<p class="muted small-text">The reference number is given automatically, in sequence, when the draft is saved${request ? `: <span class="ref">${esc(request.number)}</span>` : ''}. A draft may be saved incomplete; every field marked <span class="req">*</span> and at least one supporting document are needed to submit it.</p>` : ''}
      <div class="form-grid">
        <label class="field">Date requested<input type="date" id="dateRequested" value="${esc(request?.dateRequested || today())}"></label>
        <label class="field">Requested by<input id="requestedBy" value="${esc(request?.requestedBy || auth().user.fullName)}"></label>
        <label class="field">${payment ? 'Payee / vendor name' : 'Payee <small>Leave blank if the same as the requester.</small>'}<input id="payee" value="${esc(request?.payee || '')}"></label>
        <label class="field">Approver's name (signs the form)<select id="finalApprover">
          ${config.finalApprovers.map(name => `<option${name === (request?.finalApprover || config.defaultFinalApprover) ? ' selected' : ''}>${esc(name)}</option>`).join('')}</select>
          <small>Signs the Approved By line of the printed form.</small></label>
        <label class="field full">${payment ? 'Payment purpose' : 'Purpose / remarks'}<textarea id="purpose">${esc(request?.purpose || '')}</textarea></label>
        ${request?.payableNumber ? `<p class="field full muted small-text">Pays bill ${esc(request.payableNumber)} on the payables register, in pesos. The total cannot exceed what is left on that bill.</p>` : ''}
      </div>
      ${payment ? paymentFields(request) : ''}
      <h3 class="gap-lg">Expense details</h3>
      <table class="line-table"><thead><tr><th>Particulars</th><th>Accounting category</th><th>Qty.</th><th>Unit amount</th><th class="right">Amount</th><th></th></tr></thead>
        <tbody id="lines"></tbody></table>
      <button class="small" id="add-line" class="gap-sm">Add expense line</button>
      <div class="total-strip"><span>Total amount</span><strong id="total">${money(0)}</strong></div>
      <div class="form-grid gap-lg">
        ${payment ? `<label class="field full">Remarks <small>Optional.</small><textarea id="remarks">${esc(request?.remarks || '')}</textarea></label>` : ''}
        <label class="field full">Supporting documents <small>${payment ? 'At least one is needed to submit. ' : ''}PDF or image, up to 7 MB each.${request?.documents?.length ? ` ${request.documents.length} already attached.` : ''}</small>
          <input type="file" id="form-files" multiple accept=".pdf,image/*"></label>
      </div>`,
    `<button id="cancel">Cancel</button><button class="primary" id="save">${request ? 'Save draft' : 'Create draft'}</button>`,
    { required: payment ? PAYMENT_REQUIRED : [] });
    paintLines();
    document.querySelector('#currency')?.addEventListener('change', paintLines);
    document.querySelector('#paymentMethod')?.addEventListener('change', event => {
      const transfer = TRANSFER_METHODS.includes(event.target.value);
      document.querySelectorAll('.bank-field').forEach(field => field.classList.toggle('hidden', !transfer));
    });
    document.querySelector('#add-line').addEventListener('click', () => { lines.push({ particulars: '', categoryId: boot().categories.find(c => c.active)?.id || '', quantity: 1, unitAmount: 0 }); paintLines(); });
    document.querySelector('#cancel').addEventListener('click', closeDialog);
    document.querySelector('#save').addEventListener('click', async () => {
      const value = id => document.querySelector(`#${id}`)?.value.trim() ?? '';
      const files = [...(document.querySelector('#form-files')?.files || [])];
      const tooBig = files.find(file => file.size > 7_000_000);
      if (tooBig) { toast(`${tooBig.name} is over the 7 MB limit.`, true); return; }
      const body = {
        dateRequested: value('dateRequested'), requestedBy: value('requestedBy'), payee: value('payee'),
        purpose: value('purpose'), finalApprover: value('finalApprover'),
        // Editing a draft keeps the bill it was filed against; the link is made from the bill.
        payableId: request?.payableId || '',
        ...(payment ? {
          currency: value('currency') || 'PHP', paymentMethod: value('paymentMethod'), dueDate: value('dueDate'), paymentDate: value('paymentDate'),
          payeeBank: value('payeeBank'), payeeAccountName: value('payeeAccountName'), payeeAccountNumber: value('payeeAccountNumber'), remarks: value('remarks'),
        } : {}),
        lines: lines.filter(line => line.particulars.trim()).map(line => ({ particulars: line.particulars.trim(), categoryId: line.categoryId, quantity: Number(line.quantity), unitAmount: Number(line.unitAmount) })),
      };
      let saved;
      try {
        saved = request ? await api(`/requests/${request.id}`, body) : await api('/requests', { ...body, kind });
      } catch (error) { fail(error); return; }
      // The draft exists now, so a failed attachment never loses it: it is reported, and the
      // document can be attached again from the request.
      const failed = [];
      for (const file of files) {
        try { await attach(saved.id, file); } catch { failed.push(file.name); }
      }
      closeDialog();
      if (failed.length) toast(`${saved.number} saved, but ${failed.join(', ')} could not be attached. Attach it again from the request.`, true);
      else toast(`${saved.number} saved as a draft${files.length ? ` with ${files.length} document${files.length === 1 ? '' : 's'}` : ''}.`);
      await refresh({ silent: true });
      render(host, kind);
      detail(saved.id);
    });
  }

  // ------------------------------------------------------------- detail
  async function detail(id) {
    let request;
    try { request = await api(`/requests/${id}`); } catch (error) { fail(error); return; }
    const actions = request.actions || [];
    const editable = request.canEdit === true;
    const payment = request.kind === 'payment';
    openDialog(`${request.number} · ${request.kindLabel}`, `
      ${request.cancelled ? `<div class="notice stop"><span class="stamp">CANCELLED</span> &nbsp; ${esc(request.cancelReason)}<br><small>By ${esc(request.cancelledBy)} on ${esc(stamp(request.cancelledAt))} &mdash; previous status: ${esc(request.previousStatus || '')}</small></div>` : ''}
      ${request.status === 'rejected' ? `<div class="notice stop">Rejected by ${esc(request.approver?.name || '')}. ${esc(request.decisionRemarks)}</div>` : ''}
      <dl class="detail-grid">
        <div><dt>Status</dt><dd>${badge(request.status, request.statusLabel)}</dd></div>
        <div><dt>Date requested</dt><dd>${esc(request.dateRequested)}</dd></div>
        <div><dt>Total amount</dt><dd>${amount(request.total, request.currency)}</dd></div>
        <div><dt>Requested by</dt><dd>${esc(request.requestedBy)}</dd></div>
        <div><dt>${payment ? 'Payee / vendor' : 'Payee'}</dt><dd>${esc(request.payee || request.requestedBy)}</dd></div>
        <div><dt>Prepared by (Maker)</dt><dd>${esc(request.maker.name)}</dd></div>
        <div><dt>Approver's name</dt><dd>${esc(request.finalApprover)}</dd></div>
        <div><dt>Approval recorded by</dt><dd>${esc(request.approver?.name || 'Pending')}</dd></div>
        <div><dt>${payment ? 'Payment purpose' : 'Purpose / remarks'}</dt><dd>${esc(request.purpose || '—')}</dd></div>
        ${request.payableNumber ? `<div><dt>Pays bill</dt><dd>${esc(request.payableNumber)}</dd></div>` : ''}
      </dl>
      ${payment ? `<h3 class="section-gap">Payment details</h3><dl class="detail-grid">
        <div><dt>Currency</dt><dd>${esc(request.currency)}</dd></div>
        <div><dt>Payment method</dt><dd>${esc(request.paymentMethod || '—')}</dd></div>
        <div><dt>Due date</dt><dd>${esc(request.dueDate || '—')}</dd></div>
        <div><dt>Requested payment date</dt><dd>${esc(request.paymentDate || '—')}</dd></div>
        ${TRANSFER_METHODS.includes(request.paymentMethod) ? `
        <div><dt>Payee's bank</dt><dd>${esc(request.payeeBank || '—')}</dd></div>
        <div><dt>Account name</dt><dd>${esc(request.payeeAccountName || '—')}</dd></div>
        <div><dt>Account number</dt><dd><span class="ref">${esc(request.payeeAccountNumber || '—')}</span></dd></div>
        <div><dt>Bank details</dt><dd>${request.bankVerified ? `<span class="badge paid">Verified</span><small>${esc(request.bankVerified.by)} &middot; ${esc(stamp(request.bankVerified.at))}</small>`
          : '<span class="badge submitted">Not yet verified</span><small>The releaser verifies them before release.</small>'}</dd></div>` : ''}
        <div><dt>Remarks</dt><dd>${esc(request.remarks || '—')}</dd></div>
      </dl>` : ''}
      <h3 class="section-gap">Expense details</h3>
      <table><thead><tr><th>Particulars</th><th>Accounting category</th><th class="right">Qty.</th><th class="right">Unit amount</th><th class="right">Amount</th></tr></thead>
        <tbody>${request.lines.map(line => `<tr><td>${esc(line.particulars)}</td><td>${esc(line.categoryName)}</td>
          <td class="right">${esc(line.quantity)}</td><td class="right">${amount(line.unitAmount, request.currency)}</td><td class="right">${amount(line.amount, request.currency)}</td></tr>`).join('')}</tbody>
        <tfoot><tr><td colspan="4">Total</td><td class="right">${amount(request.total, request.currency)}</td></tr></tfoot></table>

      ${payment && request.paymentSummary && (request.checks.length || ['approved', 'partial', 'paid'].includes(request.status)) ? checksSection(request) : ''}

      ${request.ledger ? `<h3 class="section-gap">Petty cash movements</h3><table><thead><tr><th>Date</th><th>Type</th><th>Description</th>
        <th class="right">In</th><th class="right">Out</th><th class="right">Balance</th></tr></thead><tbody>
        ${request.ledger.map(entry => `<tr><td>${esc(entry.entryDate)}</td><td>${esc(entry.type)}</td><td>${esc(entry.description)}</td>
          <td class="right">${entry.in ? money(entry.in) : ''}</td><td class="right">${entry.out ? money(entry.out) : ''}</td>
          <td class="right">${money(entry.balance)}</td></tr>`).join('')}</tbody></table>` : ''}

      ${liquidation.section(request)}

      <h3 class="section-gap">Supporting documents</h3>
      ${request.documents.length ? `<ul class="history">${request.documents.map(document => `<li class="doc-item"><a href="/api/documents/${document.id}/content">${esc(document.name)}</a><a class="print-icon" href="/api/documents/${document.id}/content?view=1" target="_blank" rel="noopener" title="Print" aria-label="Print"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9V3h12v6M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2M6 14h12v7H6z"/></svg></a>
        <time>${esc(document.uploadedBy)} &middot; ${esc(stamp(document.uploadedAt))} &middot; ${Math.ceil(document.size / 1024)} KB</time></li>`).join('')}</ul>`
        : '<p class="muted small-text">No documents attached.</p>'}
      ${canAttach() ? '<input type="file" id="file" accept=".pdf,image/*" class="file-input">' : ''}

      <h3 class="section-gap">Review comments</h3>
      <p class="muted small-text">Comments are permanent and visible to the maker. Reviewing never changes the request: if a correction is needed, the maker edits the draft, or the request is cancelled and re-filed.</p>
      ${request.comments.length ? `<ul class="history">${request.comments.map(comment => `<li><strong>${esc(comment.text)}</strong>
        <time>${esc(comment.actor)} &middot; ${esc(stamp(comment.at))}</time></li>`).join('')}</ul>` : '<p class="muted small-text">No comments yet.</p>'}
      ${canComment() ? `<div class="comment-box"><textarea id="comment-text" placeholder="Raise a discrepancy, ask for a clarification, or note your review"></textarea>
        <button class="small" id="add-comment">Add comment</button></div>` : ''}

      <h3 class="section-gap">Transaction history</h3>
      <ul class="history">${request.history.map(entry => `<li><strong>${esc(entry.detail || entry.action)}</strong>
        <time>${esc(stamp(entry.at))} &middot; ${esc(entry.actor)} &middot; ${esc(entry.status ? (boot().statuses.find(s => s.id === entry.status)?.label || entry.status) : '')}</time></li>`).join('')}</ul>`,
    `${editable ? '<button id="edit">Edit draft</button>' : ''}
      ${actions.map(action => `<button class="${MONEY_OUT.has(action) ? 'important' : PRIMARY.has(action) ? 'primary' : action === 'cancel' || action === 'reject' ? 'danger' : ''}" data-action="${action}">${esc(action === 'approve' && isApprover() ? 'Approve' : ACTION_LABELS[action] || action)}</button>`).join('')}
      <button id="close">Close</button>`);

    document.querySelector('#close').addEventListener('click', closeDialog);
    // Print the request form: the accounting copy for those allowed it, the standard one otherwise.
    const head = document.querySelector('.dialog-head');
    head.querySelector('h2').insertAdjacentHTML('afterend', `<button type="button" class="head-print" id="print-request" title="Print request form" aria-label="Print request form"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9V3h12v6M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2M6 14h12v7H6z"/></svg><span>Print</span></button>`);
    head.querySelector('#print-request').addEventListener('click', () => window.open(`/api/requests/${request.id}/pdf${boot().canPrintAccountingCopy ? '?copy=accounting' : ''}`, '_blank', 'noopener'));
    document.querySelector('#edit')?.addEventListener('click', () => form(request));
    document.querySelector('#file')?.addEventListener('change', event => upload(request.id, event.target.files[0]));
    document.querySelector('#add-comment')?.addEventListener('click', () => comment(request.id));
    document.querySelectorAll('[data-action]').forEach(button => button.addEventListener('click', () => act(request, button.dataset.action)));
    document.querySelectorAll('[data-release-check]').forEach(button => button.addEventListener('click', () => releaseLater(request, button.dataset.releaseCheck)));
    document.querySelectorAll('[data-sign-check]').forEach(button => button.addEventListener('click', () => signLater(request, button.dataset.signCheck)));
    liquidation.bind(request);
    document.querySelectorAll('[data-cancel-check]').forEach(button => button.addEventListener('click', () => cancelOneCheck(request, button.dataset.cancelCheck)));
    document.querySelectorAll('[data-edit-check]').forEach(button => button.addEventListener('click', () => editOneCheck(request, button.dataset.editCheck)));
    document.querySelectorAll('[data-replace-check]').forEach(button => button.addEventListener('click', () => replaceOneCheck(request, button.dataset.replaceCheck)));
  }

  // Every check or transfer under the request, and what is left to pay.
  function checksSection(request) {
    const s = request.paymentSummary;
    const cur = value => amount(value, request.currency);
    const canRelease = mayHandOver(request);
    // Replacing a check: the Administrator and the Releasers, while the request is not cancelled.
    const canReplace = ['admin', 'approver'].includes(auth().user.role) && request.status !== 'cancelled';
    return `<h3 class="section-gap">Checks and payments</h3>
      <dl class="detail-grid">
        <div><dt>Approved amount</dt><dd>${cur(s.approved)}</dd></div>
        <div><dt>Total released</dt><dd>${cur(s.released)}</dd></div>
        <div><dt>Prepared, not yet released</dt><dd>${cur(s.prepared)}</dd></div>
        <div><dt>Remaining to be paid</dt><dd><strong>${cur(s.remaining)}</strong></dd></div>
        ${s.cancelled ? `<div><dt>Cancelled checks</dt><dd>${cur(s.cancelled)}</dd></div>` : ''}
        ${s.refunded ? `<div><dt>Refunded (money back)</dt><dd>${cur(s.refunded)}</dd></div>` : ''}
      </dl>
      ${request.checks.length ? `<table><thead><tr><th>#</th><th>Check / payment</th><th>Prepared</th><th>Signed</th><th>Released to</th><th>Status</th><th class="right">Amount</th></tr></thead><tbody>
        ${request.checks.map(check => `<tr>
          <td>${esc(check.number)}</td>
          <td>${esc([check.method, check.bank].filter(Boolean).join(' · '))}${check.checkNumber ? `<small>No. <span class="ref">${esc(check.checkNumber)}</span>${check.checkDate ? ` dated ${esc(check.checkDate)}` : ''}</small>` : ''}</td>
          <td>${esc(check.datePrepared)}<small>${esc(check.preparedBy || '')}</small></td>
          <td>${check.signed ? `${esc(check.signed.date)}<small>${esc(check.signed.by)}</small>` : check.method === 'Check' && check.status !== 'cancelled' ? '<small>Awaiting signature</small>' : '&mdash;'}</td>
          <td>${check.dateReleased ? `${esc(check.dateReleased)}<small>${esc(check.releasedBy)} to ${esc(check.receivedBy)}</small>` : '—'}</td>
          <td>${badge(check.status, check.statusLabel)}
            ${check.status === 'prepared' && check.method === 'Check' && request.canSignChecks ? ` <button class="small primary" data-sign-check="${check.id}">Signed</button>` : ''}
            ${['prepared', 'signed'].includes(check.status) && canRelease ? ` <button class="small important" data-release-check="${check.id}">Release</button>` : ''}
            ${check.status !== 'cancelled' && request.canCancelChecks ? ` <button class="small danger" data-cancel-check="${check.id}">Cancel</button>` : ''}
            ${canReplace && ['prepared', 'signed'].includes(check.status) ? ` <button class="small" data-edit-check="${check.id}">Edit</button>` : ''}
            ${canReplace && !request.checks.some(c => c.replacesId === check.id) && (check.status !== 'cancelled' || !check.replacesId) ? ` <button class="small" data-replace-check="${check.id}">Replace</button>` : ''}
            ${check.cancelled ? `<small>${esc(check.cancelled.reason)} &mdash; ${esc(check.cancelled.by)}, ${esc(stamp(check.cancelled.at))} (was ${esc(check.cancelled.previousStatus)})</small>` : ''}
            ${check.replacesId ? `<small>Replaces payment ${esc(request.checks.find(c => c.id === check.replacesId)?.number ?? '')}</small>` : ''}
            ${request.checks.find(c => c.replacesId === check.id) ? `<small>Replaced by payment ${esc(request.checks.find(c => c.replacesId === check.id).number)}</small>` : ''}</td>
          <td class="right">${cur(check.amount)}</td></tr>`).join('')}</tbody></table>`
        : '<p class="muted small-text">No check or payment recorded yet.</p>'}
      ${request.refunds?.length ? `<h3 class="section-gap">Refunds received</h3><table><thead><tr><th>Date received</th><th>Reference</th><th>Proof</th><th>Recorded by</th><th class="right">Amount</th></tr></thead><tbody>
        ${request.refunds.map(refund => `<tr><td>${esc(refund.dateReceived)}</td><td>${esc(refund.reference)}${refund.remarks ? `<small>${esc(refund.remarks)}</small>` : ''}</td>
          <td><a href="/api/documents/${refund.documentId}/content?view=1" target="_blank" rel="noopener">${esc(refund.documentName || 'Open')}</a></td>
          <td>${esc(refund.recordedBy)}<small>${esc(stamp(refund.recordedAt))}</small></td><td class="right">${cur(refund.amount)}</td></tr>`).join('')}</tbody></table>` : ''}`;
  }

  // Cancels one check; the others under the request stay as they are.
  function cancelOneCheck(request, checkId) {
    const check = request.checks.find(c => c.id === checkId);
    openDialog(`Cancel payment ${check.number}`, `<div class="notice stop">${esc(check.method)} ${esc(check.bank || '')} ${esc(check.checkNumber || '')} for ${esc(amount(check.amount, request.currency))}.
      Only this check is cancelled; the other checks under ${esc(request.number)} are not affected. The record is kept. Cancelling does not count as money recovered: if money comes back, record it with "Record refund".</div>
      <div class="form-grid"><label class="field full">Reason<select id="reason">${boot().checkCancelReasons.map(reason => `<option>${esc(reason)}</option>`).join('')}</select></label>
      <label class="field full">What happened<textarea id="details"></textarea></label></div>`,
    '<button id="back">Back</button><button class="danger" id="confirm">Cancel this check</button>', { required: ['details'] });
    document.querySelector('#back').addEventListener('click', () => detail(request.id));
    document.querySelector('#confirm').addEventListener('click', async () => {
      try {
        const updated = await api(`/checks/${checkId}/cancel`, { reason: document.querySelector('#reason').value, details: document.querySelector('#details').value.trim() });
        toast(`Payment ${check.number} cancelled. ${updated.number}: ${updated.statusLabel}.`);
        await refresh({ silent: true });
        await render(host, kind);
        detail(request.id);
      } catch (error) { fail(error); }
    });
  }

  // Corrects a check not yet handed over. A released one is replaced instead.
  function editOneCheck(request, checkId) {
    const check = request.checks.find(c => c.id === checkId);
    const isCheck = check.method === 'Check';
    openDialog(`Edit payment ${check.number}`, `<div class="notice">Correct what was entered wrongly. The change and what it said before are kept in the request's history.${check.status === 'signed' ? ' The signature stays recorded.' : ''}</div>
      <div class="form-grid"><label class="field">Bank<input id="ec-bank" value="${esc(check.bank || '')}"></label>
      ${isCheck ? `<label class="field">Check number<input id="ec-number" value="${esc(check.checkNumber || '')}"></label>
      <label class="field">Check date<input id="ec-date" type="date" value="${esc(check.checkDate || '')}"></label>` : ''}
      <label class="field">Amount (${esc(request.currency)})<input id="ec-amount" type="number" min="0.01" step="0.01" value="${esc(check.amount)}"></label>
      <label class="field">Date prepared<input id="ec-prepared" type="date" value="${esc(check.datePrepared || today())}"></label>
      <label class="field full">Remarks<textarea id="ec-remarks">${esc(check.remarks || '')}</textarea></label></div>`,
    '<button id="back">Back</button><button class="primary" id="confirm">Save changes</button>', { required: isCheck ? ['ec-number', 'ec-date', 'ec-amount'] : ['ec-amount'] });
    document.querySelector('#back').addEventListener('click', () => detail(request.id));
    document.querySelector('#confirm').addEventListener('click', async () => {
      const value = id => document.querySelector(id)?.value.trim() ?? '';
      const body = { bank: value('#ec-bank'), checkNumber: value('#ec-number'), checkDate: value('#ec-date'), amount: Number(value('#ec-amount')), datePrepared: value('#ec-prepared'), remarks: value('#ec-remarks') };
      try {
        await api(`/checks/${checkId}/edit`, body);
        toast(`Payment ${check.number} updated.`);
        await refresh({ silent: true });
        await render(host, kind);
        detail(request.id);
      } catch (error) { fail(error); }
    });
  }

  // Replaces a check with a new one, with the reason. The old one is cancelled and kept, the
  // new one is prepared and then signed and released as usual.
  function replaceOneCheck(request, checkId) {
    const check = request.checks.find(c => c.id === checkId);
    const isCheck = check.method === 'Check';
    openDialog(`Replace payment ${check.number}`, `<div class="notice">${esc(check.method)} ${esc(check.bank || '')} ${check.checkNumber ? `no. ${esc(check.checkNumber)}` : ''} for ${esc(amount(check.amount, request.currency))}${check.status === 'released' ? ', already released' : ''}.
      It will be marked cancelled with the reason below, and the new ${isCheck ? 'check' : 'payment'} takes its place. Both appear on the record and on the printed form.</div>
      <div class="form-grid"><label class="field full">Reason for replacement<select id="rc-reason">${boot().checkReplaceReasons.map(reason => `<option>${esc(reason)}</option>`).join('')}</select></label>
      <label class="field full">Details<textarea id="rc-details" placeholder="What happened to the check"></textarea></label>
      <label class="field">Bank<input id="rc-bank" value="${esc(check.bank || '')}"></label>
      ${isCheck ? `<label class="field">New check number<input id="rc-number"></label>
      <label class="field">Check date<input id="rc-date" type="date" value="${today()}"></label>` : ''}
      <label class="field">Amount (${esc(request.currency)})<input id="rc-amount" type="number" min="0.01" step="0.01" value="${esc(check.amount)}"></label>
      <label class="field">Date prepared<input id="rc-prepared" type="date" value="${today()}"></label>
      <label class="field full">Remarks<textarea id="rc-remarks"></textarea></label></div>`,
    '<button id="back">Back</button><button class="primary" id="confirm">Replace</button>', { required: isCheck ? ['rc-details', 'rc-number', 'rc-date'] : ['rc-details'] });
    document.querySelector('#back').addEventListener('click', () => detail(request.id));
    document.querySelector('#confirm').addEventListener('click', async () => {
      const value = id => document.querySelector(id)?.value.trim() ?? '';
      const body = { reason: value('#rc-reason'), details: value('#rc-details'), bank: value('#rc-bank'), checkNumber: value('#rc-number'), checkDate: value('#rc-date'),
        amount: Number(value('#rc-amount')), datePrepared: value('#rc-prepared'), remarks: value('#rc-remarks') };
      try {
        const updated = await api(`/checks/${checkId}/replace`, body);
        const added = updated.checks[updated.checks.length - 1];
        toast(`Payment ${check.number} replaced by payment ${added.number}${added.checkNumber ? ` (check no. ${added.checkNumber})` : ''}. ${updated.number}: ${updated.statusLabel}.`);
        await refresh({ silent: true });
        await render(host, kind);
        detail(request.id);
      } catch (error) { fail(error); }
    });
  }

  // Records money that came back, with its proof.
  function refundDialog(request) {
    openDialog('Record refund', `<div class="notice">Money that actually came back on ${esc(request.number)} - a refund from the payee, a returned transfer. Attach the proof (deposit slip, official receipt, bank advice).</div>
      <div class="form-grid"><label class="field">Amount (${esc(request.currency)})${amountField('amount', '')}</label>
      <label class="field">Date received<input id="dateReceived" type="date" value="${today()}"></label>
      <label class="field full">Reference (OR, deposit slip or advice number)<input id="reference"></label>
      <label class="field full">Remarks<textarea id="remarks"></textarea></label>
      <label class="field full">Proof of refund<input type="file" id="proof" accept=".pdf,image/*"></label></div>`,
    '<button id="back">Back</button><button class="primary" id="confirm">Record refund</button>', { required: ['reference'] });
    document.querySelector('#back').addEventListener('click', () => detail(request.id));
    document.querySelector('#confirm').addEventListener('click', async () => {
      const value = readAmount(document.querySelector('#amount').value);
      if (Number.isNaN(value)) { toast('Amount: enter the amount in figures, such as 1250.00', true); return; }
      const file = document.querySelector('#proof').files[0];
      if (!file) { toast('Attach the proof of the refund.', true); return; }
      if (file.size > 7_000_000) { toast('Attachments are limited to 7 MB.', true); return; }
      const buffer = new Uint8Array(await file.arrayBuffer());
      let binary = '';
      for (const byte of buffer) binary += String.fromCharCode(byte);
      try {
        const updated = await api(`/requests/${request.id}/refund`, {
          amount: value, dateReceived: document.querySelector('#dateReceived').value, reference: document.querySelector('#reference').value.trim(),
          remarks: document.querySelector('#remarks').value.trim(), document: { name: file.name, mime: file.type || 'application/pdf', content: btoa(binary) },
        });
        toast(`Refund recorded on ${updated.number}.`);
        await refresh({ silent: true });
        await render(host, kind);
        detail(request.id);
      } catch (error) { fail(error); }
    });
  }

  // Hands over a check prepared earlier, such as a post-dated one.
  // Records that the check has come back signed by one of the authorized signatories.
  function signLater(request, checkId) {
    const check = request.checks.find(c => c.id === checkId);
    openDialog(`Payment ${check.number} signed`, `<div class="notice">Check ${esc(check.bank || '')} ${esc(check.checkNumber || '')} for ${esc(amount(check.amount, request.currency))}. Record who signed it. The request is then released, and the Releaser is notified that the check is ready to hand over.</div>
      <div class="form-grid"><label class="field">Signed by<select id="signedBy">${boot().signatories.map(name => `<option${name === request.finalApprover ? ' selected' : ''}>${esc(name)}</option>`).join('')}</select></label>
      <label class="field">Date signed<input id="dateSigned" type="date" value="${today()}"></label>
      <label class="field full">Remarks<textarea id="remarks"></textarea></label></div>`,
    '<button id="back">Back</button><button class="primary" id="confirm">Signed</button>');
    document.querySelector('#back').addEventListener('click', () => detail(request.id));
    document.querySelector('#confirm').addEventListener('click', async () => {
      const body = { signedBy: document.querySelector('#signedBy').value, dateSigned: document.querySelector('#dateSigned').value, remarks: document.querySelector('#remarks').value.trim() };
      try {
        const updated = await api(`/checks/${checkId}/sign`, body);
        toast(`Payment ${check.number} signed by ${body.signedBy}. ${updated.number}: ${updated.statusLabel}. The Releaser has been notified.`);
        await refresh({ silent: true });
        await render(host, kind);
        detail(request.id);
      } catch (error) { fail(error); }
    });
  }

  // Disbursing a check: an unsigned one is signed and handed over in the same step, so the
  // form also asks which authorized signatory signed it.
  function releaseLater(request, checkId, title = '') {
    const check = request.checks.find(c => c.id === checkId);
    const signs = check.method === 'Check' && check.status === 'prepared';
    openDialog(title || `Release payment ${check.number}`, `<div class="notice">${esc(check.method)} ${esc(check.bank || '')} ${esc(check.checkNumber || '')} for ${esc(amount(check.amount, request.currency))}. ${signs ? 'Record who signed it, who received it and when.' : 'Record who received it and when.'}</div>
      <div class="form-grid">${signs ? `<label class="field">Signed by<select id="signedBy">${boot().signatories.map(name => `<option${name === request.finalApprover ? ' selected' : ''}>${esc(name)}</option>`).join('')}</select></label>
      <label class="field">Date signed<input id="dateSigned" type="date" value="${today()}"></label>` : ''}
      <label class="field">Date released<input id="dateReleased" type="date" value="${today()}"></label>
      <label class="field">Received by<input id="receivedBy"></label>
      <label class="field full">Remarks<textarea id="remarks"></textarea></label></div>`,
    '<button id="back">Back</button><button class="important" id="confirm">Release</button>', { required: ['receivedBy'] });
    document.querySelector('#back').addEventListener('click', () => detail(request.id));
    document.querySelector('#confirm').addEventListener('click', async () => {
      const body = { dateReleased: document.querySelector('#dateReleased').value, receivedBy: document.querySelector('#receivedBy').value.trim(), remarks: document.querySelector('#remarks').value.trim() };
      if (signs) Object.assign(body, { signedBy: document.querySelector('#signedBy').value, dateSigned: document.querySelector('#dateSigned').value });
      try {
        const updated = await api(`/checks/${checkId}/release`, body);
        toast(`${updated.number}: ${updated.statusLabel}.`);
        await refresh({ silent: true });
        await render(host, kind);
        detail(request.id);
      } catch (error) { fail(error); }
    });
  }

  const canReplenish = () => ['admin', 'approver'].includes(auth().user.role);
  // Adds cash to the fund in one step: numbered, approved and funded together.
  function addReplenishmentDialog(after) {
    openDialog('Add replenishment', `<div class="notice">The amount is added to the petty cash fund straight away and recorded in the ledger.</div>
      <div class="form-grid"><label class="field">Date<input id="rp-date" type="date" value="${today()}"></label>
      <label class="field">Amount<input id="rp-amount" type="number" min="0.01" step="0.01" inputmode="decimal"></label>
      <label class="field full">Source<input id="rp-source" placeholder="e.g. Check no. or bank withdrawal"></label>
      <label class="field full">Remarks<textarea id="rp-remarks"></textarea></label></div>`,
    '<button id="rp-cancel">Cancel</button><button class="primary" id="rp-save">Add to fund</button>', { required: ['rp-date', 'rp-amount'] });
    document.querySelector('#rp-cancel').addEventListener('click', closeDialog);
    document.querySelector('#rp-save').addEventListener('click', async () => {
      const body = { entryDate: document.querySelector('#rp-date').value, amount: Number(document.querySelector('#rp-amount').value), source: document.querySelector('#rp-source').value.trim(), remarks: document.querySelector('#rp-remarks').value.trim() };
      try {
        const added = await api('/replenishments/add', body);
        closeDialog();
        toast(`${added.number}: ${money(body.amount)} added to the petty cash fund.`);
        await refresh({ silent: true });
        await after();
      } catch (error) { fail(error); }
    });
  }

  const canComment = () => ['admin', 'approver', 'signatory', 'maker', 'requester'].includes(auth().user.role);
  const canAttach = () => ['admin', 'approver', 'maker', 'requester'].includes(auth().user.role);
  const isApprover = () => auth().user.role === 'signatory';

  async function comment(id) {
    const text = document.querySelector('#comment-text').value.trim();
    if (!text) { toast('Write a comment first.', true); return; }
    try {
      await api(`/requests/${id}/comment`, { text });
      toast('Comment added. The maker will see it on the request.');
      await refresh({ silent: true });
      await render(host, kind);
      detail(id);
    } catch (error) { fail(error); }
  }

  async function attach(id, file) {
    const buffer = new Uint8Array(await file.arrayBuffer());
    let binary = '';
    for (const byte of buffer) binary += String.fromCharCode(byte);
    return api(`/requests/${id}/documents`, { name: file.name, mime: file.type || 'application/pdf', content: btoa(binary) });
  }
  async function upload(id, file) {
    if (!file) return;
    if (file.size > 7_000_000) { toast('Attachments are limited to 7 MB.', true); return; }
    try {
      await attach(id, file);
      toast('Document attached.');
      detail(id);
    } catch (error) { fail(error); }
  }

  // Each action collects exactly the fields the server will require for it.
  const FORMS = {
    approve: request => ({
      title: isApprover() ? 'Approve request' : 'Record approval',
      note: isApprover() ? `Approve ${request.number} for release. Your name and the time are recorded, and its figures are locked.`
        : `Record that the printed form has been signed by ${request.finalApprover}. This entry is the system's record of that signature.`,
      fields: [['remarks', isApprover() ? 'Notes (optional)' : 'Notes on the signed approval (optional)', 'textarea']],
    }),
    reject: () => ({ title: 'Reject request', note: 'Use this when the request will not be sent for signature, or comes back unsigned.', fields: [['remarks', 'Reason for rejection', 'textarea']] }),
    cancel: request => ({ title: 'Cancel request', fields: [['reason', 'Reason for cancellation', 'textarea']], note: `The transaction is never deleted. It stays searchable and is marked CANCELLED.${['partial', 'paid'].includes(request.status) ? ' Checks already released are NOT cancelled by this: cancel each one separately if needed. Cancelling is not money recovered: record any refund that comes back.' : ''}${request.status === 'disbursed' ? ' The cash already released is not restored by this: record a separate return to the fund.' : ''}` }),
    'verify-bank': request => ({
      title: 'Verify bank details',
      note: `Confirm that you have checked this account belongs to ${request.payee || 'the payee'}: ${request.payeeBank}, account name ${request.payeeAccountName}, account number ${request.payeeAccountNumber}. Your name and the time are recorded. A transfer cannot be released until this is done.`,
      fields: [],
    }),
    release: (request, replaced, mode) => ({
      title: replaced ? `Replace payment ${replaced.number}` : mode === 'issued' ? 'Check issued' : mode === 'partial' ? 'Partially disbursed' : mode === 'full' ? 'Fully disbursed' : 'Add check / payment',
      note: `${replaced ? `Replacement for cancelled payment ${replaced.number} (${replaced.method} ${replaced.checkNumber || ''}, ${money(replaced.amount)}). ` : ''}One check or transfer under ${request.number}. A request may be paid by several, post-dated ones included. ${money(request.paymentSummary?.available ?? request.total)} can still be paid against the approved ${money(request.total)}. A check is normally recorded as "Prepared only", then marked signed once an authorized signatory (${boot().signatories.join(" or ")}) has signed it, then released when it is handed over.${request.currency !== 'PHP' ? ` Amounts are in ${request.currency}.` : ''}`,
      fields: [['stage', 'Stage', 'select', STAGES.map(s => s.label), ['partial', 'full'].includes(mode) ? STAGES[2].label : STAGES[0].label],
        ['method', 'Payment method', 'select', boot().paymentMethods, request.paymentMethod], ['bank', 'Bank', 'text', null, request.payeeBank], ['checkNumber', 'Check number', 'text'],
        ['checkDate', 'Check date', 'date'], ['amount', `Amount (${request.currency})`, 'number', null, mode === 'partial' ? '' : replaced?.amount ?? request.paymentSummary?.available ?? request.total],
        ['payee', 'Payee', 'text', null, request.payee || request.requestedBy],
        ['datePrepared', 'Date prepared', 'date', null, today()],
        ['signedBy', 'Signed by (checks)', 'select', boot().signatories, request.finalApprover], ['dateSigned', 'Date signed', 'date', null, today()],
        ['dateReleased', 'Date released', 'date', null, today()],
        ['receivedBy', 'Received by', 'text'], ['remarks', 'Remarks', 'textarea']],
    }),
    disburse: () => ({ title: 'Disburse petty cash', note: `The petty cash fund will be reduced immediately. Balance on hand: ${money(boot().dashboard.pettyCash.balance)}.`, fields: [['entryDate', 'Date disbursed', 'date', null, today()], ['receivedBy', 'Received by', 'text'], ['remarks', 'Remarks', 'textarea']] }),
    return: request => ({ title: 'Record return to the fund', note: 'A return is recorded as its own ledger entry. The original disbursement is never altered.', fields: [['entryDate', 'Date returned', 'date', null, today()], ['amount', 'Amount returned', 'number', null, request.liquidation ? Math.max(request.liquidation.remaining, 0) : request.total], ['receivedBy', 'Received by', 'text'], ['reason', 'Reason', 'textarea']] }),
  };

  function act(request, action, replacesId = '', { mode = '' } = {}) {
    if (action === 'refund') { refundDialog(request); return; }
    const build = FORMS[action];
    if (!build) { send(request, action, {}); return; }
    const replaced = replacesId ? request.checks.find(c => c.id === replacesId) : null;
    const spec = build(request, replaced, mode);
    const field = ([id, label, type, options, value]) => {
      if (type === 'textarea') return `<label class="field full">${esc(label)}<textarea id="${id}"></textarea></label>`;
      if (type === 'select') return `<label class="field">${esc(label)}<select id="${id}">${options.map(option => `<option${option === value ? ' selected' : ''}>${esc(option)}</option>`).join('')}</select></label>`;
      if (type === 'number') return `<label class="field">${esc(label)}${amountField(id, value)}</label>`;
      return `<label class="field">${esc(label)}<input id="${id}" type="${type}" value="${esc(value ?? '')}"></label>`;
    };
    openDialog(spec.title, `${spec.note ? `<div class="notice">${esc(spec.note)}</div>` : ''}<div class="form-grid">${spec.fields.map(field).join('')}</div>`,
      `<button id="back">Back</button><button class="primary" id="confirm">${esc(spec.title)}</button>`,
      { required: action === 'release' ? ['payee'] : [] });
    document.querySelector('#back').addEventListener('click', () => detail(request.id));
    if (action === 'release') {
      const show = (id, visible) => document.querySelector(`#${id}`)?.closest('label')?.classList.toggle('hidden', !visible);
      const sync = () => {
        const stage = STAGES.find(s => s.label === document.querySelector('#stage').value)?.id;
        const isCheck = document.querySelector('#method').value === 'Check';
        for (const id of ['bank', 'checkNumber', 'checkDate']) show(id, isCheck);
        for (const id of ['signedBy', 'dateSigned']) show(id, isCheck && stage !== 'prepared');
        for (const id of ['dateReleased', 'receivedBy']) show(id, stage === 'released');
      };
      document.querySelector('#stage').addEventListener('change', sync);
      document.querySelector('#method').addEventListener('change', sync);
      sync();
    }
    document.querySelector('#confirm').addEventListener('click', () => {
      const body = {};
      for (const [id, label, type] of spec.fields) {
        const element = document.querySelector(`#${id}`);
        if (type === 'number') {
          const amount = readAmount(element.value);
          if (Number.isNaN(amount)) { toast(`${label}: enter the amount in figures, such as 1250.00`, true); element.focus(); return; }
          body[id] = amount;
          continue;
        }
        body[id] = element.value.trim();
      }
      if (action === 'release') {
        body.stage = STAGES.find(s => s.label === body.stage).id;
        delete body.releaseNow;
        if (body.stage !== 'released') { body.dateReleased = ''; body.receivedBy = ''; }
        if (body.method !== 'Check' || body.stage === 'prepared') { body.signedBy = ''; body.dateSigned = ''; }
        if (body.method !== 'Check' && body.stage === 'signed') { toast('Only checks are signed. Choose "Prepared only" or "Released now" for this payment method.', true); return; }
        if (replacesId) body.replacesId = replacesId;
      }
      send(request, action, body);
    });
  }

  async function send(request, action, body) {
    try {
      const updated = await api(`/requests/${request.id}/${action}`, body);
      toast(`${updated.number}: ${updated.statusLabel}.`);
      await refresh({ silent: true });
      await render(host, kind);
      detail(request.id);
    } catch (error) { fail(error); }
  }

  return { render, detail };
}
