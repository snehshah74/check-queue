# Adoption Radar

Outmarket sells Policy Check to 300+ insurance agencies. Its job ads say the team needs to "identify where adoption has stalled." This is an agent that does that from a weekly usage export: it finds the agencies that are slipping, works out why, and drafts a short plan and a note for the account owner.

## The problem
A drop in checks can mean very different things. The sync with the agency's management system broke. Checks are being run but nobody reviews them. One team went quiet. The agency never got past a few seats. Or nothing is wrong at all: the agency wrote less business this month, or a team was renamed. Each needs a different response, and a wrong guess wastes the account owner's call.

## What the agent does
1. Reads the portfolio and the agencies the rules flagged (checks down, no checks for 2+ weeks, checks not reviewed, a team gone quiet, few seats active, sync errors).
2. Picks the most urgent ones, or the ones your question is about, and investigates each with tools: the 12-week trend, a team breakdown, and a comparison with healthy agencies of the same size.
3. Tests the likely reasons before settling. An old sync error that cleared is not the cause. Fewer policies written with checks per policy holding is a volume dip, not lost adoption. A team that went quiet while a new team started is a move.
4. Records a diagnosis per agency: reason, evidence, a 1 to 3 step plan, and a draft note. Nothing is sent.

The server checks every diagnosis and sends it back to the agent when it fails: the agency must have been looked at first, the reason must be one the data supports, and every number must come from the export. On the 320-agency sample the simple rules guess wrong on 13 of 74 flagged agencies; those are the ones the agent is there to catch.

Tools: `get_portfolio_summary`, `list_flagged_agencies`, `get_agency`, `get_team_breakdown`, `compare_to_peers`, `record_diagnosis`, `submit_summary`.

## Run it
```
npm test         # 44 tests, no key needed
npm start        # builds docs/ and serves the page and API on PORT
```
It runs out of the box on a made-up book of 320 agencies over 12 weeks. With no model key you get the rules' guesses. To turn the agent on, set one free key on the host, never in the repo:
- `GEMINI_API_KEY` from Google AI Studio (used first; model `gemini-flash-latest`). Check your free limits in AI Studio.
- or `GROQ_API_KEY` (model `openai/gpt-oss-120b`, free tier is 8,000 tokens a minute, so a run is slower).

Optional: `ACCESS_CODE`, `ALLOWED_ORIGIN`, `RUNS_PER_HOUR`, `AGENT_AGENCIES` (default 5), `LLM_MODEL`.

## Deploy on Cloudflare
```
npm run build
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put ACCESS_CODE
npx wrangler deploy
```
`worker.js` serves the page from `docs/` and runs the agent at `/api/agent`. The Worker waits on the model without using CPU time, so a minute-long run fits the free plan.

## Your own data
Upload a CSV with one row per agency, team and week. It needs agency, week and checks run, and uses account owner, team, seats, active users, policies written, checks reviewed, reviewers active and sync status when present. Headers can be in your own words.

## How this maps to the forward-deployed role
It is the work a forward-deployed engineer does with a customer's data: turn a raw usage export into a list of which agencies to call, why, and what to say, with the reasoning shown and checked so a customer success lead can trust it.

## Honest limits
- The sample is invented, with problems planted in it. Real thresholds should be tuned on real usage.
- The reasons are a fixed list in `lib/domain.js`. Anything else comes back as unclear.
- It drafts notes and never sends them.
