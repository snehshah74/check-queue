'use strict';
// The agent reads the unchecked policies with tools and decides the order inside each tier. It can only name policies that are in the queue.
// Policies already in force for 30 days or more without a check always stay ahead of newer ones. Premiums, days, reviewers and the
// reason the rules gave are calculated from the export; the model supplies its order and a one-sentence reason.
const { makeClient } = require('./llm'); const D = require('./domain');
const PLAN_SIZE = 15;
const TOOLS = [
  { name: 'get_summary', description: 'Counts of policies checked and unchecked, premium in force without a check, and the typical days from effective date to check.', input_schema: { type: 'object', properties: {} } },
  { name: 'list_queue', description: 'Unchecked policies in rule order: id, insured, carrier, line, tier, days in force or days until start, premium, reviewer. Optionally one tier: overdue, inforce, soon, later.', input_schema: { type: 'object', properties: { tier: { type: 'string', enum: Object.keys(D.TIERS) }, limit: { type: 'integer' } } } },
  { name: 'get_policy', description: 'One unchecked policy and how often past checks on its carrier found problems.', input_schema: { type: 'object', properties: { policy: { type: 'string' } }, required: ['policy'] } },
  { name: 'carrier_stats', description: 'Carriers and lines where past checks found problems, with how many unchecked policies are waiting on each.', input_schema: { type: 'object', properties: {} } },
  { name: 'submit_plan', description: 'Submit once. "order" is a list of {policy, reason}: policy is an id from list_queue, reason is one plain sentence. "summary" is one plain sentence. If a question was asked, put the answer in "answer".', input_schema: { type: 'object', properties: { order: { type: 'array', items: { type: 'object', properties: { policy: { type: 'string' }, reason: { type: 'string' } }, required: ['policy'] } }, summary: { type: 'string' }, answer: { type: 'string' } }, required: ['order'] } },
];
const SYSTEM = `You help an account manager at an insurance agency decide which policies to check first. A policy check compares the issued policy with what was quoted and sold. Unchecked policies leave the client exposed to a coverage mistake, and the agency to an errors and omissions claim.

Rules:
- Read the summary and the queue with the tools before you decide. Use carrier_stats to see where past checks found problems.
- Only name policies that list_queue returned.
- Policies in force for 30 days or more without a check stay at the top whatever their premium. After those, favour in-force policies, then ones starting soon.
- Premiums and days come from the export. Never estimate a number yourself.
- Plain language, no exclamation marks. Finish by calling submit_plan once.`;
function runTool(name, input, ctx) {
  input = input || {}; const A = ctx.rules;
  if (name === 'get_summary') return { as_of: A.today, policies: A.total, checked: A.checked, unchecked: A.unchecked, unchecked_in_force: A.exposedN, premium_in_force_without_check: A.exposedPrem, median_days_effective_to_check: A.medianDays, checks_that_found_problems: A.foundTotal, tiers: Object.keys(A.tiers).map(k => ({ tier: k, label: D.TIERS[k].label, policies: A.tiers[k].n, premium: A.tiers[k].prem })) };
  if (name === 'list_queue') { const lim = Math.max(1, Math.min(+input.limit || 25, 40)); return { policies: A.queue.filter(q => !input.tier || q.tier === input.tier).slice(0, lim).map(q => ({ policy: q.id, insured: q.insured, carrier: q.carrier, line: q.lineLabel, tier: q.tier, days_in_force: q.inForce, days_until_start: q.until, premium: q.prem, reviewer: q.reviewer || 'unassigned' })), total_unchecked: A.unchecked }; }
  if (name === 'get_policy') { const q = A.queue.find(x => x.id === String(input.policy)); return q ? { policy: q.id, insured: q.insured, carrier: q.carrier, line: q.lineLabel, effective: q.eff, tier: q.tier, days_in_force: q.inForce, days_until_start: q.until, premium: q.prem, reviewer: q.reviewer || 'unassigned', past_checks_found_problems_percent: q.hotRate, past_checks_counted: q.hotN, basis: q.hotBasis || 'not enough past checks' } : { error: 'No unchecked policy with that id.' }; }
  if (name === 'carrier_stats') return { hotspots: A.hot.map(h => ({ carrier: h.carrier, line: h.lineLabel, checked: h.n, found_problems: h.found, percent: h.rate, unchecked_waiting: h.waiting })) };
  return { error: 'Unknown tool.' };
}
const describe = (n, i, o) => n === 'get_summary' ? 'Read ' + o.policies + ' policies' : n === 'list_queue' ? 'Read ' + (o.policies || []).length + ' of ' + (o.total_unchecked || 0) + ' unchecked policies' : n === 'get_policy' ? 'Looked at ' + (i.policy || '?') : n === 'carrier_stats' ? 'Read ' + (o.hotspots || []).length + ' carrier problem rates' : n;
function assemble(ctx, ids, reasons, source, summary, answer) {
  const A = ctx.rules, by = {}; A.queue.forEach(q => { by[q.id] = q; }); const asg = D.assign(A.queue.filter(q => ids.includes(q.id)).sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id)), A.reviewers, PLAN_SIZE);
  const items = ids.slice(0, PLAN_SIZE).map(id => { const q = by[id]; return { policy: q.id, insured: q.insured, carrier: q.carrier, line: q.lineLabel, tier: q.tier, tierLabel: D.TIERS[q.tier].short, prem: q.prem, inForce: q.inForce, until: q.until, assignee: asg[id] || q.reviewer || '', why: D.why(q), reason: reasons[id] || '' }; });
  return { source, items, covered: items.reduce((s, i) => s + i.prem, 0), inForceCovered: items.filter(i => i.tier === 'overdue' || i.tier === 'inforce').length, summary, answer };
}
function order(ctx, rank) { return ctx.rules.queue.slice().sort((a, b) => D.TIERS[a.tier].rank - D.TIERS[b.tier].rank || ((rank[a.id] == null ? 9999 : rank[a.id]) - (rank[b.id] == null ? 9999 : rank[b.id])) || b.score - a.score).map(q => q.id); }
function build(ctx, sub, source) {
  sub = sub || {}; const known = new Set(ctx.rules.queue.map(q => q.id)), rank = {}, reasons = {};
  (Array.isArray(sub.order) ? sub.order : []).forEach((x, i) => { const id = String(x && x.policy); if (known.has(id) && rank[id] == null) { rank[id] = i; reasons[id] = String(x.reason || '').slice(0, 200); } });
  return assemble(ctx, order(ctx, rank), reasons, source, String(sub.summary || '').slice(0, 300), String(sub.answer || '').slice(0, 500));
}
function basePlan(ctx) { return assemble(ctx, order(ctx, {}), {}, 'rules', '', ''); }
async function runAgent(o) {
  const ctx = o.ctx, client = o.client || makeClient(o.llm, { fetchImpl: o.fetchImpl, sleep: o.sleep }), maxTurns = o.maxTurns || 9, A = ctx.rules;
  client.start(SYSTEM, TOOLS, A.total + ' policies as of ' + A.today + '; ' + A.unchecked + ' unchecked.\n\n' + (o.question ? 'Question from the account manager: ' + String(o.question).slice(0, 400) + '\n\n' : '') + 'Read the queue with the tools, then submit your plan.');
  const trace = [], usage = { input: 0, output: 0 }; let sub = null;
  for (let t = 0; t < maxTurns && !sub; t++) {
    const x = await client.step(); usage.input += x.usage.input; usage.output += x.usage.output;
    if (!x.calls.length) { client.nudge('Call submit_plan now.'); continue; }
    const results = [];
    for (const c of x.calls) {
      if (c.name === 'submit_plan') { sub = c.input || {}; trace.push({ tool: 'submit_plan', note: 'Plan submitted' }); results.push({ id: c.id, content: 'Received.' }); continue; }
      const out = runTool(c.name, c.input || {}, ctx); trace.push({ tool: c.name, input: c.input || {}, note: describe(c.name, c.input || {}, out) }); results.push({ id: c.id, content: JSON.stringify(out).slice(0, 5000) });
    }
    client.addResults(results);
  }
  if (!sub) { const b = basePlan(ctx); b.note = 'The agent did not finish, so this is the rule-based plan.'; return { plan: b, trace, usage }; }
  return { plan: build(ctx, sub, 'agent'), trace, usage, model: client.label };
}
module.exports = { TOOLS, SYSTEM, PLAN_SIZE, runTool, basePlan, build, runAgent };
