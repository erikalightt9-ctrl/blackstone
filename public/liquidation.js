// Liquidation on a request's detail page: what the money released was spent on, each expense
// with its receipt, the unused amount and its return, and the Releaser's review.
export function createLiquidation(ctx, { reopen, afterChange }) {
  const { api, esc, money, amountField, readAmount, today, stamp, badge, toast, fail, openDialog } = ctx;
  const STATUS_CLASS = { open: 'approved', submitted: 'submitted', returned: 'rejected', liquidated: 'paid' };

  const encode = async file => {
    const buffer = new Uint8Array(await file.arrayBuffer());
    let binary = '';
    for (const byte of buffer) binary += String.fromCharCode(byte);
    return { name: file.name, mime: file.type || 'application/pdf', content: btoa(binary) };
  };

  function section(request) {
    const l = request.liquidation;
    if (!l) return '';
    const back = request.kind === 'petty_cash' ? 'returned to the fund' : 'refunded';
    return `<h3 class="section-gap">Liquidation</h3>
      ${l.status === 'returned' && l.reviewed ? `<div class="notice stop">Returned for correction by ${esc(l.reviewed.by)} on ${esc(stamp(l.reviewed.at))}: ${esc(l.reviewed.remarks)}</div>` : ''}
      <dl class="detail-grid">
        <div><dt>Status</dt><dd>${badge(STATUS_CLASS[l.status], l.statusLabel)}</dd></div>
        <div><dt>Approved amount</dt><dd>${money(l.approved)}</dd></div>
        <div><dt>Amount released</dt><dd>${money(l.released)}</dd></div>
        <div><dt>Expenses with receipts</dt><dd>${money(l.spent)}</dd></div>
        <div><dt>Unused amount</dt><dd>${money(l.unused)}</dd></div>
        <div><dt>Actually ${back}</dt><dd>${money(l.returned)}</dd></div>
        <div><dt>Remaining to account for</dt><dd><strong>${money(l.remaining)}</strong></dd></div>
        <div><dt>Tally</dt><dd>${l.tallies ? '<strong class="ok-text">Tallies</strong>' : `<strong class="stop-text">Does not tally (${money(l.remaining)})</strong>`}</dd></div>
        ${l.report ? `<div><dt>Liquidation report</dt><dd><a href="/api/documents/${l.report.id}/content?view=1" target="_blank" rel="noopener">${esc(l.report.name)}</a></dd></div>` : ''}
        ${l.originals ? `<div><dt>Original receipts</dt><dd>Received by ${esc(l.originals.by)}<small>${esc(stamp(l.originals.at))}</small></dd></div>` : ''}
        ${l.submitted ? `<div><dt>Submitted</dt><dd>${esc(l.submitted.by)}<small>${esc(stamp(l.submitted.at))}</small></dd></div>` : ''}
        ${l.status === 'liquidated' && l.reviewed ? `<div><dt>Verified</dt><dd>${esc(l.reviewed.by)}<small>${esc(stamp(l.reviewed.at))}${l.reviewed.remarks ? ` &mdash; ${esc(l.reviewed.remarks)}` : ''}</small></dd></div>` : ''}
      </dl>
      ${l.expenses.length ? `<table><thead><tr><th>Date</th><th>Expense</th><th>Receipt</th><th>Recorded by</th><th class="right">Amount</th></tr></thead><tbody>
        ${l.expenses.map(e => `<tr${e.removed ? ' class="muted"' : ''}><td>${esc(e.expenseDate)}</td>
          <td>${e.removed ? `<s>${esc(e.description)}</s><small>Removed by ${esc(e.removed.by)}, ${esc(stamp(e.removed.at))}</small>` : esc(e.description)}</td>
          <td><a href="/api/documents/${e.receiptId}/content?view=1" target="_blank" rel="noopener">${esc(e.receiptName || 'Open')}</a></td>
          <td>${esc(e.recordedBy)}<small>${esc(stamp(e.recordedAt))}</small></td>
          <td class="right">${e.removed ? `<s>${money(e.amount)}</s>` : money(e.amount)}${l.canEdit && !e.removed ? ` <button class="small" data-remove-expense="${e.id}">Remove</button>` : ''}</td></tr>`).join('')}
        </tbody></table>` : '<p class="muted small-text">No expenses recorded yet.</p>'}
      ${l.canEdit ? `<p class="muted small-text">Add each expense with its receipt, then submit with your liquidation report. Unused money is handed back to the Releaser, who records the return${request.kind === 'petty_cash' ? ' to the fund' : ' as a refund'}.</p>
        <div class="notice">Important: hand all original receipts to the Releaser as well. Uploading copies does not replace the originals.</div>
        <div class="button-row"><button class="small" id="add-expense">Add expense</button><button class="small primary" id="submit-liquidation">Submit liquidation</button></div>` : ''}
      ${l.canReview ? `<div class="button-row"><button class="small primary" id="verify-liquidation">Verify liquidation</button><button class="small danger" id="return-liquidation">Return for correction</button></div>` : ''}`;
  }

  async function send(request, action, body, message) {
    try {
      const updated = await api(`/requests/${request.id}/${action}`, body);
      toast(message(updated));
      await afterChange();
      reopen(request.id);
    } catch (error) { fail(error); }
  }

  function addExpense(request) {
    openDialog('Add expense', `<div class="notice">${esc(request.number)}: ${money(request.liquidation.released - request.liquidation.spent)} is left to account for. Attach the receipt for this expense.</div>
      <div class="form-grid"><label class="field">Date of expense<input id="expenseDate" type="date" value="${today()}"></label>
      <label class="field">Amount${amountField('amount', '')}</label>
      <label class="field full">What it was for<input id="description"></label>
      <label class="field full">Receipt<input type="file" id="receipt" accept=".pdf,image/*"></label></div>`,
    '<button id="back">Back</button><button class="primary" id="confirm">Add expense</button>', { required: ['description'] });
    document.querySelector('#back').addEventListener('click', () => reopen(request.id));
    document.querySelector('#confirm').addEventListener('click', async () => {
      const amount = readAmount(document.querySelector('#amount').value);
      if (Number.isNaN(amount)) { toast('Amount: enter the amount in figures, such as 1250.00', true); return; }
      const file = document.querySelector('#receipt').files[0];
      if (!file) { toast('Attach the receipt for this expense.', true); return; }
      if (file.size > 7_000_000) { toast('Attachments are limited to 7 MB.', true); return; }
      send(request, 'expense', {
        expenseDate: document.querySelector('#expenseDate').value, description: document.querySelector('#description').value.trim(), amount, receipt: await encode(file),
      }, () => 'Expense added.');
    });
  }

  function confirmStep(request, { title, note, button, danger, field, action, done }) {
    openDialog(title, `<div class="notice${danger ? ' stop' : ''}">${esc(note)}</div>${field ? `<div class="form-grid"><label class="field full">${esc(field)}<textarea id="remarks"></textarea></label></div>` : ''}`,
      `<button id="back">Back</button><button class="${danger ? 'danger' : 'primary'}" id="confirm">${esc(button)}</button>`, { required: danger ? ['remarks'] : [] });
    document.querySelector('#back').addEventListener('click', () => reopen(request.id));
    document.querySelector('#confirm').addEventListener('click', () => send(request, action, field ? { remarks: document.querySelector('#remarks').value.trim() } : {}, done));
  }

  // Submitting: the liquidation report is attached, and the originals reminder repeated.
  function submitDialog(request) {
    const l = request.liquidation;
    openDialog('Submit liquidation', `<div class="notice">Expenses ${money(l.spent)} of ${money(l.released)} released. Unused: ${money(l.unused)}${l.unused ? ' - hand it back to the Releaser, who records the return' : ''}. After submitting, the expenses cannot be changed unless the Releaser returns the liquidation to you. The Releaser is notified.</div>
      <div class="notice stop">Hand all original receipts to the Releaser. Uploading copies does not replace the originals.</div>
      <div class="form-grid"><label class="field full">Liquidation report<input type="file" id="report" accept=".pdf,image/*,.xlsx,.xls,.docx,.doc"></label></div>`,
    '<button id="back">Back</button><button class="primary" id="confirm">Submit liquidation</button>');
    document.querySelector('#back').addEventListener('click', () => reopen(request.id));
    document.querySelector('#confirm').addEventListener('click', async () => {
      const file = document.querySelector('#report').files[0];
      if (!file) { toast('Attach the liquidation report.', true); return; }
      if (file.size > 7_000_000) { toast('Attachments are limited to 7 MB.', true); return; }
      send(request, 'submit-liquidation', { report: await encode(file) }, () => 'Liquidation submitted. The Releaser has been notified.');
    });
  }

  // Verifying: the figures to check, and the originals to confirm.
  function verifyDialog(request) {
    const l = request.liquidation;
    const back = request.kind === 'petty_cash' ? 'Returned to the fund' : 'Refunded';
    openDialog('Verify liquidation', `<div class="notice">Check the liquidation report and each receipt against the approved request and the money released.</div>
      <table><tbody>
        <tr><td>Approved amount</td><td class="right">${money(l.approved)}</td></tr>
        <tr><td>Amount released</td><td class="right">${money(l.released)}</td></tr>
        <tr><td>Expenses with receipts</td><td class="right">${money(l.spent)}</td></tr>
        <tr><td>${back}</td><td class="right">${money(l.returned)}</td></tr>
        <tr><td><strong>Remaining to account for</strong></td><td class="right"><strong>${money(l.remaining)}</strong></td></tr>
      </tbody></table>
      <div class="notice${l.tallies ? '' : ' stop'}">${l.tallies ? 'Everything tallies: released = expenses + returned.' : `It does not tally: ${money(l.remaining)} is not accounted for. Record the return, or send the liquidation back.`}</div>
      <div class="form-grid"><label class="field full check-field"><input type="checkbox" id="originals"> The original receipts were handed to me</label>
      <label class="field full">Remarks (optional)<textarea id="remarks"></textarea></label></div>`,
    '<button id="back">Back</button><button class="primary" id="confirm">Mark as liquidated</button>');
    document.querySelector('#back').addEventListener('click', () => reopen(request.id));
    document.querySelector('#confirm').addEventListener('click', () => {
      if (!document.querySelector('#originals').checked) { toast('Tick that the original receipts were handed to you. Ask the requester for them first.', true); return; }
      send(request, 'verify-liquidation', { remarks: document.querySelector('#remarks').value.trim(), originalsReceived: true }, updated => `${updated.number}: Liquidated.`);
    });
  }

  function bind(request) {
    const l = request.liquidation;
    if (!l) return;
    document.querySelector('#add-expense')?.addEventListener('click', () => addExpense(request));
    document.querySelectorAll('[data-remove-expense]').forEach(button => button.addEventListener('click', () =>
      send(request, 'remove-expense', { expenseId: button.dataset.removeExpense }, () => 'Expense removed. It stays on file, struck out.')));
    document.querySelector('#submit-liquidation')?.addEventListener('click', () => submitDialog(request));
    document.querySelector('#verify-liquidation')?.addEventListener('click', () => verifyDialog(request));
    document.querySelector('#return-liquidation')?.addEventListener('click', () => confirmStep(request, {
      title: 'Return for correction', button: 'Return to requester', action: 'return-liquidation', field: 'What needs correcting', danger: true,
      note: 'The requester will be able to correct the expenses and submit again.',
      done: () => 'Liquidation returned to the requester.',
    }));
  }

  return { section, bind };
}
