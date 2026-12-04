// One renderer for every report: the server returns { title, columns, rows, totals } and the
// same shape downloads as CSV, so adding a report needs no change here.
export function createReportsView(ctx) {
  const { api, esc, money, fail } = ctx;
  let host = null, current = 'payment-register', filters = { from: '', to: '', kind: '', status: '', categoryId: '', requester: '', period: 'month', currency: 'PHP' };
  const TOTAL_LABELS = { count: 'Rows', asOf: 'As of', beginning: 'Beginning balance', replenishments: 'Replenishments', expenses: 'Expenses', otherIn: 'Returns and adjustments in', otherOut: 'Adjustments out', ending: 'Ending balance', in: 'Total in', out: 'Total out' };
  const PERIODS = [['day', 'Daily'], ['week', 'Weekly'], ['month', 'Monthly'], ['year', 'Annual']];

  const boot = () => ctx.boot;

  async function render(target) {
    host = target;
    host.innerHTML = `<div class="page-head"><div><div class="eyebrow">Reporting</div><h1>Reports</h1>
        <p class="muted">Filter, review on screen, then print or export to CSV.</p></div>
      <div class="actions"><button id="print">Print</button><button class="primary" id="export">Export CSV</button></div></div>
      <section class="panel">
        <div class="toolbar">
          <label>Report<select id="report">${boot().reports.map(report => `<option value="${report.id}"${report.id === current ? ' selected' : ''}>${esc(report.title)}</option>`).join('')}</select></label>
          <label data-requests-only>Module<select id="f-kind"><option value="">Both modules</option>
            ${boot().kinds.map(item => `<option value="${item.id}"${filters.kind === item.id ? ' selected' : ''}>${esc(item.label)}</option>`).join('')}</select></label>
          <label data-requests-only>Status<select id="f-status"><option value="">All statuses</option>
            ${boot().statuses.map(status => `<option value="${status.id}"${filters.status === status.id ? ' selected' : ''}>${esc(status.label)}</option>`).join('')}</select></label>
          <label data-requests-only>Requester<input id="f-requester" value="${esc(filters.requester)}"></label>
          <label data-requests-only>Currency<select id="f-currency">${(boot().requestCurrencies || [{ code: 'PHP' }]).map(c => `<option value="${esc(c.code)}"${filters.currency === c.code ? ' selected' : ''}>${esc(c.code)}</option>`).join('')}</select></label>
          <label class="${current === 'by-period' ? '' : 'hidden'}" id="period-field">Period<select id="f-period">
            ${PERIODS.map(([id, label]) => `<option value="${id}"${filters.period === id ? ' selected' : ''}>${label}</option>`).join('')}</select></label>
          <label>From<input type="date" id="f-from" value="${esc(filters.from)}"></label>
          <label>To<input type="date" id="f-to" value="${esc(filters.to)}"></label>
          <button id="run">Run report</button>
        </div>
        <div id="result"><div class="loading">Running the report&hellip;</div></div>
      </section>`;
    host.querySelector('#report').addEventListener('change', event => {
      current = event.target.value;
      host.querySelector('#period-field').classList.toggle('hidden', current !== 'by-period');
      showFilters();
      run();
    });
    host.querySelector('#run').addEventListener('click', run);
    showFilters();
    host.querySelector('#print').addEventListener('click', () => window.print());
    host.querySelector('#export').addEventListener('click', () => window.open(`/api/reports/${current}.csv?${params()}`, '_blank', 'noopener'));
    run();
  }

  // The payables reports filter bills, not requests: the request-only filters are hidden
  // for them rather than offered and quietly ignored.
  const isPayables = () => current.startsWith('payables-');
  function showFilters() {
    host.querySelectorAll('[data-requests-only]').forEach(label => label.classList.toggle('hidden', isPayables()));
  }
  function params() {
    for (const key of Object.keys(filters)) filters[key] = host.querySelector(`#f-${key}`)?.value || '';
    const search = new URLSearchParams();
    const skip = new Set([...(current === 'by-period' ? [] : ['period']), ...(isPayables() ? ['kind', 'status', 'requester', 'currency'] : [])]);
    for (const [key, value] of Object.entries(filters)) if (value && !skip.has(key)) search.set(key, value);
    return search;
  }

  async function run() {
    const result = host.querySelector('#result');
    result.innerHTML = '<div class="loading">Running the report&hellip;</div>';
    let report;
    try { report = await api(`/reports/${current}?${params()}`); } catch (error) { fail(error); result.innerHTML = '<div class="empty">The report could not be run.</div>'; return; }
    // A request report covers one currency; anything but pesos is shown with its code.
    const inCurrency = value => (!report.currency || report.currency === 'PHP' ? money(value)
      : `${report.currency} ${new Intl.NumberFormat('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Number(value) || 0)}`);
    const cell = (row, column) => (column.money ? inCurrency(row[column.key]) : esc(row[column.key] ?? ''));
    result.innerHTML = `<div class="panel-head"><div><h2>${esc(report.title)}</h2>
        <p>${report.rows.length} row${report.rows.length === 1 ? '' : 's'} &middot; generated ${esc(new Date(report.generatedAt).toLocaleString('en-PH', { timeZone: 'Asia/Manila' }))}</p></div>
        <div>${Object.entries(report.totals).map(([key, value]) => `<span class="badge">${esc(TOTAL_LABELS[key] || report.columns.find(column => column.key === key)?.label || key)}: ${typeof value === 'number' && key !== 'count' ? inCurrency(value) : esc(value)}</span>`).join(' ')}</div></div>
      <div class="scroll">${report.rows.length ? `<table><thead><tr>${report.columns.map(column => `<th class="${column.money ? 'right' : ''}">${esc(column.label)}</th>`).join('')}</tr></thead>
        <tbody>${report.rows.map(row => `<tr>${report.columns.map(column => `<td class="${column.money ? 'right' : ''}">${cell(row, column)}</td>`).join('')}</tr>`).join('')}</tbody></table>`
      : '<div class="empty"><strong>Nothing to report</strong>No transactions match the filters you selected.</div>'}</div>`;
  }

  return { render };
}
