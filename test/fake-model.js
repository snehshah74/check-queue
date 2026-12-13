'use strict';
// Scripted stand-in for an OpenAI-compatible model API, for the browser test only. Not a real model.
// Start the app with LLM_PROVIDER=openai LLM_BASE_URL=http://127.0.0.1:5702 to use it.
const http = require('http');
const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const steps = [
  [call('t1', 'get_portfolio_summary', {}), call('t1b', 'list_flagged_agencies', { limit: 10 })],
  [call('t2', 'get_agency', { agency: 'A001' }), call('t2b', 'get_agency', { agency: 'A005' })],
  [call('t3', 'get_team_breakdown', { agency: 'A005' })],
  // the first try on A005 is wrong on purpose: the server should send it back
  [call('t4', 'record_diagnosis', { agency: 'A001', cause: 'integration_broken', confidence: 'high', evidence: ['Sync errors since the week of Nov 2'], plan: ['Ask the admin to reconnect the sync.', 'Re-run checks for policies issued while it was down.'], message: 'Hi, Policy Check has not received policies from your management system since the week of Nov 2. Could your admin reconnect it? I can walk them through it in a 15-minute call.' }),
   call('t4b', 'record_diagnosis', { agency: 'A005', cause: 'integration_broken', evidence: ['Sync errors'], plan: ['Reconnect the sync.'], message: 'Hi, please reconnect your sync so checks flow again.' })],
  [call('t5', 'record_diagnosis', { agency: 'A005', cause: 'volume_dip', confidence: 'high', evidence: ['Policies written down 58%', 'Last sync error the week of Nov 9, none since'], plan: ['No retraining. Look again in 4 weeks.'] })],
  [call('t6', 'submit_summary', { summary: 'One agency needs its sync reconnected. Another is writing less business and needs nothing.', answer: 'Start with Pioneer Group Benefits & Insurance.' })],
];
http.createServer((req, res) => { let body = ''; req.on('data', c => body += c); req.on('end', () => {
  const m = JSON.parse(body), nt = m.messages.filter(x => x.role === 'assistant').length;
  res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: null, tool_calls: steps[Math.min(nt, steps.length - 1)] } }], usage: { prompt_tokens: 50, completion_tokens: 20 } }));
}); }).listen(+process.env.FAKE_PORT || 5702);
