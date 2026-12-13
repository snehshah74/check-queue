'use strict';
// Adoption Radar. Reads a weekly usage export (one row per agency, team and week) and works out which agencies have stalled
// on Policy Check, what the data says about each one, and which reasons the data can and cannot support.
// Every number here comes from the export. Nothing is estimated, and nothing here decides the reason: lib/agent.js does that,
// and this file checks the agent's reason against the data.
const WEEKS_RECENT = 4;          // the last 4 weeks are "recent"
const DARK_WEEKS = 3;            // a team with no activity for the last 3 weeks has gone dark
const MIN_BASE_CHECKS = 3;       // fewer checks a week than this in the baseline is too little to call a drop

const money = n => '$' + Math.round(n).toLocaleString('en-US');
const MS = 864e5;
const dnum = s => { const m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})$/); return m ? Math.floor(Date.UTC(+m[1], +m[2] - 1, +m[3]) / MS) : null; };
const dstr = n => new Date(n * MS).toISOString().slice(0, 10);
const pct = x => Math.round(x * 100);
const r1 = x => Math.round(x * 10) / 10;
const sum = a => a.reduce((s, x) => s + x, 0);
const median = a => { const s = a.slice().sort((x, y) => x - y), m = s.length >> 1; return s.length ? (s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) : null; };

// Reasons the agent may give. "needs" says what the data must show before the server accepts that reason.
const CAUSES = {
  integration_broken: { label: 'Management system sync broken', needs: 'sync errors in at least one of the last 3 weeks', ok: s => s.syncErrLast3 > 0 },
  review_bottleneck: { label: 'Checks run but nobody reviews them', needs: 'a recent review rate under 75% that fell at least 15 points', ok: s => s.reviewRecent != null && s.reviewRecent < 0.75 && s.reviewBase != null && s.reviewBase - s.reviewRecent >= 0.15 },
  team_dropped_off: { label: 'A team stopped using it', needs: 'at least one team with no activity for 3 weeks after using it before', ok: s => s.darkTeams.length > 0 },
  never_ramped: { label: 'Never fully onboarded', needs: 'a go-live inside the window, or under 35% of seats active', ok: s => s.goLiveIdx > 0 || (s.seatUse != null && s.seatUse < 0.35) },
  volume_dip: { label: 'Fewer policies written, not lower adoption', needs: 'policies written down 25% or more while checks per policy held', ok: s => s.policyChange != null && s.policyChange <= -0.25 && s.coverageBase && s.coverageRecent >= 0.8 * s.coverageBase },
  broad_fade: { label: 'Use fading across the agency', needs: 'checks down 25% or more and checks per policy down 20% or more', ok: s => s.checkChange != null && s.checkChange <= -0.25 && s.coverageBase && s.coverageRecent <= 0.8 * s.coverageBase },
  false_alarm: { label: 'False alarm: nothing to fix', needs: 'checks per policy at least 80% of before, reviews holding, enough seats active, no sync errors in the last 3 weeks, and any quiet team replaced by a new one',
    ok: s => !s.syncErrLast3 && (s.coverageBase ? s.coverageRecent >= 0.8 * s.coverageBase : s.checkChange != null && s.checkChange > -0.2)
      && !(s.reviewRecent != null && s.reviewBase != null && s.reviewRecent < 0.75 && s.reviewBase - s.reviewRecent >= 0.15) && !(s.seatUse != null && s.seatUse < 0.35) && !(s.darkTeams.length && !s.newTeams.length) },
};
const NO_ACTION = ['volume_dip', 'false_alarm'];

// ---------- reading the export ----------
function splitCSV(text) {
  text = String(text || '').replace(/^﻿/, ''); const first = text.split(/\r?\n/)[0] || '';
  const cnt = c => (first.match(new RegExp(c === '\t' ? '\t' : '\\' + c, 'g')) || []).length; const d = [',', '\t', ';'].sort((a, b) => cnt(b) - cnt(a))[0];
  if (text.indexOf('"') < 0) return text.split(/\r?\n|\r/).slice(0, 100002).filter(l => l.trim()).map(l => l.split(d)); // fast path, no quoting
  const rows = []; let row = [], cur = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true; else if (c === d) { row.push(cur); cur = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cur); cur = ''; if (row.some(x => x.trim() !== '')) rows.push(row); row = []; if (rows.length > 100001) break; }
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
  agency: ['agency', 'agencyname', 'account', 'accountname', 'customer', 'client', 'tenant', 'org', 'organization'],
  owner: ['owner', 'accountowner', 'csm', 'customersuccessmanager', 'am', 'accountmanager', 'rep'],
  team: ['team', 'office', 'branch', 'department', 'location', 'group'],
  week: ['week', 'weekof', 'weekstart', 'weekstarting', 'date', 'period'],
  seats: ['seats', 'licensedseats', 'licenses', 'users', 'licensedusers', 'seatcount'],
  active: ['activeusers', 'active', 'usersactive', 'loggedin', 'usersloggedin', 'weeklyactiveusers', 'wau'],
  policies: ['policieswritten', 'policies', 'policycount', 'newandrenewal', 'transactions', 'policiesissued'],
  run: ['checksrun', 'checks', 'checksuploaded', 'uploaded', 'policychecks', 'checkscreated'],
  reviewed: ['checksreviewed', 'reviewed', 'reviews', 'checkscompleted', 'completed'],
  reviewers: ['reviewersactive', 'reviewers', 'activereviewers'],
  sync: ['amssync', 'sync', 'syncstatus', 'integration', 'integrationstatus', 'amsstatus'],
};
const LOOSE = { agency: ['agency'], owner: ['owner', 'csm'], team: ['team', 'office', 'branch'], week: ['week'], seats: ['seat', 'licen'], active: ['active', 'login'], policies: ['polic', 'written'], run: ['run', 'upload'], reviewed: ['review'], reviewers: ['reviewer'], sync: ['sync', 'integrat'] };
const LABELS = { agency: 'agency', owner: 'account owner', team: 'team', week: 'week', seats: 'seats', active: 'active users', policies: 'policies written', run: 'checks run', reviewed: 'checks reviewed', reviewers: 'reviewers active', sync: 'sync status' };
function mapColumns(header) {
  const keys = header.map(h => String(h).toLowerCase().replace(/[^a-z0-9]/g, '')), used = new Set(), c = {};
  // exact names first, most specific fields first so "reviewers active" is not taken as "active users"
  ['reviewers', 'reviewed', 'run', 'active', 'policies', 'seats', 'sync', 'week', 'team', 'owner', 'agency'].forEach(f => { const i = keys.findIndex((k, j) => !used.has(j) && SYN[f].includes(k)); if (i >= 0) { c[f] = i; used.add(i); } });
  ['reviewers', 'reviewed', 'run', 'active', 'policies', 'seats', 'sync', 'week', 'team', 'owner', 'agency'].forEach(f => { if (c[f] != null) return; const i = keys.findIndex((k, j) => !used.has(j) && k && LOOSE[f].some(w => k.includes(w))); if (i >= 0) { c[f] = i; used.add(i); } });
  return c;
}
const num = v => { v = v == null ? '' : String(v); if (/^\d+$/.test(v)) return +v; const n = parseFloat(v.replace(/[^0-9.\-]/g, '')); return isNaN(n) ? 0 : Math.max(0, n); };
const SYNC_BAD = /err|fail|broken|disconnect|down|expired|auth|bad/i;
function parseUsage(csv) {
  const rows = splitCSV(csv); if (rows.length < 2) return { error: 'The file needs a header row and at least one week of usage.' };
  const header = rows[0].map(h => h.trim()), c = mapColumns(header);
  const miss = [['agency', 'an agency column'], ['week', 'a week column'], ['run', 'a checks run column']].filter(x => c[x[0]] == null).map(x => x[1]);
  if (miss.length) return { error: 'Missing ' + miss.join(', ') + '. Found: ' + header.filter(Boolean).slice(0, 14).join(', ') + '.' };
  const out = [], seen = new Set(), dates = {}; let skipped = 0;
  rows.slice(1, 100001).forEach(r => {
    const g = f => c[f] == null ? '' : String(r[c[f]] == null ? '' : r[c[f]]).trim();
    const wv = g('week'), agency = g('agency').slice(0, 80), week = dates[wv] != null ? dates[wv] : (dates[wv] = parseDate(wv)), team = (g('team') || 'All').slice(0, 60);
    if (!agency || !week) { skipped++; return; }
    const k = agency + '|' + team + '|' + week; if (seen.has(k)) { skipped++; return; } seen.add(k);
    const run = Math.round(num(g('run'))), reviewed = c.reviewed == null ? run : Math.min(run, Math.round(num(g('reviewed'))));
    out.push({ agency, owner: g('owner').slice(0, 40), team, week, seats: Math.round(num(g('seats'))), active: c.active == null ? null : Math.round(num(g('active'))), policies: c.policies == null ? null : Math.round(num(g('policies'))),
      run, reviewed, reviewers: c.reviewers == null ? null : Math.round(num(g('reviewers'))), syncErr: c.sync != null && SYN_BAD_TEST(g('sync')) });
  });
  if (!out.length) return { error: 'No usage rows could be read. Weeks should look like 2026-12-07 or 12/7/2026.' };
  const mapping = {}; Object.keys(c).forEach(f => { mapping[f] = header[c[f]]; });
  return { rows: out, skipped, mapping, labels: LABELS };
}
function SYN_BAD_TEST(v) { return !!v && SYNC_BAD.test(v); }

// ---------- working out the signals ----------
function analyze(rows, today) {
  const weeks = Array.from(new Set(rows.map(r => r.week))).sort(); const W = weeks.length, wi = {}; weeks.forEach((w, i) => { wi[w] = i; });
  const recentFrom = Math.max(0, W - WEEKS_RECENT), byA = {};
  rows.forEach(r => {
    const a = byA[r.agency] || (byA[r.agency] = { name: r.agency, owner: '', teams: {} });
    if (r.owner && !a.owner) a.owner = r.owner;
    const t = a.teams[r.team] || (a.teams[r.team] = { name: r.team, seats: 0, wk: weeks.map(() => ({ run: 0, reviewed: 0, policies: null, active: null, reviewers: null, err: false })) });
    if (r.seats) t.seats = r.seats; const x = t.wk[wi[r.week]];
    x.run += r.run; x.reviewed += r.reviewed; if (r.policies != null) x.policies = (x.policies || 0) + r.policies; if (r.active != null) x.active = (x.active || 0) + r.active; if (r.reviewers != null) x.reviewers = (x.reviewers || 0) + r.reviewers; if (r.syncErr) x.err = true;
  });
  const agencies = Object.keys(byA).map(n => signals(byA[n], weeks, recentFrom));
  // Peers: agencies of a similar size (seat bucket). Used by the agent to tell "low for them" from "low for everyone".
  const bucket = s => s.seats <= 8 ? 'small' : s.seats <= 20 ? 'mid' : 'large';
  const peers = {}; agencies.forEach(a => { a.sizeBucket = bucket(a); (peers[a.sizeBucket] = peers[a.sizeBucket] || []).push(a); });
  const peerStats = {}; Object.keys(peers).forEach(b => { const L = peers[b].filter(a => a.status === 'healthy'); peerStats[b] = { agencies: peers[b].length, healthy: L.length, coverage: median(L.map(a => a.coverageRecent).filter(x => x != null)), review: median(L.map(a => a.reviewRecent).filter(x => x != null)), seatUse: median(L.map(a => a.seatUse).filter(x => x != null)) }; });
  agencies.sort((a, b) => b.priority - a.priority || a.name.localeCompare(b.name));
  agencies.forEach((a, i) => { a.id = 'A' + String(i + 1).padStart(3, '0'); });
  const flagged = agencies.filter(a => a.status !== 'healthy');
  const tot = k => weeks.map((w, i) => sum(agencies.map(a => a.series[k][i] || 0)));
  const runT = tot('run'), owners = {};
  agencies.forEach(a => { const o = a.owner || 'Unassigned'; const v = owners[o] || (owners[o] = { name: o, agencies: 0, stalled: 0, slipping: 0, seatsAtRisk: 0 }); v.agencies++; if (a.status === 'stalled') v.stalled++; if (a.status === 'slipping') v.slipping++; if (a.status !== 'healthy') v.seatsAtRisk += a.seats; });
  return {
    today: today || (weeks.length ? dstr(dnum(weeks[W - 1]) + 6) : ''), weeks, recentFrom, agencies, flagged,
    counts: { agencies: agencies.length, stalled: agencies.filter(a => a.status === 'stalled').length, slipping: agencies.filter(a => a.status === 'slipping').length, healthy: agencies.filter(a => a.status === 'healthy').length },
    seatsAtRisk: sum(flagged.map(a => a.seats)), seats: sum(agencies.map(a => a.seats)), backlog: sum(agencies.map(a => a.backlog)),
    portfolioRun: runT, portfolioChange: change(avg(runT.slice(0, recentFrom)), avg(runT.slice(recentFrom))),
    owners: Object.values(owners).sort((a, b) => (b.stalled + b.slipping) - (a.stalled + a.slipping) || a.name.localeCompare(b.name)), peerStats,
  };
}
const avg = a => a.length ? sum(a) / a.length : 0;
const change = (base, recent) => base > 0 ? (recent - base) / base : null;
function signals(a, weeks, recentFrom) {
  const W = weeks.length, teams = Object.values(a.teams);
  const col = k => weeks.map((w, i) => { const v = teams.map(t => t.wk[i][k]); return v.every(x => x == null) ? null : sum(v.map(x => x || 0)); });
  const series = { run: col('run'), reviewed: col('reviewed'), policies: col('policies'), active: col('active'), reviewers: col('reviewers'), syncErrTeams: weeks.map((w, i) => teams.filter(t => t.wk[i].err).length) };
  const goLiveIdx = series.run.findIndex(x => x > 0); // first week with any check
  const baseFrom = goLiveIdx < 0 ? 0 : goLiveIdx, baseIdx = [], recIdx = [];
  for (let i = 0; i < W; i++) { if (i >= recentFrom) recIdx.push(i); else if (i >= baseFrom) baseIdx.push(i); }
  const s = (k, idx) => sum(idx.map(i => series[k][i] || 0)), has = k => series[k].some(x => x != null);
  const runBase = baseIdx.length ? s('run', baseIdx) / baseIdx.length : null, runRecent = s('run', recIdx) / (recIdx.length || 1);
  const polBase = has('policies') && baseIdx.length ? s('policies', baseIdx) / baseIdx.length : null, polRecent = has('policies') ? s('policies', recIdx) / (recIdx.length || 1) : null;
  const revBase = baseIdx.length && s('run', baseIdx) ? s('reviewed', baseIdx) / s('run', baseIdx) : null, revRecent = s('run', recIdx) ? s('reviewed', recIdx) / s('run', recIdx) : null;
  const seats = sum(teams.map(t => t.seats)), activeRecent = has('active') ? s('active', recIdx) / (recIdx.length || 1) : null;
  let quietWeeks = 0; for (let i = W - 1; i >= 0 && !(series.run[i] > 0); i--) quietWeeks++;
  const lastIdx = (() => { for (let i = W - 1; i >= 0; i--) if (series.run[i] > 0) return i; return -1; })();
  const darkTeams = teams.filter(t => { const used = t.wk.slice(0, Math.max(0, W - DARK_WEEKS)).some(x => x.run > 0 || x.active > 0); const quiet = t.wk.slice(W - DARK_WEEKS).every(x => !x.run && !x.active); return used && quiet && W > DARK_WEEKS; }).map(t => t.name);
  const errIdx = series.syncErrTeams.map((n, i) => n > 0 ? i : -1).filter(i => i >= W - 6 && i >= 0), syncErrLast3 = errIdx.filter(i => i >= W - 3).length;
  // a team that first shows up after the first third of the window, in an agency that was already live: often a renamed or merged team
  const firstUse = t => t.wk.findIndex(x => x.run > 0 || x.active > 0);
  const newTeams = teams.filter(t => firstUse(t) >= Math.ceil(W / 3) && t.wk.slice(recentFrom).some(x => x.run > 0)).map(t => t.name);
  const backlog = sum(recIdx.map(i => (series.run[i] || 0) - (series.reviewed[i] || 0)));
  const reviewersBase = has('reviewers') && baseIdx.length ? r1(s('reviewers', baseIdx) / baseIdx.length) : null, reviewersRecent = has('reviewers') ? r1(s('reviewers', recIdx) / (recIdx.length || 1)) : null;
  const out = {
    name: a.name, owner: a.owner || 'Unassigned', seats, teams: teams.map(t => t.name), series,
    runBase: runBase == null ? null : r1(runBase), runRecent: r1(runRecent), checkChange: runBase && runBase >= MIN_BASE_CHECKS ? change(runBase, runRecent) : null,
    policyBase: polBase == null ? null : r1(polBase), policyRecent: polRecent == null ? null : r1(polRecent), policyChange: polBase ? change(polBase, polRecent) : null,
    coverageBase: polBase ? runBase / polBase : null, coverageRecent: polRecent ? runRecent / polRecent : null,
    reviewBase: revBase, reviewRecent: revRecent, backlog, reviewersBase, reviewersRecent,
    activeRecent: activeRecent == null ? null : r1(activeRecent), seatUse: activeRecent != null && seats ? activeRecent / seats : null,
    quietWeeks, lastWeek: lastIdx >= 0 ? weeks[lastIdx] : '', goLiveIdx, goLive: goLiveIdx >= 0 ? weeks[goLiveIdx] : '', darkTeams,
    syncErrWeeks: errIdx.length, syncErrLast3, firstErrWeek: errIdx.length ? weeks[errIdx[0]] : '', lastErrWeek: errIdx.length ? weeks[errIdx[errIdx.length - 1]] : '', newTeams: goLiveIdx > 0 ? [] : newTeams,
  };
  // Flags the rules raise. They say what is wrong, not why.
  const f = [];
  if (out.quietWeeks >= 2) f.push('quiet');
  if (out.checkChange != null && out.checkChange <= -0.35) f.push('checks_down');
  if (out.reviewRecent != null && out.reviewRecent < 0.7 && out.backlog >= 10) f.push('review_backlog');
  if (out.darkTeams.length) f.push('team_dark');
  if (out.seatUse != null && out.seatUse < 0.35) f.push('low_seat_use');
  if (out.syncErrWeeks) f.push('sync_errors');
  out.flags = f;
  const severe = f.includes('quiet') || (out.checkChange != null && out.checkChange <= -0.6) || (f.includes('sync_errors') && f.includes('checks_down'));
  out.status = !f.length ? 'healthy' : severe ? 'stalled' : 'slipping';
  // Priority: how bad, times how big the account is. Shown to the reader as a rank, never as money.
  out.priority = out.status === 'healthy' ? 0 : Math.round(((out.status === 'stalled' ? 3 : 1.5) + f.length * 0.5) * Math.log2(2 + seats) * 10) / 10;
  return out;
}
const FLAG_TEXT = { quiet: 'No checks for 2+ weeks', checks_down: 'Checks down', review_backlog: 'Checks not reviewed', team_dark: 'A team went quiet', low_seat_use: 'Few seats active', sync_errors: 'Sync errors' };

// The facts the agent and the page may quote. Only numbers from here may appear in a plan or a message.
function facts(a, A) {
  const wk = d => d ? new Date(dnum(d) * MS).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }) : '';
  const p = x => x == null ? null : pct(x);
  return {
    agency: a.name, id: a.id, owner: a.owner, status: a.status, flags: a.flags, seats: a.seats, teams: a.teams.length,
    checks_per_week_before: a.runBase, checks_per_week_last_4: a.runRecent, checks_change_percent: p(a.checkChange),
    policies_per_week_before: a.policyBase, policies_per_week_last_4: a.policyRecent, policies_change_percent: p(a.policyChange),
    checks_per_policy_before_percent: p(a.coverageBase), checks_per_policy_last_4_percent: p(a.coverageRecent),
    reviewed_before_percent: p(a.reviewBase), reviewed_last_4_percent: p(a.reviewRecent), unreviewed_checks_last_4: a.backlog,
    reviewers_active_before: a.reviewersBase, reviewers_active_last_4: a.reviewersRecent,
    active_users_last_4: a.activeRecent, seats_active_percent: p(a.seatUse), weeks_without_a_check: a.quietWeeks, last_week_with_a_check: wk(a.lastWeek),
    went_live: a.goLiveIdx > 0 ? wk(a.goLive) : 'before this export', teams_gone_quiet: a.darkTeams, teams_started_during_export: a.newTeams, weeks_with_sync_errors_last_6: a.syncErrWeeks, sync_errors_in_last_3_weeks: a.syncErrLast3, sync_errors_since: wk(a.firstErrWeek), last_sync_error: wk(a.lastErrWeek),
  };
}
// Numbers that may appear in text written about this agency: every number in its facts, its teams and the window,
// plus small counts (steps, weeks, people) and session lengths in minutes or hours.
function allowedNumbers(a, A) {
  const set = new Set(); const add = v => { if (v == null) return; String(v).replace(/,/g, '').match(/\d+(\.\d+)?/g)?.forEach(n => { set.add(String(+n)); set.add(String(Math.round(+n))); }); };
  const f = facts(a, A); Object.values(f).forEach(v => Array.isArray(v) ? v.forEach(add) : add(v));
  a.teams.forEach(t => { add(t); const ts = teamStats(a, A, t); if (ts) Object.values(ts).forEach(add); });
  A.weeks.forEach(w => { add(new Date(dnum(w) * MS).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })); add(w); });
  add(A.weeks.length); add(WEEKS_RECENT); return set;
}
function checkNumbers(text, a, A) {
  const ok = allowedNumbers(a, A), bad = [];
  const re = /(\d[\d,]*(?:\.\d+)?)(\s*(?:-|to)\s*\d+)?[\s-]*(%|percent|minutes?|mins?|hours?|hrs?|days?|weeks?)?/gi; let m;
  while ((m = re.exec(String(text || '')))) {
    const n = +m[1].replace(/,/g, ''), unit = (m[3] || '').toLowerCase();
    if (/^(min|hour|hr)/.test(unit)) continue;              // session lengths are the writer's to choose
    if (!unit.startsWith('%') && unit !== 'percent' && n <= 12 && Number.isInteger(n)) continue; // small counts: steps, people, weeks
    if (ok.has(String(n))) continue; bad.push(m[0].trim());
  }
  return bad;
}
function teamStats(a, A, name) {
  const t = A._raw && A._raw[a.name] && A._raw[a.name].teams[name]; if (!t) return null;
  const W = A.weeks.length, rf = A.recentFrom, base = t.wk.slice(0, rf), rec = t.wk.slice(rf);
  const av = (L, k) => L.length ? r1(sum(L.map(x => x[k] || 0)) / L.length) : null;
  return { team: name, seats: t.seats, checks_per_week_before: av(base, 'run'), checks_per_week_last_4: av(rec, 'run'), active_users_before: av(base, 'active'), active_users_last_4: av(rec, 'active'), reviewed_last_4_percent: sum(rec.map(x => x.run)) ? pct(sum(rec.map(x => x.reviewed)) / sum(rec.map(x => x.run))) : null, gone_quiet: a.darkTeams.includes(name), last_week_active: (() => { for (let i = W - 1; i >= 0; i--) if (t.wk[i].run || t.wk[i].active) return A.weeks[i]; return ''; })() };
}

// The rule-based guess at a reason, used with no model and for agencies the agent did not reach. Labelled as a guess on the page.
function guessCause(a) {
  // Deliberately simple: the first rule that fits wins, and a sync error anywhere in the last 6 weeks counts. The agent is there to do better.
  if (a.status === 'healthy') return '';
  if (a.syncErrWeeks) return 'integration_broken';
  const order = ['team_dropped_off', 'review_bottleneck', 'never_ramped', 'volume_dip', 'broad_fade', 'false_alarm'];
  return order.find(k => CAUSES[k].ok(a)) || 'unclear';
}
// A plain plan and note for each reason, filled from the data. The agent writes its own; this is the fallback.
function templatePlan(a, A, cause) {
  const f = facts(a, A), wkOf = d => d ? 'the week of ' + d : 'recently';
  const team = a.darkTeams[0], ts = team ? teamStats(a, A, team) : null;
  const P = {
    integration_broken: { plan: ['Ask the agency admin to reconnect the management system sync (errors since ' + wkOf(f.sync_errors_since) + ').', 'Once it syncs, re-run checks on policies issued while it was down.', 'Confirm checks are flowing again the following week.'],
      message: 'Hi, Policy Check has not been receiving policies from your management system since ' + wkOf(f.sync_errors_since) + ', so checks dropped from ' + f.checks_per_week_before + ' to ' + f.checks_per_week_last_4 + ' a week. Could your admin reconnect the sync? I can walk them through it in 15 minutes.' },
    review_bottleneck: { plan: ['Find out who owns reviews now (reviewers active went from ' + f.reviewers_active_before + ' to ' + f.reviewers_active_last_4 + ').', 'Run a 30-minute review-queue session with the new owner.', 'Clear the ' + f.unreviewed_checks_last_4 + ' unreviewed checks, oldest first.'],
      message: 'Hi, your team is still running checks, but only ' + f.reviewed_last_4_percent + '% were reviewed in the last 4 weeks, leaving ' + f.unreviewed_checks_last_4 + ' open. Who is handling reviews now? I can set up a 30-minute session to get them going.' },
    team_dropped_off: { plan: ['Ask the agency who leads ' + team + ' now.', 'Run a 30-minute refresher for ' + team + (ts && ts.seats ? ' (' + ts.seats + ' seats)' : '') + '.', 'Check that ' + team + ' is running checks again in 2 weeks.'],
      message: 'Hi, ' + team + ' has not run a policy check since ' + (ts && ts.last_week_active ? 'the week of ' + new Date(dnum(ts.last_week_active) * MS).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }) : 'a few weeks ago') + ', while your other teams are still using it. Has something changed on that team? Happy to run a short refresher for them.' },
    never_ramped: { plan: ['Restart onboarding: ' + (f.active_users_last_4 != null ? f.active_users_last_4 + ' of ' + f.seats + ' seats' : 'few seats') + ' are active.', 'Name one champion at the agency who checks every new policy.', 'Agree a weekly target and review it after 4 weeks.'],
      message: 'Hi, since going live ' + (f.went_live === 'before this export' ? '' : 'the week of ' + f.went_live + ' ') + 'about ' + f.seats_active_percent + '% of your seats are using Policy Check. Could we book a short session to get the rest of the team set up?' },
    false_alarm: { plan: ['No retraining needed: checks per policy are at ' + f.checks_per_policy_last_4_percent + '%, close to the ' + f.checks_per_policy_before_percent + '% before.', 'Look again in 4 weeks.'], message: '' },
    volume_dip: { plan: ['No retraining needed: checks per policy held at ' + f.checks_per_policy_last_4_percent + '% while policies written fell ' + Math.abs(f.policies_change_percent) + '%.', 'Look again in 4 weeks.'], message: '' },
    broad_fade: { plan: ['Book a check-in with the agency principal about how Policy Check fits their process.', 'Walk through the teams with the biggest drop.', 'Agree a target for checks per policy.'],
      message: 'Hi, checks per policy at your agency went from ' + f.checks_per_policy_before_percent + '% to ' + f.checks_per_policy_last_4_percent + '% over the last 4 weeks. Could we find 20 minutes to see what is getting in the way?' },
  };
  return P[cause] || { plan: ['Look at the weekly numbers with the account owner; the data does not point to one reason.'], message: '' };
}
function evidenceFor(a, A, cause) {
  const f = facts(a, A), e = [];
  if (f.checks_change_percent != null) e.push('Checks ' + (f.checks_change_percent < 0 ? 'down ' : 'up ') + Math.abs(f.checks_change_percent) + '% (' + f.checks_per_week_before + ' to ' + f.checks_per_week_last_4 + ' a week)');
  if (cause === 'integration_broken') e.push('Sync errors in ' + f.weeks_with_sync_errors_last_6 + ' of the last 6 weeks, since the week of ' + f.sync_errors_since);
  if (cause === 'review_bottleneck') e.push(f.reviewed_last_4_percent + '% of checks reviewed lately, down from ' + f.reviewed_before_percent + '%', 'Reviewers active: ' + f.reviewers_active_before + ' to ' + f.reviewers_active_last_4);
  if (cause === 'team_dropped_off') e.push('Gone quiet: ' + a.darkTeams.join(', '));
  if (cause === 'never_ramped') e.push((f.seats_active_percent != null ? f.seats_active_percent + '% of ' + f.seats + ' seats active' : 'Few seats active') + (f.went_live !== 'before this export' ? ', live since the week of ' + f.went_live : ''));
  if (cause === 'false_alarm') { if (f.last_sync_error) e.push('Last sync error the week of ' + f.last_sync_error + ', none in the last 3 weeks'); if (a.newTeams.length) e.push('New team running checks: ' + a.newTeams.join(', ')); }
  if (cause === 'volume_dip' || cause === 'broad_fade' || cause === 'false_alarm') { if (f.policies_change_percent != null) e.push('Policies written ' + (f.policies_change_percent < 0 ? 'down ' : 'up ') + Math.abs(f.policies_change_percent) + '%'); if (f.checks_per_policy_last_4_percent != null) e.push('Checks per policy ' + f.checks_per_policy_before_percent + '% to ' + f.checks_per_policy_last_4_percent + '%'); }
  return e;
}

// ---------- sample data ----------
// A made-up book of 320 agencies, 12 weeks, deterministic. About a quarter have a problem planted in them, each with one cause,
// so the agent has something real to find and one false alarm type (a seasonal drop in policies) to rule out.
const SAMPLE_TODAY = '2026-12-13'; let SAMPLE_CTX = null;
function makeSample(n, truth) { return sampleCSV(makeSampleRows(n, truth)); }
const SAMPLE_HEADER = 'agency,account_owner,team,week,seats,active_users,policies_written,checks_run,checks_reviewed,reviewers_active,ams_sync';
function sampleCSV(rows) { return SAMPLE_HEADER + '\n' + rows.map(r => [/[",]/.test(r.agency) ? '"' + r.agency + '"' : r.agency, r.owner, r.team, r.week, r.seats, r.active, r.policies, r.run, r.reviewed, r.reviewers, r.syncErr ? 'error' : 'ok'].join(',')).join('\n') + '\n'; }
function makeSampleRows(n, truth) {
  n = n || 320; let s = 20261213; const R = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; };
  const pick = a => a[Math.floor(R() * a.length)], between = (lo, hi) => lo + R() * (hi - lo), jit = x => Math.max(0, Math.round(x * between(0.82, 1.18)));
  const first = ['Harbor', 'Summit', 'Cedar', 'Bluewater', 'Ironwood', 'Lakeside', 'Pioneer', 'Redrock', 'Silverline', 'Granite', 'Maple', 'Northfield', 'Oakridge', 'Prairie', 'Riverbend', 'Sagebrush', 'Tidewater', 'Valley', 'Westgate', 'Willow', 'Keystone', 'Beacon', 'Copperleaf', 'Driftwood', 'Evergreen', 'Foxhill', 'Goldcrest', 'Highland', 'Juniper', 'Lighthouse'];
  const last = ['Insurance', 'Insurance Group', 'Risk Partners', 'Insurance Agency', 'Benefits & Insurance', 'Insurance Services', 'Coverage Co', 'Brokerage'];
  const owners = ['Dana Ruiz', 'Marcus Lee', 'Priya Nair', 'Tom Becker', 'Aisha Grant', 'Ken Ito'];
  const teamNames = ['Commercial lines', 'Personal lines', 'Benefits', 'Small business', 'Main office', 'Account management'];
  const weeks = []; for (let i = 11; i >= 0; i--) weeks.push(dstr(dnum('2026-12-07') - 7 * i));
  const kinds = [['healthy', 0.71], ['integration_broken', 0.04], ['review_bottleneck', 0.05], ['team_dropped_off', 0.05], ['volume_dip', 0.04], ['never_ramped', 0.03], ['broad_fade', 0.04], ['transient_sync', 0.025], ['team_moved', 0.025]];
  const pickKind = () => { let x = R(), acc = 0; for (const [k, p] of kinds) { acc += p; if (x < acc) return k; } return 'healthy'; };
  const names = new Set(), lines = [];
  for (let a = 0; a < n; a++) {
    let name; do { name = pick(first) + ' ' + pick(last); if (names.has(name)) name = pick(first) + ' ' + pick(['& Co', 'Partners', 'Group']) + ' ' + pick(last); } while (names.has(name)); names.add(name);
    let kind = pickKind(); const owner = owners[a % owners.length], nTeams = 1 + Math.floor(R() * R() * 4);
    if (kind === 'team_dropped_off' && nTeams < 2) kind = 'healthy';
    if (truth) truth[name] = kind;
    const onset = 6 + Math.floor(R() * 3), coverage = between(0.65, 0.95), review = between(0.88, 1), live = kind === 'never_ramped' ? 3 + Math.floor(R() * 4) : 0;
    const darkTeam = Math.floor(R() * nTeams), tn = teamNames.slice().sort(() => R() - 0.5).slice(0, nTeams + (kind === 'team_moved' ? 1 : 0));
    const blip = kind === 'transient_sync' || (kind === 'volume_dip' && R() < 0.6) ? [4 + Math.floor(R() * 3)] : [];
    if (blip.length && R() < 0.5) blip.push(blip[0] + 1);
    let moved = null;
    tn.forEach((team, ti) => {
      const isNew = kind === 'team_moved' && ti === nTeams;
      const seats = isNew ? moved.seats : 2 + Math.floor(R() * 9), perSeat = isNew ? moved.perSeat : between(2.5, 6), rev = 1 + Math.floor(R() * 2);
      if (kind === 'team_moved' && ti === darkTeam) moved = { seats, perSeat };
      weeks.forEach((w, i) => {
        let pol = jit(seats * perSeat), cov = coverage, rr = review, act = Math.min(seats, jit(seats * between(0.7, 0.95))), revs = rev, sync = 'ok';
        const after = i >= onset;
        if (kind === 'integration_broken' && after) { sync = 'error'; cov = between(0.04, 0.12); act = Math.round(act * 0.45); }
        if (kind === 'review_bottleneck' && after) { rr = between(0.12, 0.4); revs = R() < 0.6 ? 0 : 1; }
        if ((kind === 'team_dropped_off' || kind === 'team_moved') && after && ti === darkTeam) { cov = 0; act = 0; revs = 0; if (kind === 'team_moved') pol = 0; }
        if (isNew && !after) { cov = 0; act = 0; revs = 0; pol = 0; }
        if (blip.includes(i)) { sync = 'error'; cov = cov * between(0.2, 0.5); }
        if (kind === 'volume_dip' && after) pol = Math.round(pol * between(0.4, 0.55));
        if (kind === 'never_ramped') { if (i < live) { cov = 0; act = 0; revs = 0; } else { cov = between(0.12, 0.28); act = Math.max(1, Math.round(seats * between(0.12, 0.28))); revs = 1; } }
        if (kind === 'broad_fade' && i >= 3) { const d = Math.pow(0.88, i - 2); cov = coverage * d; act = Math.max(1, Math.round(act * Math.pow(0.93, i - 2))); }
        const run = Math.round(pol * cov), reviewed = Math.min(run, Math.round(run * rr));
        lines.push({ agency: name, owner, team, week: w, seats, active: act, policies: pol, run, reviewed, reviewers: run ? revs : 0, syncErr: sync === 'error' });
      });
    });
  }
  return lines;
}

function prepare(body) {
  body = body || {}; let rows = null, today = String(body.today || ''), parsed = null;
  if (body.csv) { if (String(body.csv).length > 1800000) return { error: 'That export is larger than 1.8 MB.' }; parsed = parseUsage(body.csv); if (parsed.error) return { error: parsed.error }; rows = parsed.rows; }
  if (!rows) { if (!SAMPLE_CTX) SAMPLE_CTX = build(makeSampleRows(), SAMPLE_TODAY); return { ctx: SAMPLE_CTX }; } // built once per process; never changed after
  return { ctx: build(rows, today) };
}
function build(rows, today) {
  const A = analyze(rows, dnum(today) != null ? today : '');
  // keep the per-team weekly detail for the team tool without putting it in every agency record
  const raw = {}; rows.forEach(r => { const a = raw[r.agency] || (raw[r.agency] = { teams: {} }); const t = a.teams[r.team] || (a.teams[r.team] = { seats: 0, wk: A.weeks.map(() => ({ run: 0, reviewed: 0, active: 0 })) }); if (r.seats) t.seats = r.seats; const x = t.wk[A.weeks.indexOf(r.week)]; x.run += r.run; x.reviewed += r.reviewed; x.active += r.active || 0; });
  Object.defineProperty(A, '_raw', { value: raw, enumerable: false });
  A.agencies.forEach(a => { a.guess = guessCause(a); });
  return { rules: A };
}
module.exports = { CAUSES, NO_ACTION, FLAG_TEXT, WEEKS_RECENT, money, pct, dnum, dstr, parseDate, splitCSV, mapColumns, parseUsage, analyze, build, facts, teamStats, checkNumbers, guessCause, templatePlan, evidenceFor, makeSample, makeSampleRows, SAMPLE_TODAY, prepare };
