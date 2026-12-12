# Policy check queue

Built for an insurance agency's account managers. A policy check compares the issued policy with what was quoted and sold. When checks slip, clients sit exposed and the agency carries the errors and omissions risk. This takes a policy export and ranks the unchecked policies.

## What it does
- Reads a CSV export. Needs a policy number and an effective date. Uses insured, carrier, line, premium, status, date checked, reviewer and issues found when present. Headers can be in your own words.
- Puts unchecked policies in four groups: in force 30+ days, in force, starting in 14 days, starting later. Premium, days exposed and past problem rates on the carrier set the order inside a group.
- Shows where past checks found problems, by carrier and line (only with at least 5 checked policies).
- An AI agent reads the queue with tools and orders the first 15. The server checks every id, keeps the group order, and assigns reviewers only from names in the file.

## Run it
```
npm test
npm start        # builds docs/ and serves it with the API on PORT (default 8787)
```
The page works with no backend (rule-based). For the agent set `GROQ_API_KEY` (or `LLM_PROVIDER=openai`, `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL`) on the host as a secret. Optional: `ACCESS_CODE`, `ALLOWED_ORIGIN`, `RUNS_PER_HOUR`.

## Honest limits
- Line weights (umbrella and cyber count more than general liability) are a fixed table in `lib/domain.js`, not learned.
- Dates for an uploaded file are compared with the visitor's date. The sample is pinned to Dec 11, 2026.
- It never writes back to an agency management system.
