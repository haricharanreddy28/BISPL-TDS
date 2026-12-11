// BARG TDS Manager operator console. Plain JavaScript; every request goes through the same API as any other client.
(() => {
  const $ = (s) => document.querySelector(s);
  let csrf = null;
  let companies = [];
  let state = { companyId: null, returnId: null, deductees: [], transactions: [], challans: [] };

  const rupees = (p) => (p / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  async function api(method, path, body, raw) {
    const opts = { method, headers: {}, credentials: 'same-origin' };
    if (method !== 'GET') opts.headers['x-csrf-token'] = csrf || '';
    if (body !== undefined && !raw) { opts.headers['content-type'] = 'application/json'; opts.body = JSON.stringify(body); }
    if (raw) { opts.headers['content-type'] = 'text/csv'; opts.body = raw; }
    const res = await fetch('/api' + path, opts);
    const ct = res.headers.get('content-type') || '';
    const data = ct.includes('json') ? await res.json() : await res.blob();
    if (!res.ok) { const e = new Error((data && data.error) || `Request failed (${res.status})`); e.status = res.status; e.data = data; throw e; }
    return data;
  }

  function show(view) {
    $('#login-view').hidden = view !== 'login';
    $('#app-view').hidden = view !== 'app';
    $('#logout').hidden = view !== 'app';
  }

  async function boot() {
    try {
      const me = await api('GET', '/auth/me');
      csrf = me.csrfToken;
      $('#who').textContent = me.user.fullName;
      show('app');
      companies = await api('GET', '/companies');
      $('#company').innerHTML = companies.map((c) => `<option value="${c.id}">${c.name} (${c.role})</option>`).join('');
      if (!companies.length) { $('#dashboard').innerHTML = '<p class="note">No companies are assigned to your account.</p>'; return; }
      state.companyId = $('#company').value;
      await refresh();
    } catch (e) {
      show('login');
    }
  }

  async function refresh() {
    const c = state.companyId;
    const fy = $('#fy').value;
    const q = $('#quarter').value;
    $('#txn-period').textContent = `${fy} Q${q}`;
    const [dash, deductees, txns, challans] = await Promise.all([
      api('GET', `/companies/${c}/dashboard?fy=${fy}&quarter=${q}&form=26Q`),
      api('GET', `/companies/${c}/deductees`),
      api('GET', `/companies/${c}/transactions?fy=${fy}&quarter=${q}`),
      api('GET', `/companies/${c}/challans`),
    ]);
    state.deductees = deductees; state.transactions = txns; state.challans = challans;
    const t = dash.totals;
    const cards = [
      ['Total TDS deducted', rupees(t.tdsDeductedPaise)], ['Total TDS deposited (allocated)', rupees(t.tdsDepositedPaise)],
      ['Vendor payments', rupees(t.vendorPaymentsPaise)], ['Deductees', t.deducteesCount], ['Challans', t.challansCount],
      ['Pending tax payments', rupees(t.pendingTaxPaise)], ['Unallocated challan balance', rupees(t.unallocatedChallanPaise)],
      ['Interest (challans)', rupees(t.interestPaise)], ['Late fee (challans)', rupees(t.lateFeePaise)],
    ];
    $('#dashboard').innerHTML = cards.map(([k, v]) => `<div class="card"><small>${k}</small><b>${v}</b></div>`).join('');
    $('#deductees').innerHTML = '<tr><th>Name</th><th>PAN</th><th>Type</th></tr>' + deductees.map((d) =>
      `<tr><td>${esc(d.name)}</td><td>${d.panMasked || '<span class="note">not available (206AA)</span>'}</td><td>${d.deducteeType}</td></tr>`).join('');
    $('select[name=deducteeId]').innerHTML = deductees.map((d) => `<option value="${d.id}">${esc(d.name)}</option>`).join('');
    $('#transactions').innerHTML = '<tr><th>Deduction date</th><th>Deductee</th><th>Section</th><th class="num">Gross</th><th class="num">Rate</th><th class="num">TDS</th><th class="num">Deposited</th></tr>' +
      txns.map((x) => `<tr><td>${x.deductionDate}</td><td>${esc(x.deducteeName)}</td><td>${x.section}</td><td class="num">${rupees(x.grossPaise)}</td><td class="num">${(x.rateBp / 100).toFixed(2)}%</td><td class="num">${rupees(x.tdsPaise)}</td><td class="num">${rupees(x.depositedPaise)}</td></tr>`).join('');
    $('#challans').innerHTML = '<tr><th>BSR</th><th>Serial</th><th>Deposit date</th><th class="num">Total</th><th class="num">Allocated</th><th class="num">Available</th></tr>' +
      challans.map((ch) => `<tr><td>${ch.bsrCode}</td><td>${esc(ch.serialNo)}</td><td>${ch.depositDate}</td><td class="num">${rupees(ch.totalPaise)}</td><td class="num">${rupees(ch.allocatedPaise)}</td><td class="num">${rupees(ch.availablePaise)}</td></tr>`).join('');
    $('select[name=challanId]').innerHTML = challans.map((ch) => `<option value="${ch.id}">${ch.bsrCode}/${esc(ch.serialNo)} (${rupees(ch.availablePaise)} free)</option>`).join('');
    $('select[name=transactionId]').innerHTML = txns.map((x) => `<option value="${x.id}">${esc(x.deducteeName)} ${x.section} TDS ${rupees(x.tdsPaise)} (${rupees(x.totalTaxPaise - x.depositedPaise)} open)</option>`).join('');
  }

  function esc(s) { return String(s ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch])); }
  const out = (x) => { $('#return-out').textContent = typeof x === 'string' ? x : JSON.stringify(x, null, 2); };
  const formData = (f) => Object.fromEntries(new FormData(f).entries());
  const rupeesInput = (v) => (v === '' || v === undefined ? undefined : v);

  async function ensureReturn() {
    const r = await api('POST', `/companies/${state.companyId}/returns`, { financialYear: $('#fy').value, quarter: Number($('#quarter').value), form: '26Q', statementType: 'regular' });
    state.returnId = r.id;
    return r;
  }

  $('#login-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    $('#login-err').textContent = '';
    try {
      const d = await api('POST', '/auth/login', formData(ev.target));
      csrf = d.csrfToken; $('#who').textContent = d.user.fullName; show('app');
      await boot();
    } catch (e) { $('#login-err').textContent = e.message; }
  });
  $('#logout').addEventListener('click', async () => { await api('POST', '/auth/logout').catch(() => {}); csrf = null; show('login'); });
  $('#company').addEventListener('change', (e) => { state.companyId = e.target.value; refresh().catch((err) => out(err.message)); });
  ['#fy', '#quarter'].forEach((s) => $(s).addEventListener('change', () => refresh().catch((err) => out(err.message))));

  $('#company-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    // Empty optional inputs are left out, so the server stores only what was entered.
    const b = Object.fromEntries(Object.entries(formData(ev.target)).filter(([, v]) => v !== ''));
    try {
      const created = await api('POST', '/companies', b);
      ev.target.reset();
      companies = await api('GET', '/companies');
      $('#company').innerHTML = companies.map((c) => `<option value="${c.id}">${c.name} (${c.role})</option>`).join('');
      $('#company').value = created.id;
      state.companyId = created.id;
      await refresh();
    } catch (e) { alert(e.message); }
  });

  $('#ded-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const b = formData(ev.target);
    try { await api('POST', `/companies/${state.companyId}/deductees`, { ...b, pan: b.pan || null }); ev.target.reset(); await refresh(); }
    catch (e) { alert(e.message); }
  });

  $('#btn-preview').addEventListener('click', async () => {
    const f = $('#txn-form');
    const b = { ...formData(f), gstExcluded: f.gstExcluded.checked };
    try {
      const p = await api('POST', `/companies/${state.companyId}/transactions/preview`, b);
      $('#preview').textContent = p.applicable ? `TDS Rs ${rupees(p.tdsPaise)} at ${(p.rateBp / 100).toFixed(2)}% on Rs ${rupees(p.taxablePaise)}. ${p.basis}. Rule ${p.ruleVersion} (${p.ruleStatus}).` : `Not deductible: ${p.basis}`;
      if (p.warnings.length) $('#preview').textContent += ' ' + p.warnings.join('; ');
    } catch (e) { $('#preview').textContent = e.message; }
  });

  $('#txn-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const f = ev.target;
    const b = { ...formData(f), gstExcluded: f.gstExcluded.checked, gstAmount: rupeesInput(f.gstAmount.value) };
    try { await api('POST', `/companies/${state.companyId}/transactions`, b); f.reset(); $('#preview').textContent = ''; await refresh(); }
    catch (e) { $('#preview').textContent = e.message; }
  });

  $('#challan-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const b = formData(ev.target);
    try { await api('POST', `/companies/${state.companyId}/challans`, b); ev.target.reset(); await refresh(); }
    catch (e) { alert(e.message); }
  });

  $('#alloc-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const b = formData(ev.target);
    $('#alloc-err').textContent = '';
    try { await api('POST', `/companies/${state.companyId}/challans/${b.challanId}/allocations`, { transactionId: b.transactionId, amount: b.amount }); ev.target.reset(); await refresh(); }
    catch (e) { $('#alloc-err').textContent = e.message; }
  });

  $('#btn-create-return').addEventListener('click', async () => { try { out(await ensureReturn()); } catch (e) { out(e.message); } });
  $('#btn-validate').addEventListener('click', async () => {
    try { await ensureReturn(); out(await api('POST', `/companies/${state.companyId}/returns/${state.returnId}/validate`)); } catch (e) { out(e.message); }
  });
  $('#btn-fvu').addEventListener('click', async () => {
    try { await ensureReturn(); out(await api('POST', `/companies/${state.companyId}/returns/${state.returnId}/fvu`)); }
    catch (e) { out({ blocked_or_failed: e.message, details: e.data }); }
  });
  $('#btn-zip').addEventListener('click', async () => {
    try {
      await ensureReturn();
      const pkg = await api('POST', `/companies/${state.companyId}/returns/${state.returnId}/zip`);
      out(pkg);
      const res = await fetch(`/api/companies/${state.companyId}/packages/${pkg.id}/download`, { credentials: 'same-origin' });
      const blob = await res.blob();
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = pkg.zipName; a.click();
    } catch (e) { out({ error: e.message, details: e.data }); }
  });

  boot();
})();
