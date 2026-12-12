'use strict';
// Policy check queue. An insurance agency has policies that were issued and still have not been checked against what was quoted.
// This ranks the unchecked ones by how long the client has been exposed and how much is at stake, and shows where checks keep finding
// problems. Dates are compared with today. Every number comes from the uploaded export; nothing here is an estimate.
const MS = 864e5;
// How much a miss on this kind of policy tends to matter. A fixed table, shown to the reader, not learned.
const LINES = {
  gl: { label: 'General liability', w: 1.0 }, prop: { label: 'Property', w: 1.2 }, wc: { label: 'Workers comp', w: 1.1 }, auto: { label: 'Commercial auto', w: 1.1 },
  umb: { label: 'Umbrella or excess', w: 1.4 }, cyber: { label: 'Cyber', w: 1.5 }, pl: { label: 'Professional liability', w: 1.5 }, bop: { label: 'Business owners', w: 1.0 }, other: { label: 'Other', w: 1.0 },
};
const TIERS = {
  overdue: { rank: 0, label: 'In force 30+ days, unchecked', short: 'Overdue' },
  inforce: { rank: 1, label: 'In force, unchecked', short: 'In force' },
  soon: { rank: 2, label: 'Starts in the next 14 days', short: 'Starting soon' },
  later: { rank: 3, label: 'Starts later', short: 'Later' },
};
const OVERDUE_DAYS = 30, SOON_DAYS = 14, MIN_N = 5;
const money = n => '$' + Math.round(n).toLocaleString('en-US');
const dnum = s => { const m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})$/); return m ? Math.floor(Date.UTC(+m[1], +m[2] - 1, +m[3]) / MS) : null; };
const dstr = n => new Date(n * MS).toISOString().slice(0, 10);
function lineOf(t) {
  t = String(t || '').toLowerCase();
  return /umbrella|excess|\bumb\b/.test(t) ? 'umb' : /cyber/.test(t) ? 'cyber' : /professional|e&o|errors|\bpl\b/.test(t) ? 'pl' : /workers|\bwc\b|comp/.test(t) ? 'wc' : /auto|vehicle|fleet/.test(t) ? 'auto' : /bop|business owner/.test(t) ? 'bop' : /property|building|inland|marine|\bprop\b/.test(t) ? 'prop' : /general liab|\bgl\b|cgl|liability/.test(t) ? 'gl' : 'other';
}
function splitCSV(text) {
  text = String(text || '').replace(/^﻿/, ''); const first = text.split(/\r?\n/)[0] || '';
  const cnt = c => (first.match(new RegExp(c === '\t' ? '\t' : '\\' + c, 'g')) || []).length; const d = [',', '\t', ';'].sort((a, b) => cnt(b) - cnt(a))[0];
  const rows = []; let row = [], cur = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true; else if (c === d) { row.push(cur); cur = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cur); cur = ''; if (row.some(x => x.trim() !== '')) rows.push(row); row = []; if (rows.length > 60001) break; }
    else cur += c;
  }
  row.push(cur); if (row.some(x => x.trim() !== '')) rows.push(row); return rows;
}
function parseDate(v) {
  v = String(v == null ? '' : v).trim(); if (!v) return '';
  let y, m, d, a;
  if ((a = v.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/))) { y = +a[1]; m = +a[2]; d = +a[3]; }
  else if ((a = v.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4}|\d{2})/))) { m = +a[1]; d = +a[2]; y = +a[3]; if (y < 100) y += 2000; }
  else return '';
  const x = new Date(Date.UTC(y, m - 1, d)); if (x.getUTCFullYear() !== y || x.getUTCMonth() !== m - 1 || x.getUTCDate() !== d) return '';
  return x.toISOString().slice(0, 10);
}
const SYN = {
  id: ['policy', 'policynumber', 'policyno', 'policynum', 'policyid', 'pol', 'number'],
  insured: ['insured', 'client', 'account', 'customer', 'namedinsured', 'accountname', 'insuredname'],
  carrier: ['carrier', 'company', 'insurer', 'underwriter', 'writingcompany', 'carriername'],
  line: ['line', 'lineofbusiness', 'lob', 'coverage', 'policytype', 'type', 'product', 'coveragetype'],
  eff: ['effective', 'effectivedate', 'effdate', 'inception', 'start', 'startdate', 'policystart', 'inceptiondate'],
  prem: ['premium', 'totalpremium', 'annualpremium', 'writtenpremium', 'prem'],
  status: ['status', 'checkstatus', 'reviewstatus', 'policycheckstatus', 'state'],
  checked: ['checked', 'checkeddate', 'datechecked', 'reviewdate', 'reviewed', 'revieweddate', 'completeddate', 'checkdate'],
  reviewer: ['reviewer', 'checker', 'assignedto', 'owner', 'accountmanager', 'am', 'csr', 'assignee'],
  issues: ['issues', 'issuesfound', 'errors', 'discrepancies', 'findings', 'issuecount'],
};
const LOOSE = { id: ['policy'], insured: ['insured', 'client', 'account'], carrier: ['carrier', 'insurer'], line: ['lineof', 'lob', 'coveragetype', 'policytype'], eff: ['effective', 'inception'], prem: ['premium'], status: ['status'], checked: ['checked', 'reviewdate'], reviewer: ['reviewer', 'assigned', 'checker'], issues: ['issue', 'discrep', 'error', 'finding'] };
function mapColumns(header) {
  const keys = header.map(h => String(h).toLowerCase().replace(/[^a-z0-9]/g, '')), used = new Set(), c = {};
  Object.keys(SYN).forEach(f => { const i = keys.findIndex((k, j) => !used.has(j) && SYN[f].includes(k)); if (i >= 0) { c[f] = i; used.add(i); } });
  Object.keys(LOOSE).forEach(f => { if (c[f] != null) return; const i = keys.findIndex((k, j) => !used.has(j) && k && LOOSE[f].some(w => k.includes(w))); if (i >= 0) { c[f] = i; used.add(i); } });
  return c;
}
const DONE = /^(checked|reviewed|complete|completed|done|verified|ok|passed|clear|closed)/i, PENDING = /^(unchecked|pending|new|open|todo|to do|not checked|queued|waiting|)$/i, FOUND = /issue|error|discrep|correct|mismatch|fail|flag/i;
function parsePolicies(csv) {
  const rows = splitCSV(csv); if (rows.length < 2) return { error: 'The file needs a header row and at least one policy.' };
  const header = rows[0].map(h => h.trim()), c = mapColumns(header);
  const miss = [['id', 'a policy number column'], ['eff', 'an effective date column']].filter(x => c[x[0]] == null).map(x => x[1]);
  if (miss.length) return { error: 'Missing ' + miss.join(' and ') + '. Found: ' + header.filter(Boolean).slice(0, 14).join(', ') + '.' };
  const pols = [], seen = new Set(); let skipped = 0, badDate = 0;
  rows.slice(1, 50001).forEach(r => {
    const g = f => c[f] == null ? '' : String(r[c[f]] == null ? '' : r[c[f]]).trim();
    const id = g('id'), eff = parseDate(g('eff'));
    if (!id) { skipped++; return; } if (!eff) { badDate++; skipped++; return; } if (seen.has(id)) { skipped++; return; } seen.add(id);
    const checkedOn = parseDate(g('checked')), st = g('status'), iss = g('issues'), issueN = /^\d+$/.test(iss) ? +iss : (FOUND.test(iss) ? 1 : 0);
    const checked = !!checkedOn || (DONE.test(st) && !PENDING.test(st)) || FOUND.test(st) || issueN > 0;
    const prem = parseFloat(g('prem').replace(/[^0-9.\-]/g, '')) || 0, ln = lineOf(g('line'));
    pols.push({ id, insured: g('insured') || '(no name)', carrier: g('carrier') || 'Unknown carrier', line: ln, lineText: g('line'), eff, prem: Math.max(0, Math.round(prem)), checked, checkedOn, found: checked && (issueN > 0 || FOUND.test(st)), reviewer: g('reviewer') });
  });
  if (!pols.length) return { error: 'No policies could be read. Dates should look like 2026-12-01 or 12/1/2026.' };
  const mapping = {}; Object.keys(c).forEach(f => { mapping[f] = header[c[f]]; });
  return { policies: pols, skipped, badDate, mapping, labels: { id: 'policy number', insured: 'insured', carrier: 'carrier', line: 'line', eff: 'effective date', prem: 'premium', status: 'status', checked: 'date checked', reviewer: 'reviewer', issues: 'issues found' } };
}
function median(a) { const s = a.slice().sort((x, y) => x - y), m = s.length >> 1; return s.length ? (s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) : null; }
function analyze(pols, today) {
  const t = dnum(today), unchecked = [], done = [];
  pols.forEach(p => { (p.checked ? done : unchecked).push(p); });
  // Where checks have found problems: carrier plus line when there are at least MIN_N checked policies, otherwise the carrier alone.
  const grp = (keyf, list) => { const m = {}; list.forEach(p => { const k = keyf(p); (m[k] = m[k] || { n: 0, f: 0 }); m[k].n++; if (p.found) m[k].f++; }); return m; };
  const byCL = grp(p => p.carrier + '|' + p.line, done), byC = grp(p => p.carrier, done);
  const rateFor = p => { const a = byCL[p.carrier + '|' + p.line]; if (a && a.n >= MIN_N) return { rate: a.f / a.n, n: a.n, basis: 'carrier and line' }; const b = byC[p.carrier]; if (b && b.n >= MIN_N) return { rate: b.f / b.n, n: b.n, basis: 'carrier' }; return { rate: 0, n: 0, basis: '' }; };
  const queue = unchecked.map(p => {
    const e = dnum(p.eff), inForce = Math.max(0, t - e), until = Math.max(0, e - t), L = LINES[p.line] || LINES.other, hs = rateFor(p);
    const tier = e > t ? (until <= SOON_DAYS ? 'soon' : 'later') : (inForce >= OVERDUE_DAYS ? 'overdue' : 'inforce');
    const base = L.w * (p.prem / 1000 + 1) * (e <= t ? 1 + Math.min(inForce, 180) / 30 : 0.5), score = Math.round(base * (1 + hs.rate) * 10) / 10;
    return { id: p.id, insured: p.insured, carrier: p.carrier, line: p.line, lineLabel: L.label, eff: p.eff, prem: p.prem, tier, inForce: e <= t ? inForce : 0, until: e > t ? until : 0, reviewer: p.reviewer, score, hotRate: Math.round(hs.rate * 100), hotN: hs.n, hotBasis: hs.basis };
  }).sort((a, b) => TIERS[a.tier].rank - TIERS[b.tier].rank || b.score - a.score || a.id.localeCompare(b.id));
  const tiers = {}; Object.keys(TIERS).forEach(k => { tiers[k] = { n: 0, prem: 0 }; }); queue.forEach(q => { tiers[q.tier].n++; tiers[q.tier].prem += q.prem; });
  const hotCL = Object.keys(byCL).map(k => { const [carrier, line] = k.split('|'), v = byCL[k]; return { carrier, line, lineLabel: LINES[line].label, n: v.n, found: v.f, rate: Math.round(v.f / v.n * 100), waiting: queue.filter(q => q.carrier === carrier && q.line === line).length }; });
  const hotC = Object.keys(byC).map(k => { const v = byC[k]; return { carrier: k, line: 'all', lineLabel: 'All lines', n: v.n, found: v.f, rate: Math.round(v.f / v.n * 100), waiting: queue.filter(q => q.carrier === k).length }; });
  const hot = hotCL.concat(hotC).filter(h => h.n >= MIN_N && h.found > 0).sort((a, b) => b.rate - a.rate || b.n - a.n).slice(0, 6);
  const turn = done.filter(p => p.checkedOn && dnum(p.checkedOn) != null).map(p => dnum(p.checkedOn) - dnum(p.eff)).filter(x => x >= 0);
  const load = {}; queue.forEach(q => { if (q.reviewer) load[q.reviewer] = (load[q.reviewer] || 0) + 1; });
  const reviewers = Object.keys(load).map(n => ({ name: n, open: load[n] })).sort((a, b) => b.open - a.open);
  const exposed = queue.filter(q => q.tier === 'overdue' || q.tier === 'inforce');
  return { today, total: pols.length, checked: done.length, unchecked: queue.length, queue, tiers, hot, reviewers, unassigned: queue.filter(q => !q.reviewer).length,
    exposedPrem: exposed.reduce((s, q) => s + q.prem, 0), exposedN: exposed.length, medianDays: median(turn), foundTotal: done.filter(p => p.found).length };
}
// Spreads the first policies in the queue across the reviewers named in the file, fewest open first. Done by the server, not the model.
function assign(queue, reviewers, limit) {
  const names = reviewers.map(r => r.name); if (names.length < 2) return {}; const load = {}; reviewers.forEach(r => { load[r.name] = r.open; }); const out = {};
  queue.slice(0, limit).forEach(q => { if (q.reviewer) { out[q.id] = q.reviewer; return; } const n = names.slice().sort((a, b) => load[a] - load[b] || a.localeCompare(b))[0]; out[q.id] = n; load[n]++; });
  return out;
}
const why = q => (q.tier === 'overdue' || q.tier === 'inforce' ? 'In force ' + q.inForce + ' day' + (q.inForce === 1 ? '' : 's') + ' with no check' : 'Starts in ' + q.until + ' day' + (q.until === 1 ? '' : 's')) + ', ' + money(q.prem) + ' premium, ' + q.lineLabel.toLowerCase() + (q.hotRate ? '. Past checks on ' + q.carrier + ' found problems on ' + q.hotRate + '% of ' + q.hotN + ' checks' : '');
function makeSample(today) {
  const T = dnum(today || '2026-12-11'); let s = 20261211; const R = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; }, pick = a => a[Math.floor(R() * a.length)];
  const carriers = ['Keystone Mutual', 'Harborline', 'Summit Specialty', 'Pioneer Casualty', 'Northgate'], lines = ['General liability', 'Property', 'Workers comp', 'Commercial auto', 'Umbrella', 'Cyber', 'Business owners'];
  const names = ['Alder Street Bakery', 'Brightwater Dental', 'Coastline Plumbing', 'Dunmore Logistics', 'Evergreen Pediatrics', 'Foxglove Studios', 'Granite Peak Builders', 'Halsey Auto Body', 'Ironwood Fitness', 'Juniper Pharmacy', 'Kestrel Roofing', 'Lakeview Hotel', 'Maple Court Apartments', 'Northfield Farms', 'Orchard Tech', 'Pinecrest Veterinary', 'Quarry Road Cafe', 'Redfern Printing', 'Sable Law Group', 'Tidewater Marine'];
  const rows = [['Policy Number', 'Insured', 'Carrier', 'Line of business', 'Effective', 'Premium', 'Status', 'Date checked', 'Reviewer', 'Issues found']], rev = ['Dana', 'Marcus', 'Priya'];
  for (let i = 0; i < 64; i++) {
    const carrier = pick(carriers), line = pick(lines), eff = T + Math.floor(R() * 150) - 120, prem = Math.round((2 + R() * 40) * 500), name = pick(names) + (i > 19 ? ' ' + (i % 4 + 2) : ''), id = 'POL-' + (30100 + i);
    const doneRate = eff < T - 45 ? 0.85 : eff < T ? 0.45 : 0.1; let status = 'Unchecked', cd = '', rv = '', iss = '';
    if (R() < doneRate) { const gap = 2 + Math.floor(R() * 20), ce = Math.min(T, eff + gap); status = 'Checked'; cd = dstr(ce); rv = pick(rev); const bad = (carrier === 'Keystone Mutual' && /Property|liability/.test(line)) ? 0.55 : 0.1; iss = R() < bad ? String(1 + Math.floor(R() * 3)) : '0'; if (iss !== '0') status = 'Issues found'; }
    else if (R() < 0.4) rv = pick(rev);
    rows.push([id, name, carrier, line, dstr(eff), prem, status, cd, rv, iss]);
  }
  return rows.map(r => r.map(x => /[",\n]/.test(String(x)) ? '"' + String(x).replace(/"/g, '""') + '"' : x).join(',')).join('\n') + '\n';
}
const SAMPLE_TODAY = '2026-12-11';
function prepare(body) {
  body = body || {}; let pols = body.policies, today = String(body.today || '');
  if (!Array.isArray(pols) || !pols.length) { const p = parsePolicies(makeSample(SAMPLE_TODAY)); pols = p.policies; today = SAMPLE_TODAY; }
  if (pols.length > 50000) return { error: 'More than 50,000 policies.' };
  pols = pols.map(p => ({ id: String(p.id || '').slice(0, 60), insured: String(p.insured || '').slice(0, 80), carrier: String(p.carrier || '').slice(0, 60), line: LINES[p.line] ? p.line : lineOf(p.lineText || p.line), lineText: String(p.lineText || ''), eff: parseDate(p.eff), prem: Math.max(0, Math.round(+p.prem || 0)), checked: !!p.checked, checkedOn: parseDate(p.checkedOn), found: !!p.found, reviewer: String(p.reviewer || '').slice(0, 40) })).filter(p => p.id && p.eff);
  if (!pols.length) return { error: 'No valid policies in that request.' };
  if (dnum(today) == null) today = SAMPLE_TODAY;
  return { ctx: { policies: pols, today, rules: analyze(pols, today) } };
}
module.exports = { LINES, TIERS, OVERDUE_DAYS, SOON_DAYS, MIN_N, money, dnum, dstr, parseDate, splitCSV, mapColumns, parsePolicies, analyze, assign, why, makeSample, SAMPLE_TODAY, prepare, lineOf };
