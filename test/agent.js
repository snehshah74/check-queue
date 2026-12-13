'use strict';
// Agent and server tests with a scripted model. No network, no key.
const assert = require('assert'); const D = require('../lib/domain'); const AG = require('../lib/agent'); const { handle } = require('../lib/handler'); const { corsHeaders } = require('../lib/cors'); const { resolveLLM, makeClient } = require('../lib/llm');
let n = 0; const t = async (name, f) => { await f(); n++; console.log('ok  ' + name); };
const CTX = D.prepare({}).ctx, A = CTX.rules;
const fake = script => { let i = 0; return { label: 'fake', start() {}, nudge() {}, addResults(r) { this.last = r; }, async step() { return { calls: script[Math.min(i++, script.length - 1)], usage: { input: 10, output: 5 } }; } }; };
const call = (name, input) => ({ id: name + Math.random(), name, input });
const fresh = () => ({ rules: A, seen: new Set() });
// A005 is a planted volume dip with an old sync blip: the rules guess "sync broken", the data says otherwise.
const VOL = 'A005', SYNC = 'A001';
const volMsg = () => { const f = D.facts(AG.findAgency(A, VOL), A); return { agency: VOL, cause: 'volume_dip', confidence: 'high', evidence: ['Policies written down ' + Math.abs(f.policies_change_percent) + '%', 'Checks per policy ' + f.checks_per_policy_before_percent + '% to ' + f.checks_per_policy_last_4_percent + '%', 'Last sync error the week of ' + f.last_sync_error], plan: ['No retraining. Look again in 4 weeks.'] }; };
const syncDx = () => { const f = D.facts(AG.findAgency(A, SYNC), A); return { agency: SYNC, cause: 'integration_broken', confidence: 'high', evidence: ['Sync errors since the week of ' + f.sync_errors_since], plan: ['Ask the admin to reconnect the sync.', 'Re-run missed checks.'], message: 'Hi, Policy Check has not received policies from your system since the week of ' + f.sync_errors_since + '. Could your admin reconnect it? I can help in a 15-minute call.' }; };

(async () => {
  await t('tools read the same numbers the rules use', () => {
    const s = AG.runTool('get_portfolio_summary', {}, fresh()); assert.equal(s.agencies, 320); assert.equal(s.stalled, A.counts.stalled); assert.equal(s.by_owner.length, A.owners.length);
    const l = AG.runTool('list_flagged_agencies', { limit: 5 }, fresh()); assert.deepEqual(l.agencies.map(a => a.id), A.flagged.slice(0, 5).map(a => a.id)); assert.equal(l.total, A.flagged.length);
    assert(AG.runTool('list_flagged_agencies', { owner: 'dana', status: 'slipping' }, fresh()).agencies.every(a => a.owner === 'Dana Ruiz' && a.status === 'slipping'));
    const g = AG.runTool('get_agency', { agency: VOL }, fresh()); assert.equal(g.id, VOL); assert.equal(g.trend.checks_run.length, 12); assert.equal(g.sync_errors_in_last_3_weeks, 0);
    assert(AG.runTool('get_agency', { agency: 'A999' }, fresh()).error); assert.equal(AG.runTool('get_agency', { agency: AG.findAgency(A, VOL).name }, fresh()).id, VOL);
  });
  await t('list_flagged_agencies is capped at 25 whatever the model asks for', () => assert(AG.runTool('list_flagged_agencies', { limit: 999 }, fresh()).agencies.length <= 25));
  await t('the tools do not hand the agent the rules\' guess', () => { const s = JSON.stringify(AG.runTool('list_flagged_agencies', {}, fresh())) + JSON.stringify(AG.runTool('get_agency', { agency: VOL }, fresh())); assert(!/guess|integration_broken/.test(s)); });
  await t('a diagnosis is refused until the agent has looked at the agency', () => { const c = fresh(); assert(/get_agency/.test(AG.checkDiagnosis(volMsg(), c).error)); AG.runTool('get_agency', { agency: VOL }, c); assert(AG.checkDiagnosis(volMsg(), c).ok); });
  await t('a reason the data does not support is refused, with what it would need', () => { const c = fresh(); AG.runTool('get_agency', { agency: VOL }, c); const r = AG.checkDiagnosis(Object.assign(volMsg(), { cause: 'integration_broken', message: 'Hi, your sync has been failing so please reconnect it soon.' }), c); assert(/does not support integration_broken/.test(r.error) && /last 3 weeks/.test(r.error)); });
  await t('an invented number is refused and named', () => { const c = fresh(); AG.runTool('get_agency', { agency: SYNC }, c); const d = syncDx(); d.message += ' This has left $84,210 of premium unchecked.'; const r = AG.checkDiagnosis(d, c); assert(/84,210/.test(r.error)); });
  await t('no-action reasons carry no message, action reasons must have one', () => { const c = fresh(); AG.runTool('get_agency', { agency: VOL }, c); AG.runTool('get_agency', { agency: SYNC }, c); assert.equal(AG.checkDiagnosis(Object.assign(volMsg(), { message: 'Hi there, please retrain your whole team on Policy Check.' }), c).dx.message, ''); assert(/message/.test(AG.checkDiagnosis(Object.assign(syncDx(), { message: '' }), c).error)); });
  await t('a full run: the agent investigates, is corrected once, overturns the rules\' guess and drafts a note', async () => {
    const c = fake([
      [call('get_portfolio_summary', {}), call('list_flagged_agencies', { limit: 10 })],
      [call('get_agency', { agency: SYNC }), call('get_agency', { agency: VOL })],
      [call('get_team_breakdown', { agency: VOL }), call('compare_to_peers', { agency: VOL })],
      [call('record_diagnosis', syncDx()), call('record_diagnosis', Object.assign(volMsg(), { cause: 'integration_broken', message: 'Hi, please reconnect your sync so checks can flow again.' }))],
      [call('record_diagnosis', volMsg())],
      [call('submit_summary', { summary: 'One agency has a broken sync. One only wrote less business.', answer: 'Call Marcus Lee first.' })]]);
    const o = await AG.runAgent({ ctx: CTX, client: c });
    assert.equal(o.plan.source, 'agent'); assert.equal(o.plan.investigated, 2); assert.equal(o.plan.overturned, 1); assert.equal(o.plan.noAction, 1);
    assert.deepEqual(o.plan.items.slice(0, 2).map(i => i.id), [SYNC, VOL]); const v = o.plan.items[1]; assert.equal(v.by, 'agent'); assert.equal(v.cause, 'volume_dip'); assert.equal(v.ruleGuess, 'integration_broken'); assert(v.overturned); assert.equal(v.message, '');
    assert.equal(o.plan.items.length, A.flagged.length); assert(o.plan.items.slice(2).every(i => i.by === 'rules' && i.confidence === 'guess'));
    assert.equal(o.trace.filter(x => x.rejected).length, 1); assert(o.trace.some(x => /the rules guessed/.test(x.note))); assert.equal(o.plan.answer, 'Call Marcus Lee first.');
  });
  await t('runs do not share state, so a second run must look again', async () => { const c = fake([[call('record_diagnosis', syncDx())], [call('submit_summary', { summary: 'x' })]]); const o = await AG.runAgent({ ctx: CTX, client: c }); assert.equal(o.plan.investigated, 0); assert(o.trace[0].rejected); });
  await t('a model that never finishes gets the rules\' guesses with a note', async () => { const o = await AG.runAgent({ ctx: CTX, client: fake([[]]), maxTurns: 3 }); assert.equal(o.plan.source, 'rules'); assert.match(o.plan.note, /rules/); });
  await t('diagnoses recorded before running out of steps are kept', async () => { const o = await AG.runAgent({ ctx: CTX, client: fake([[call('get_agency', { agency: SYNC })], [call('record_diagnosis', syncDx())], [call('get_portfolio_summary', {})]]), maxTurns: 4 }); assert.equal(o.plan.source, 'agent'); assert.equal(o.plan.investigated, 1); assert.match(o.plan.note, /ran out/); });
  await t('long model text is cut', () => { const p = AG.assemble({ rules: A }, [], 'agent', 'y'.repeat(900), 'z', ''); assert.equal(p.summary.length, 900); const c = fresh(); AG.runTool('get_agency', { agency: SYNC }, c); const d = AG.checkDiagnosis(Object.assign(syncDx(), { evidence: ['e'.repeat(900)], plan: ['p'.repeat(900)] }), c).dx; assert.equal(d.evidence[0].length, 200); assert.equal(d.plan[0].length, 240); });
  await t('Gemini is picked from GEMINI_API_KEY and Groq from GROQ_API_KEY, Gemini first', () => { const g = resolveLLM({ GEMINI_API_KEY: 'k' }); assert.equal(g.provider, 'gemini'); assert(/generativelanguage\.googleapis\.com/.test(g.base)); assert.equal(g.model, 'gemini-flash-latest'); assert.equal(resolveLLM({ GROQ_API_KEY: 'k' }).provider, 'groq'); assert.equal(resolveLLM({ GROQ_API_KEY: 'k', GEMINI_API_KEY: 'g' }).provider, 'gemini'); assert.equal(resolveLLM({ GROQ_API_KEY: 'k', GEMINI_API_KEY: 'g', LLM_PROVIDER: 'groq' }).provider, 'groq'); assert.equal(resolveLLM({}).enabled, false); });
  await t('the context is trimmed to stay under free-tier token limits, keeping recent messages whole', async () => {
    let sent; const f = async (u, o) => { sent = JSON.parse(o.body); return { ok: true, json: async () => ({ choices: [{ message: { content: 'ok' } }], usage: {} }) }; };
    const c = makeClient(resolveLLM({ GROQ_API_KEY: 'k' }), { fetchImpl: f }); c.start('sys', AG.TOOLS, 'go'); for (let i = 0; i < 10; i++) { c.nudge('q' + i); c.addResults([{ id: 'x' + i, content: 'r'.repeat(3000) }]); }
    c.trim(8000); await c.step(); const tools = sent.messages.filter(m => m.role === 'tool'); assert(tools[0].content.length < 120); assert.equal(tools[tools.length - 1].content.length, 3000);
  });
  await t('server ping reports provider and code without leaking keys', async () => { const off = await handle({ method: 'GET' }, {}); assert.equal(off.body.enabled, false); const on = await handle({ method: 'GET' }, { GEMINI_API_KEY: 'AIza_secret', ACCESS_CODE: 's' }); assert.equal(on.body.provider, 'gemini'); assert.equal(on.body.needsCode, true); assert(!JSON.stringify(on.body).includes('AIza_secret')); });
  await t('no model key: the server returns the rules\' guesses for the sample and for an upload', async () => { const r = await handle({ method: 'POST', body: {} }, {}); assert.equal(r.body.mode, 'rules'); assert.equal(r.body.plan.items.length, A.flagged.length); const u = await handle({ method: 'POST', body: { csv: D.makeSample(20) } }, {}); assert.equal(u.status, 200); assert(u.body.plan.items.length < 20); });
  await t('a bad export gets 400, an oversized one 413', async () => { const e = { GEMINI_API_KEY: 'k' }; assert.equal((await handle({ method: 'POST', body: { csv: 'nothing,here\n1,2' } }, e)).status, 400); assert.equal((await handle({ method: 'POST', body: { csv: 'x'.repeat(1900000) } }, e)).status, 413); });
  await t('a wrong or missing access code is refused before any model call', async () => { let calls = 0; const e = { GEMINI_API_KEY: 'k', ACCESS_CODE: 'sesame' }, f = async () => { calls++; throw new Error('no'); }; assert.equal((await handle({ method: 'POST', body: { code: 'x' } }, e, { fetchImpl: f })).status, 401); assert.equal((await handle({ method: 'POST', body: {} }, e, { fetchImpl: f })).status, 401); assert.equal(calls, 0); });
  await t('the per-address limit stops the third run when set to two', async () => { const e = { GEMINI_API_KEY: 'k', RUNS_PER_HOUR: '2' }, f = async () => { throw new Error('down'); }; const s = []; for (let i = 0; i < 3; i++) s.push((await handle({ method: 'POST', body: {}, headers: { 'x-forwarded-for': '9.9.9.9' } }, e, { fetchImpl: f, sleep: async () => {} })).status); assert.deepEqual(s, [200, 200, 429]); });
  await t('a model outage falls back to the rules and says so', async () => { const f = async () => ({ ok: false, status: 500, text: async () => 'boom', json: async () => ({}), headers: { get: () => null } }); const r = await handle({ method: 'POST', body: {}, headers: { 'x-forwarded-for': '8.8.8.8' } }, { GEMINI_API_KEY: 'k' }, { fetchImpl: f, sleep: async () => {} }); assert.equal(r.status, 200); assert.equal(r.body.mode, 'rules'); assert(r.body.error); });
  await t('a malformed model reply is retried, then the run goes on', async () => {
    let k = 0; const ok = calls => ({ ok: true, json: async () => ({ choices: [{ message: { content: null, tool_calls: calls } }], usage: {} }) });
    const f = async (u, o) => { k++; const b = JSON.parse(o.body); if (k < 3) return { ok: false, status: 400, text: async () => '{"error":{"code":"tool_use_failed","failed_generation":"x"}}', headers: { get: () => null } };
      const turns = b.messages.filter(m => m.role === 'assistant').length; const fc = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
      return ok(turns === 0 ? [fc('a', 'get_agency', { agency: SYNC })] : turns === 1 ? [fc('b', 'record_diagnosis', syncDx())] : [fc('c', 'submit_summary', { summary: 'Done.' })]); };
    const r = await handle({ method: 'POST', body: {}, headers: { 'x-forwarded-for': '7.7.7.7' } }, { GROQ_API_KEY: 'k' }, { fetchImpl: f, sleep: async () => {} }); assert.equal(r.body.mode, 'agent'); assert.equal(r.body.plan.items[0].id, SYNC); assert.equal(r.body.plan.items[0].by, 'agent');
  });
  await t('CORS honours ALLOWED_ORIGIN', () => assert.equal(corsHeaders({ ALLOWED_ORIGIN: 'https://me.github.io' })['access-control-allow-origin'], 'https://me.github.io'));
  console.log(n + ' agent tests passed');
})().catch(e => { console.error(e); process.exit(1); });
