'use strict';
// The adoption agent. It reads the portfolio with tools, picks the agencies worth a closer look, investigates each one
// (weekly trend, teams, peers), decides why use stalled, and drafts a short plan and a note for the account owner.
// The server checks every conclusion: the reason must be one the data supports, the agency must have been looked at first,
// and every number in the plan and the note must come from the data. Anything that fails goes back to the agent to fix.
const { makeClient } = require('./llm'); const D = require('./domain');
const DEFAULT_INVESTIGATE = 5;
const causeList = Object.keys(D.CAUSES);
const TOOLS = [
  { name: 'get_portfolio_summary', description: 'Counts of agencies that are healthy, slipping and stalled, seats at risk, unreviewed checks, the change in checks across all agencies, and flagged agencies per account owner.', input_schema: { type: 'object', properties: {} } },
  { name: 'list_flagged_agencies', description: 'Agencies the rules flagged, most urgent first: id, name, owner, seats, status and what the rules saw. The rules say what changed, not why. Filter by owner or status if useful.', input_schema: { type: 'object', properties: { owner: { type: 'string' }, status: { type: 'string', enum: ['stalled', 'slipping'] }, limit: { type: 'integer' } } } },
  { name: 'get_agency', description: 'Everything measured for one agency: checks, policies written, checks per policy, review rate, reviewers, seats active, sync errors, quiet and new teams, plus the 12-week trend.', input_schema: { type: 'object', properties: { agency: { type: 'string', description: 'Agency id such as A007' } }, required: ['agency'] } },
  { name: 'get_team_breakdown', description: 'Each team at one agency: seats, checks a week before and lately, active users, review rate and the last week it was active. Use it to tell one team dropping off from the whole agency fading, or a team that moved to a new name.', input_schema: { type: 'object', properties: { agency: { type: 'string' } }, required: ['agency'] } },
  { name: 'compare_to_peers', description: 'How one agency compares with healthy agencies of a similar size on checks per policy, review rate and seats active.', input_schema: { type: 'object', properties: { agency: { type: 'string' } }, required: ['agency'] } },
  { name: 'record_diagnosis', description: 'Record your conclusion for one agency you have looked at. cause is one of: ' + causeList.map(k => k + ' (' + D.CAUSES[k].label.toLowerCase() + ')').join(', ') + '. evidence: 2 or 3 short facts from the tools. plan: 1 to 3 steps for the account owner. message: a short note the account owner could send the agency, empty for volume_dip and false_alarm. Use only numbers the tools gave you. The server rejects a cause the data does not support and tells you why.', input_schema: { type: 'object', properties: { agency: { type: 'string' }, cause: { type: 'string', enum: causeList }, confidence: { type: 'string', enum: ['high', 'medium', 'low'] }, evidence: { type: 'array', items: { type: 'string' } }, plan: { type: 'array', items: { type: 'string' } }, message: { type: 'string' } }, required: ['agency', 'cause', 'evidence', 'plan'] } },
  { name: 'submit_summary', description: 'Finish. summary: two plain sentences for the customer success lead. answer: the answer to the question, if one was asked.', input_schema: { type: 'object', properties: { summary: { type: 'string' }, answer: { type: 'string' } }, required: ['summary'] } },
];
const SYSTEM = `You work with the customer success team at a company that sells Policy Check, a tool insurance agencies use to compare each issued policy with what was quoted and sold. You look after adoption across hundreds of agencies.

How to work:
1. Read the portfolio summary and the flagged list.
2. Pick the agencies to investigate (the most urgent ones, or the ones the question is about). Call get_agency for each. Call several tools in one turn when you can.
3. Decide why use stalled. The rules only say what changed. Test the likely reasons against the data before you settle:
   - Sync errors only explain a drop if they are still happening. An old blip that cleared is not the cause.
   - If policies written fell as much as checks did, the agency is just writing less business (volume_dip), not using the tool less.
   - If one team went quiet, check whether a new team started at the same time (false_alarm: a rename or a move) before calling it team_dropped_off.
   - Use compare_to_peers when you are not sure a number is low.
4. record_diagnosis for every agency you investigated. If the server rejects it, read why and fix it.
5. submit_summary.

Writing: plain words, short sentences, no exclamation marks. The plan is for the account owner. The message goes from the account owner to the agency, is friendly, names what changed and offers one concrete next step. Only use numbers the tools gave you.`;

function findAgency(A, ref) { ref = String(ref || '').trim(); const lc = ref.toLowerCase(); return A.agencies.find(a => a.id === ref.toUpperCase()) || A.agencies.find(a => a.name.toLowerCase() === lc) || null; }
const wkLabel = w => new Date(D.dnum(w) * 864e5).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const flagText = a => a.flags.map(f => f === 'checks_down' && a.checkChange != null ? 'checks down ' + Math.abs(D.pct(a.checkChange)) + '%' : D.FLAG_TEXT[f].toLowerCase()).join(', ');

function runTool(name, input, ctx) {
  input = input || {}; const A = ctx.rules; ctx.seen = ctx.seen || new Set();
  if (name === 'get_portfolio_summary') return { as_of: A.today, weeks: A.weeks.length + ' weeks, ' + wkLabel(A.weeks[0]) + ' to ' + wkLabel(A.weeks[A.weeks.length - 1]), agencies: A.counts.agencies, stalled: A.counts.stalled, slipping: A.counts.slipping, healthy: A.counts.healthy, seats: A.seats, seats_at_flagged_agencies: A.seatsAtRisk, unreviewed_checks_last_4_weeks: A.backlog, checks_change_percent_all_agencies: A.portfolioChange == null ? null : D.pct(A.portfolioChange), by_owner: A.owners.map(o => ({ owner: o.name, agencies: o.agencies, stalled: o.stalled, slipping: o.slipping })) };
  if (name === 'list_flagged_agencies') {
    const lim = Math.max(1, Math.min(+input.limit || 15, 25)), own = String(input.owner || '').toLowerCase();
    const L = A.flagged.filter(a => (!input.status || a.status === input.status) && (!own || a.owner.toLowerCase().includes(own)));
    return { agencies: L.slice(0, lim).map(a => ({ id: a.id, agency: a.name, owner: a.owner, seats: a.seats, status: a.status, rules_saw: flagText(a) })), total: L.length };
  }
  const a = findAgency(A, input.agency); if (!a) return { error: 'No agency with that id or name. Use an id from list_flagged_agencies.' };
  if (name === 'get_agency') {
    ctx.seen.add(a.id); const S = a.series, cut = x => x.map(v => v == null ? null : Math.round(v));
    return Object.assign({}, D.facts(a, A), { trend: { weeks: A.weeks.map(wkLabel).join(', '), checks_run: cut(S.run), checks_reviewed: cut(S.reviewed), policies_written: cut(S.policies), active_users: cut(S.active), teams_with_sync_errors: S.syncErrTeams } });
  }
  if (name === 'get_team_breakdown') { ctx.seen.add(a.id); return { agency: a.name, teams: a.teams.map(t => { const s = D.teamStats(a, A, t); if (s && s.last_week_active) s.last_week_active = wkLabel(s.last_week_active); return s; }), teams_started_during_export: a.newTeams }; }
  if (name === 'compare_to_peers') {
    ctx.seen.add(a.id); const p = A.peerStats[a.sizeBucket] || {}, P = x => x == null ? null : D.pct(x);
    return { agency: a.name, size: a.sizeBucket + ' (' + a.seats + ' seats)', healthy_peers: p.healthy, checks_per_policy_percent: { agency: P(a.coverageRecent), peer_median: P(p.coverage) }, reviewed_percent: { agency: P(a.reviewRecent), peer_median: P(p.review) }, seats_active_percent: { agency: P(a.seatUse), peer_median: P(p.seatUse) } };
  }
  return { error: 'Unknown tool.' };
}
const clean = (x, n) => String(x == null ? '' : x).replace(/\s+/g, ' ').trim().slice(0, n);
// Checks one diagnosis. Returns { ok, dx } or { error } with a reason the agent can act on.
function checkDiagnosis(input, ctx) {
  const A = ctx.rules, a = findAgency(A, input.agency); ctx.seen = ctx.seen || new Set();
  if (!a) return { error: 'No agency with that id.' };
  if (!ctx.seen.has(a.id)) return { error: 'Look at ' + a.id + ' with get_agency before recording a diagnosis.' };
  const cause = String(input.cause || ''), C = D.CAUSES[cause];
  if (!C) return { error: 'cause must be one of: ' + causeList.join(', ') + '.' };
  if (!C.ok(a)) return { error: 'The data for ' + a.id + ' does not support ' + cause + '. It needs ' + C.needs + '. Look again and pick the reason the data shows.' };
  const evidence = (Array.isArray(input.evidence) ? input.evidence : []).map(e => clean(e, 200)).filter(Boolean).slice(0, 4);
  const plan = (Array.isArray(input.plan) ? input.plan : [input.plan]).map(e => clean(e, 240)).filter(Boolean).slice(0, 4);
  const message = D.NO_ACTION.includes(cause) ? '' : clean(input.message, 700);
  if (!evidence.length || !plan.length) return { error: 'Give at least one piece of evidence and one plan step.' };
  if (!D.NO_ACTION.includes(cause) && message.length < 40) return { error: 'Write a short message the account owner could send the agency.' };
  const bad = D.checkNumbers(evidence.concat(plan, [message]).join(' \n '), a, A);
  if (bad.length) return { error: 'These numbers are not in the data for ' + a.id + ': ' + bad.slice(0, 6).join(', ') + '. Use only numbers the tools gave you, or leave the number out.' };
  return { ok: true, dx: { id: a.id, cause, confidence: ['high', 'medium', 'low'].includes(input.confidence) ? input.confidence : 'medium', evidence, plan, message } };
}
function describe(n, i, o) {
  if (o && o.error) return n.replace(/_/g, ' ') + ': ' + o.error;
  if (n === 'get_portfolio_summary') return 'Read the portfolio: ' + o.agencies + ' agencies, ' + o.stalled + ' stalled, ' + o.slipping + ' slipping';
  if (n === 'list_flagged_agencies') return 'Listed ' + o.agencies.length + ' of ' + o.total + ' flagged agencies' + (i.owner ? ' for ' + i.owner : '');
  if (n === 'get_agency') return 'Looked at ' + o.agency + ' (' + o.id + ')';
  if (n === 'get_team_breakdown') return 'Checked the teams at ' + o.agency;
  if (n === 'compare_to_peers') return 'Compared ' + o.agency + ' with agencies its size';
  return n;
}

// Every flagged agency gets a row. The agent's diagnosis where it made one, otherwise the rules' guess, marked as such.
function assemble(ctx, dxs, source, summary, answer, note) {
  const A = ctx.rules, by = {}; (dxs || []).forEach(d => { by[d.id] = d; });
  const items = A.flagged.map(a => {
    const d = by[a.id], guess = a.guess, cause = d ? d.cause : guess, tp = D.templatePlan(a, A, cause);
    return { id: a.id, agency: a.name, owner: a.owner, seats: a.seats, status: a.status, flags: a.flags, flagText: flagText(a),
      cause, causeLabel: (D.CAUSES[cause] || { label: 'Unclear from the data' }).label, noAction: D.NO_ACTION.includes(cause), by: d ? 'agent' : 'rules', ruleGuess: guess, overturned: !!d && d.cause !== guess,
      confidence: d ? d.confidence : 'guess', evidence: d ? d.evidence : D.evidenceFor(a, A, cause), plan: d ? d.plan : tp.plan, message: d ? d.message : tp.message };
  });
  const agentItems = items.filter(i => i.by === 'agent');
  // agent's agencies first, in the order it recorded them, then the rest by urgency
  const order = (dxs || []).map(d => d.id); items.sort((x, y) => (order.includes(x.id) ? order.indexOf(x.id) : 1e6 + A.flagged.findIndex(a => a.id === x.id)) - (order.includes(y.id) ? order.indexOf(y.id) : 1e6 + A.flagged.findIndex(a => a.id === y.id)));
  return { source, items, investigated: agentItems.length, overturned: agentItems.filter(i => i.overturned).length, noAction: agentItems.filter(i => i.noAction).length, summary: summary || '', answer: answer || '', note: note || '' };
}
function basePlan(ctx) { return assemble(ctx, [], 'rules', '', '', ''); }

async function runAgent(o) {
  const ctx = { rules: o.ctx.rules, seen: new Set() }, A = ctx.rules, client = o.client || makeClient(o.llm, { fetchImpl: o.fetchImpl, sleep: o.sleep }), maxTurns = o.maxTurns || 12;
  const n = Math.max(1, Math.min(+o.investigate || DEFAULT_INVESTIGATE, 10));
  client.start(SYSTEM, TOOLS, 'Usage export as of ' + A.today + ': ' + A.counts.agencies + ' agencies, ' + A.flagged.length + ' flagged by the rules.\n\n'
    + (o.question ? 'Question from the customer success lead: ' + String(o.question).slice(0, 400) + '\n\nInvestigate the agencies the question is about (up to ' + n + ').' : 'Investigate the ' + n + ' most urgent flagged agencies.') + ' Then record a diagnosis for each and submit your summary.');
  const trace = [], usage = { input: 0, output: 0 }, dxs = [], tries = {}; let done = null;
  for (let t = 0; t < maxTurns && !done; t++) {
    if (client.trim) client.trim(o.maxContextChars || 16000);
    const x = await client.step(); usage.input += x.usage.input; usage.output += x.usage.output;
    if (!x.calls.length) { client.nudge(dxs.length ? 'Call submit_summary now.' : 'Use the tools: start with get_portfolio_summary and list_flagged_agencies.'); continue; }
    const results = [];
    for (const c of x.calls) {
      const input = c.input || {};
      if (c.name === 'submit_summary') { done = input; trace.push({ tool: 'submit_summary', note: 'Wrote the summary' }); results.push({ id: c.id, content: 'Received.' }); continue; }
      if (c.name === 'record_diagnosis') {
        const r = checkDiagnosis(input, ctx), key = String(input.agency || '').toUpperCase(); tries[key] = (tries[key] || 0) + 1;
        if (r.ok) { const i = dxs.findIndex(d => d.id === r.dx.id); if (i >= 0) dxs[i] = r.dx; else dxs.push(r.dx); const a = findAgency(A, r.dx.id); trace.push({ tool: c.name, input, note: 'Diagnosed ' + a.name + ': ' + D.CAUSES[r.dx.cause].label.toLowerCase() + (a.guess !== r.dx.cause ? ' (the rules guessed ' + (D.CAUSES[a.guess] ? D.CAUSES[a.guess].label.toLowerCase() : 'something else') + ')' : '') }); results.push({ id: c.id, content: 'Recorded.' }); }
        else { trace.push({ tool: c.name, input, note: 'Sent back: ' + r.error, rejected: true }); results.push({ id: c.id, content: JSON.stringify({ error: r.error + (tries[key] >= 3 ? ' This is the last try for this agency.' : '') }) }); }
        continue;
      }
      const out = runTool(c.name, input, ctx); trace.push({ tool: c.name, input, note: describe(c.name, input, out) }); results.push({ id: c.id, content: JSON.stringify(out).slice(0, 6000) });
    }
    client.addResults(results);
    if (!done && t === maxTurns - 2) client.nudge('You are almost out of steps. Record any remaining diagnoses and call submit_summary.');
  }
  if (!done && !dxs.length) { const b = basePlan(ctx); b.note = 'The agent did not finish, so these are the rules\' guesses.'; return { plan: b, trace, usage, model: client.label }; }
  const plan = assemble(ctx, dxs, 'agent', clean(done && done.summary, 400), clean(done && done.answer, 600), done ? '' : 'The agent ran out of steps before its summary. Its diagnoses are kept.');
  return { plan, trace, usage, model: client.label };
}
module.exports = { TOOLS, SYSTEM, DEFAULT_INVESTIGATE, runTool, checkDiagnosis, basePlan, assemble, runAgent, findAgency };
