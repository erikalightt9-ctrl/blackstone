// Accounts Payable: the register of bills the company owes. A bill is paid down by Payment
// Requests filed against it, so its paid amount, balance and status come from the server and
// are never typed in here.
export function createPayablesView(ctx) {
  const { api, esc, money, amountField, readAmount, today, stamp, badge, toast, fail, openDialog, closeDialog, refresh, setPage, categoriesFor } = ctx;
  const EMPTY = { text: '', status: 'open', categoryId: '', dueFrom: '', dueTo: '' };
  const FILTERS = [
    ['open', 'Unpaid and partly paid'], ['overdue', 'Overdue'], ['unpaid', 'Unpaid'], ['partial', 'Partially paid'],
    ['paid', 'Paid'], ['void', 'Void'], ['', 'All bills'],
  ];
  // Owed and part-paid bills are amber (pending), settled green, void grey. An overdue bill is
  // shown red whatever it has had paid on it.
  const TONE = { unpaid: 'unpaid', partial: 'partial', paid: 'paid', void: 'cancelled' };
  let filters = { ...EMPTY }, host = null;

  const boot = () => ctx.boot;
  const role = () => ctx.auth.user.role;
  // Filing a payment request is a maker's act; releasers release, not file.
  const canFile = () => ['admin', 'maker'].includes(role());

  const statusBadge = bill => (bill.overdue
    ? badge('overdue', `Overdue ${bill.daysOverdue} day${bill.daysOverdue === 1 ? '' : 's'}`)
    : badge(TONE[bill.status], bill.statusLabel));
  const dueNote = bill => {
    if (bill.daysUntilDue === null || bill.overdue) return '';
    if (bill.daysUntilDue === 0) return '<small class="due-soon">Due today</small>';
    return bill.daysUntilDue <= (boot().dashboard.payables?.dueSoonDays ?? 7) ? `<small class="due-soon">Due in ${bill.daysUntilDue} day${bill.daysUntilDue === 1 ? '' : 's'}</small>` : '';
  };

  async function render(target, preset = null) {
    host = target;
    if (preset) filters = { ...EMPTY, ...preset };
    host.innerHTML = '<div class="loading">Loading bills&hellip;</div>';
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(filters)) if (value) params.set(key, value);
    let data;
    try { data = await api(`/payables?${params}`); } catch (error) { fail(error); host.innerHTML = '<div class="empty">Could not load the payables register.</div>'; return; }
    const summary = boot().dashboard.payables;
    host.innerHTML = `<div class="page-head"><div><div class="eyebrow">Accounts payable</div><h1>Payables</h1>
        <p class="muted">Bills the company owes, paid down through Payment Requests.</p></div>
      <div class="actions">${boot().canWritePayables ? '<button class="primary" id="new">Record a bill</button>' : ''}</div></div>
      ${summary ? `<section class="module"><div class="tiles">
        ${tile('Outstanding', money(summary.outstanding), `${summary.openCount} bill${summary.openCount === 1 ? '' : 's'} unpaid`, 'open')}
        ${tile('Overdue', money(summary.overdueAmount), `${summary.overdue.length} bill${summary.overdue.length === 1 ? '' : 's'}`, 'overdue')}
        ${tile(`Due in ${summary.dueSoonDays} days`, money(summary.dueSoonAmount), `${summary.dueSoon.length} bill${summary.dueSoon.length === 1 ? '' : 's'}`, 'open')}
        ${tile('Paid to date', money(summary.paid), `${summary.paidCount} bill${summary.paidCount === 1 ? '' : 's'} settled`, 'paid')}
      </div></section>` : ''}
      <section class="panel">
        <div class="toolbar">
          <label class="grow">Search<input id="f-text" value="${esc(filters.text)}" placeholder="Reference, supplier, invoice or description"></label>
          <label>Status<select id="f-status">${FILTERS.map(([id, label]) => `<option value="${id}"${filters.status === id ? ' selected' : ''}>${esc(label)}</option>`).join('')}</select></label>
          <label>Category<select id="f-categoryId"><option value="">All categories</option>${categoriesFor(filters.categoryId)}</select></label>
          <label>Due from<input type="date" id="f-dueFrom" value="${esc(filters.dueFrom)}"></label>
          <label>Due to<input type="date" id="f-dueTo" value="${esc(filters.dueTo)}"></label>
          <button id="apply">Apply</button><button id="clear" class="ghost">Clear</button>
        </div>
        <div class="scroll">${data.rows.length ? table(data.rows) : `<div class="empty"><strong>No bills match</strong>${boot().canWritePayables ? 'Record a bill to start the register.' : 'Bills recorded by the finance team will appear here.'}</div>`}</div>
        <div class="module-foot"><span>${data.total} shown &middot; ${money(data.amount)} billed &middot; ${money(data.paid)} paid &middot; <strong>${money(data.outstanding)} outstanding</strong></span>
          <span>Export from Reports: Payables Register, Payables Ageing.</span></div>
      </section>`;
    host.querySelector('#new')?.addEventListener('click', () => form(null));
    host.querySelector('#apply').addEventListener('click', apply);
    host.querySelector('#clear').addEventListener('click', () => { filters = { ...EMPTY }; render(host); });
    host.querySelector('#f-text').addEventListener('keydown', event => { if (event.key === 'Enter') apply(); });
    host.querySelectorAll('[data-filter]').forEach(button => button.addEventListener('click', () => { filters = { ...EMPTY, status: button.dataset.filter }; render(host); }));
    host.querySelectorAll('[data-id]').forEach(row => row.addEventListener('click', () => detail(row.dataset.id)));
  }
  const tile = (label, value, note, filter) => `<button class="tile" data-filter="${filter}"><strong>${esc(value)}</strong><span>${esc(label)}</span><em>${esc(note)}</em></button>`;
  function apply() {
    for (const key of Object.keys(filters)) filters[key] = host.querySelector(`#f-${key}`)?.value ?? '';
    render(host);
  }

  const table = rows => `<table><thead><tr><th>Reference</th><th>Supplier / invoice</th><th>Category</th><th>Due date</th><th>Status</th>
      <th class="right">Amount</th><th class="right">Balance</th></tr></thead><tbody>
    ${rows.map(bill => `<tr class="clickable" data-id="${bill.id}">
      <td><span class="ref">${esc(bill.number)}</span><small>Billed ${esc(bill.billDate)}</small></td>
      <td>${esc(bill.supplier)}${bill.invoiceNumber ? `<small>Invoice ${esc(bill.invoiceNumber)}</small>` : ''}</td>
      <td>${esc(bill.categoryName)}</td>
      <td>${esc(bill.dueDate)}${dueNote(bill)}</td>
      <td>${statusBadge(bill)}${bill.pending ? `<small>${money(bill.pending)} in requests</small>` : ''}</td>
      <td class="right">${money(bill.amount)}</td>
      <td class="right"><strong>${money(bill.status === 'void' ? 0 : bill.balance)}</strong></td></tr>`).join('')}
  </tbody></table>`;

  // ------------------------------------------------------------- record / edit
  function form(bill) {
    openDialog(bill ? `Edit bill ${bill.number}` : 'Record a bill', `<div class="form-grid">
        <label class="field">Supplier / biller<input id="supplier" value="${esc(bill?.supplier || '')}"></label>
        <label class="field">Invoice / statement no.<input id="invoiceNumber" value="${esc(bill?.invoiceNumber || '')}"></label>
        <label class="field">Bill date<input type="date" id="billDate" value="${esc(bill?.billDate || today())}"></label>
        <label class="field">Due date<input type="date" id="dueDate" value="${esc(bill?.dueDate || '')}"></label>
        <label class="field">Category<select id="categoryId">${categoriesFor(bill?.categoryId || '')}</select></label>
        <label class="field">Amount due${amountField('amount', bill ? bill.amount.toFixed(2) : '')}</label>
        <label class="field full">Description<textarea id="description">${esc(bill?.description || '')}</textarea></label>
      </div>${bill ? '' : '<p class="muted small-text">Attach the invoice or billing statement from the bill once it is recorded.</p>'}`,
    `<button id="cancel">Cancel</button><button class="primary" id="save">${bill ? 'Save changes' : 'Record bill'}</button>`);
    document.querySelector('#cancel').addEventListener('click', closeDialog);
    document.querySelector('#save').addEventListener('click', async () => {
      const value = id => document.querySelector(`#${id}`).value.trim();
      const amount = readAmount(value('amount'));
      if (Number.isNaN(amount)) { toast('Enter the amount as a number, for example 12,500.00', true); return; }
      const body = {
        supplier: value('supplier'), invoiceNumber: value('invoiceNumber'), billDate: value('billDate'), dueDate: value('dueDate'),
        categoryId: value('categoryId'), description: value('description'), amount,
      };
      try {
        const saved = bill ? await api(`/payables/${bill.id}`, body) : await api('/payables', body);
        closeDialog(); toast(`${saved.number} ${bill ? 'updated' : 'recorded'}.`);
        await refresh({ silent: true });
        detail(saved.id);
      } catch (error) { fail(error); }
    });
  }

  // ------------------------------------------------------------- detail
  async function detail(id) {
    let bill;
    try { bill = await api(`/payables/${id}`); } catch (error) { fail(error); return; }
    const available = Math.max(Math.round((bill.balance - bill.pending) * 100) / 100, 0);
    const fileable = canFile() && bill.status !== 'void' && available > 0;
    openDialog(`${bill.number} · ${bill.supplier}`, `
      ${bill.status === 'void' ? `<div class="notice stop"><span class="stamp">VOID</span> &nbsp; ${esc(bill.voidReason)}<br><small>By ${esc(bill.voidedBy)} on ${esc(stamp(bill.voidedAt))}</small></div>` : ''}
      ${bill.overdue ? `<div class="notice stop">Overdue by ${bill.daysOverdue} day${bill.daysOverdue === 1 ? '' : 's'}: ${money(bill.balance)} was due on ${esc(bill.dueDate)}.</div>` : ''}
      <dl class="detail-grid">
        <div><dt>Status</dt><dd>${statusBadge(bill)}</dd></div>
        <div><dt>Amount due</dt><dd>${money(bill.amount)}</dd></div>
        <div><dt>Paid</dt><dd>${money(bill.paid)}</dd></div>
        <div><dt>Balance</dt><dd><strong>${money(bill.status === 'void' ? 0 : bill.balance)}</strong></dd></div>
        <div><dt>In payment requests</dt><dd>${money(bill.pending)}</dd></div>
        <div><dt>Due date</dt><dd>${esc(bill.dueDate)}</dd></div>
        <div><dt>Bill date</dt><dd>${esc(bill.billDate)}</dd></div>
        <div><dt>Invoice / statement no.</dt><dd>${esc(bill.invoiceNumber || '—')}</dd></div>
        <div><dt>Category</dt><dd>${esc(bill.categoryName)}</dd></div>
        <div><dt>Recorded by</dt><dd>${esc(bill.createdBy)}</dd></div>
        <div><dt>Description</dt><dd>${esc(bill.description || '—')}</dd></div>
      </dl>

      <h3 class="section-gap">Payment requests and payment history</h3>
      ${bill.requests.length ? `<table><thead><tr><th>Request</th><th>Filed</th><th>Status</th><th>Released</th><th class="right">Requested</th><th class="right">Paid</th></tr></thead><tbody>
        ${bill.requests.map(request => `<tr><td><span class="ref">${esc(request.number)}</span></td><td>${esc(request.dateRequested)}</td>
          <td>${badge(request.status, request.statusLabel)}</td>
          <td>${esc(request.dateReleased || '')}${request.method ? `<small>${esc(request.method)}${request.checkNumber ? ` ${esc(request.checkNumber)}` : ''}</small>` : ''}</td>
          <td class="right">${money(request.total)}</td><td class="right">${request.released !== null ? money(request.released) : ''}</td></tr>`).join('')}
        </tbody></table>` : '<p class="muted small-text">No payment requests filed against this bill yet.</p>'}

      <h3 class="section-gap">Invoices and billing statements</h3>
      ${bill.documents.length ? `<ul class="history">${bill.documents.map(document => `<li class="doc-item"><a href="/api/payable-documents/${document.id}/content">${esc(document.name)}</a><a class="print-icon" href="/api/payable-documents/${document.id}/content?view=1" target="_blank" rel="noopener" title="Print" aria-label="Print"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9V3h12v6M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2M6 14h12v7H6z"/></svg></a>
        <time>${esc(document.uploadedBy)} &middot; ${esc(stamp(document.uploadedAt))} &middot; ${Math.ceil(document.size / 1024)} KB</time></li>`).join('')}</ul>`
        : '<p class="muted small-text">No documents attached.</p>'}
      ${boot().canWritePayables ? '<input type="file" id="file" accept=".pdf,image/*" class="file-input">' : ''}
      <p class="muted small-text">Proof of payment is attached to the Payment Request that paid the bill.</p>

      <h3 class="section-gap">History</h3>
      <ul class="history">${bill.history.map(entry => `<li><strong>${esc(entry.detail || entry.action)}</strong>
        <time>${esc(stamp(entry.at))} &middot; ${esc(entry.actor)}</time></li>`).join('')}</ul>`,
    `${fileable ? '<button class="primary" id="file-request">File payment request</button>' : ''}
      ${bill.canEdit ? '<button id="edit">Edit bill</button>' : ''}
      ${bill.canVoid ? '<button class="danger" id="void">Void bill</button>' : ''}
      <button id="close">Close</button>`);
    document.querySelector('#close').addEventListener('click', closeDialog);
    document.querySelector('#edit')?.addEventListener('click', () => form(bill));
    document.querySelector('#void')?.addEventListener('click', () => voidForm(bill));
    document.querySelector('#file-request')?.addEventListener('click', () => requestForm(bill, available));
    document.querySelector('#file')?.addEventListener('change', event => upload(bill.id, event.target.files[0]));
  }

  async function upload(id, file) {
    if (!file) return;
    if (file.size > 7_000_000) { toast('Attachments are limited to 7 MB.', true); return; }
    const buffer = new Uint8Array(await file.arrayBuffer());
    let binary = '';
    for (const byte of buffer) binary += String.fromCharCode(byte);
    try {
      await api(`/payables/${id}/documents`, { name: file.name, mime: file.type || 'application/pdf', content: btoa(binary) });
      toast('Document attached.');
      detail(id);
    } catch (error) { fail(error); }
  }

  function voidForm(bill) {
    openDialog(`Void ${bill.number}`, `<p>A void bill stays on file with its reason; it is never deleted, and it can no longer be paid.</p>
      <label class="field full">Reason<textarea id="reason" placeholder="For example: recorded twice, see AP-2026-000014"></textarea></label>`,
    '<button id="cancel">Back</button><button class="danger" id="confirm">Void bill</button>');
    document.querySelector('#cancel').addEventListener('click', () => detail(bill.id));
    document.querySelector('#confirm').addEventListener('click', async () => {
      try {
        await api(`/payables/${bill.id}/void`, { reason: document.querySelector('#reason').value.trim() });
        toast(`${bill.number} voided.`);
        await refresh({ silent: true });
        detail(bill.id);
      } catch (error) { fail(error); }
    });
  }

  // A draft Payment Request for this bill, with one line for the amount being paid. It then
  // goes through the usual submit, approve and release steps on the Payment Requests page.
  function requestForm(bill, available) {
    const config = boot().config;
    openDialog(`Pay ${bill.number}`, `<div class="form-grid">
        <label class="field">Amount to pay${amountField('pay-amount', available.toFixed(2))}<small>Up to ${money(available)} is left to request.</small></label>
        <label class="field">Date requested<input type="date" id="pay-date" value="${esc(today())}"></label>
        <label class="field">Approved by (signs the form)<select id="pay-approver">
          ${config.finalApprovers.map(name => `<option${name === config.defaultFinalApprover ? ' selected' : ''}>${esc(name)}</option>`).join('')}</select></label>
        <label class="field full">Purpose<textarea id="pay-purpose">${esc(`Payment of ${bill.number}${bill.invoiceNumber ? `, invoice ${bill.invoiceNumber}` : ''} - ${bill.supplier}`)}</textarea></label>
      </div><p class="muted small-text">This creates a draft Payment Request. Submit it from Payment Requests for approval and release.</p>`,
    '<button id="cancel">Back</button><button class="primary" id="create">Create draft request</button>');
    document.querySelector('#cancel').addEventListener('click', () => detail(bill.id));
    document.querySelector('#create').addEventListener('click', async () => {
      const amount = readAmount(document.querySelector('#pay-amount').value);
      if (Number.isNaN(amount) || amount <= 0) { toast('Enter the amount to pay.', true); return; }
      try {
        const request = await api('/requests', {
          kind: 'payment', payableId: bill.id, dateRequested: document.querySelector('#pay-date').value,
          requestedBy: ctx.auth.user.fullName, payee: bill.supplier, purpose: document.querySelector('#pay-purpose').value.trim(),
          finalApprover: document.querySelector('#pay-approver').value,
          lines: [{ particulars: bill.description || `${bill.supplier} - ${bill.invoiceNumber || bill.number}`, quantity: 1, unitAmount: amount, categoryId: bill.categoryId }],
        });
        closeDialog();
        toast(`${request.number} created as a draft for ${bill.number}. Submit it from Payment Requests.`);
        await refresh({ silent: true });
        setPage('payment');
      } catch (error) { fail(error); }
    });
  }

  return { render, detail };
}
