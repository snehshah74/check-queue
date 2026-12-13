'use strict';
// Engine tests: reading the export, the signals, the reasons the data can support, and the number check.
const assert = require('assert'); const D = require('../lib/domain'); let n = 0; const t = (name, f) => { f(); n++; console.log('ok  ' + name); };
const TRUTH = {}; D.makeSampleRows(320, TRUTH);
const A = D.prepare({}).ctx.rules, kindOf = a => TRUTH[a.name];
// tiny hand-built exports: weeks w0..w11 starting 2026-09-21
const WEEKS = Array.from({ length: 12 }, (_, i) => D.dstr(D.dnum('2026-09-21') + 7 * i));
const rowsFor = (agency, team, f) => WEEKS.map((w, i) => Object.assign({ agency, owner: 'Owner', team, week: w, seats: 10, active: 8, policies: 50, run: 40, reviewed: 38, reviewers: 2, syncErr: false }, f(i)));
const one = rows => D.build(rows, '').rules.agencies[0];

t('the sample is deterministic: 320 agencies, 12 weeks, every row and all 11 columns read', () => {
  const csv = D.makeSample(), P = D.parseUsage(csv); assert.equal(csv, D.makeSample()); assert.equal(P.skipped, 0); assert.equal(Object.keys(P.mapping).length, 11);
  assert.equal(A.counts.agencies, 320); assert.equal(A.weeks.length, 12); assert.equal(A.counts.stalled + A.counts.slipping + A.counts.healthy, 320);
});
t('reading the sample CSV gives the same result as the built-in sample', () => { const B = D.build(D.parseUsage(D.makeSample()).rows, D.SAMPLE_TODAY).rules; assert.deepEqual(B.counts, A.counts); assert.deepEqual(B.flagged.map(a => a.id + a.name), A.flagged.map(a => a.id + a.name)); });
t('no healthy agency is flagged, and nearly every planted problem is', () => {
  assert.equal(A.flagged.filter(a => kindOf(a) === 'healthy').length, 0);
  const planted = A.agencies.filter(a => !['healthy', 'transient_sync'].includes(kindOf(a))), caught = planted.filter(a => a.status !== 'healthy');
  assert(caught.length / planted.length >= 0.9, caught.length + ' of ' + planted.length);
});
t('for every flagged agency the data supports its planted reason', () => {
  const want = { integration_broken: 'integration_broken', review_bottleneck: 'review_bottleneck', team_dropped_off: 'team_dropped_off', volume_dip: 'volume_dip', never_ramped: 'never_ramped', broad_fade: 'broad_fade', team_moved: 'false_alarm', transient_sync: 'false_alarm' };
  A.flagged.forEach(a => assert(D.CAUSES[want[kindOf(a)]].ok(a), a.id + ' ' + kindOf(a)));
});
t('the data rules out the wrong reasons on the planted cases that need judgement', () => {
  A.flagged.filter(a => kindOf(a) === 'transient_sync').forEach(a => assert(!D.CAUSES.integration_broken.ok(a), a.id));
  A.flagged.filter(a => kindOf(a) === 'review_bottleneck').forEach(a => assert(!D.CAUSES.false_alarm.ok(a), a.id));
  A.flagged.filter(a => kindOf(a) === 'integration_broken').forEach(a => assert(!D.CAUSES.false_alarm.ok(a) && !D.CAUSES.volume_dip.ok(a), a.id));
});
t('the rules\' first guess is wrong on some agencies, which is the agent\'s job to catch', () => {
  const wrong = A.flagged.filter(a => ['volume_dip', 'transient_sync', 'team_moved'].includes(kindOf(a)) && !['volume_dip', 'false_alarm'].includes(a.guess));
  assert(wrong.length >= 8, String(wrong.length));
});
t('flagged agencies come most urgent first and ids follow that order', () => { for (let i = 1; i < A.flagged.length; i++) assert(A.flagged[i - 1].priority >= A.flagged[i].priority); assert.equal(A.agencies[0].id, 'A001'); });
t('owner counts add up to the flagged total', () => { assert.equal(A.owners.reduce((s, o) => s + o.stalled + o.slipping, 0), A.flagged.length); assert.equal(A.owners.reduce((s, o) => s + o.agencies, 0), 320); });
t('a steady agency is healthy with no flags', () => { const a = one(rowsFor('Steady', 'Main', () => ({}))); assert.equal(a.status, 'healthy'); assert.deepEqual(a.flags, []); assert.equal(a.checkChange, 0); });
t('a sync error that cleared does not support integration_broken; a current one does', () => {
  const old = one(rowsFor('X', 'Main', i => i === 6 ? { syncErr: true, run: 10 } : {})); assert.equal(old.syncErrWeeks, 1); assert(!D.CAUSES.integration_broken.ok(old)); assert(D.CAUSES.false_alarm.ok(old));
  const cur = one(rowsFor('X', 'Main', i => i >= 9 ? { syncErr: true, run: 3, reviewed: 3 } : {})); assert(D.CAUSES.integration_broken.ok(cur)); assert.equal(cur.status, 'stalled');
});
t('fewer policies with checks per policy held is a volume dip, not a fade', () => { const a = one(rowsFor('V', 'Main', i => i >= 8 ? { policies: 20, run: 16, reviewed: 15 } : {})); assert(D.CAUSES.volume_dip.ok(a)); assert(!D.CAUSES.broad_fade.ok(a)); assert.equal(Math.round(a.checkChange * 100), -60); });
t('a team that went quiet is found, and a team that started at the same time marks it as a move', () => {
  const gone = rowsFor('T', 'Sales', i => i >= 8 ? { run: 0, reviewed: 0, active: 0, policies: 0 } : {}).concat(rowsFor('T', 'Service', () => ({})));
  const a = one(gone); assert.deepEqual(a.darkTeams, ['Sales']); assert(D.CAUSES.team_dropped_off.ok(a));
  const moved = gone.concat(rowsFor('T', 'Sales East', i => i >= 8 ? {} : { run: 0, reviewed: 0, active: 0, policies: 0 })), b = one(moved);
  assert.deepEqual(b.newTeams, ['Sales East']); assert(D.CAUSES.false_alarm.ok(b)); assert(!D.CAUSES.false_alarm.ok(a));
});
t('checks run but not reviewed show as a review bottleneck with a backlog', () => { const a = one(rowsFor('R', 'Main', i => i >= 8 ? { reviewed: 8, reviewers: 0 } : {})); assert(a.flags.includes('review_backlog')); assert.equal(a.backlog, 128); assert(D.CAUSES.review_bottleneck.ok(a)); assert.equal(a.reviewersRecent, 0); });
t('two quiet weeks at the end make an agency stalled', () => { const a = one(rowsFor('Q', 'Main', i => i >= 10 ? { run: 0, reviewed: 0 } : {})); assert.equal(a.quietWeeks, 2); assert.equal(a.status, 'stalled'); });
t('a go-live inside the window is measured from go-live, not from zero', () => { const a = one(rowsFor('N', 'Main', i => i < 5 ? { run: 0, reviewed: 0, active: 0 } : { active: 2, run: 10, reviewed: 10 })); assert.equal(a.goLiveIdx, 5); assert.equal(a.checkChange, 0); assert(D.CAUSES.never_ramped.ok(a)); assert(a.flags.includes('low_seat_use')); });
t('headers in other words still map', () => {
  const r = D.parseUsage('Account;CSM;Office;Week of;Licenses;Weekly Active Users;Policies;Checks;Reviewed;Integration status\nAcme;Jo;HQ;11/30/2026;5;4;20;18;18;Connected\nAcme;Jo;HQ;12/7/2026;5;4;20;2;2;Auth expired\n');
  assert.equal(r.rows.length, 2); assert.equal(r.mapping.agency, 'Account'); assert.equal(r.mapping.owner, 'CSM'); assert.equal(r.mapping.active, 'Weekly Active Users'); assert.equal(r.rows[1].syncErr, true); assert.equal(r.rows[0].syncErr, false); assert.equal(r.rows[0].week, '2026-11-30');
});
t('a file without agency, week or checks says what is missing and what it found', () => { const r = D.parseUsage('Name,Seats\nA,3\n'); assert(/agency/.test(r.error) && /week/.test(r.error) && /checks run/.test(r.error) && /Name, Seats/.test(r.error)); });
t('quoted names with commas survive, duplicates and undated rows are skipped', () => { const r = D.parseUsage('agency,week,checks run\n"Smith, Jones & Co",2026-12-07,4\n"Smith, Jones & Co",2026-12-07,5\nB,not a week,3\n'); assert.equal(r.rows.length, 1); assert.equal(r.rows[0].agency, 'Smith, Jones & Co'); assert.equal(r.skipped, 2); });
t('reviewed can never exceed checks run', () => { const r = D.parseUsage('agency,week,checks run,checks reviewed\nA,2026-12-07,4,9\n'); assert.equal(r.rows[0].reviewed, 4); });
t('the number check accepts numbers from the data and rejects invented ones', () => {
  const a = A.flagged[0], f = D.facts(a, A);
  assert.deepEqual(D.checkNumbers('Checks fell ' + Math.abs(f.checks_change_percent) + '% to ' + f.checks_per_week_last_4 + ' a week across ' + f.seats + ' seats.', a, A), []);
  assert.deepEqual(D.checkNumbers('Book a 30-minute call in 2 weeks with 3 people.', a, A), []);
  assert.deepEqual(D.checkNumbers('This put $48,000 of premium at risk and 97% of checks.', a, A).length, 2);
});
t('every rule-based plan, note and evidence line passes the number check', () => { A.flagged.forEach(a => { const p = D.templatePlan(a, A, a.guess); assert.deepEqual(D.checkNumbers(p.plan.concat([p.message], D.evidenceFor(a, A, a.guess)).join(' '), a, A), [], a.id); }); });
t('the sample is built once and reused, an upload is built fresh', () => { assert.strictEqual(D.prepare({}).ctx, D.prepare({}).ctx); const u = D.prepare({ csv: 'agency,week,checks run\nA,2026-12-07,4\n' }); assert.equal(u.ctx.rules.counts.agencies, 1); assert(D.prepare({ csv: 'x\n1' }).error); });
console.log(n + ' engine tests passed');
