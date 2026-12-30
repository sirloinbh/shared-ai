# Complete the price table and skip days without new records (#165)

The spend estimate missed some prices, and two daily insights paid for Claude on days with nothing to say. The owner
chose both fixes on 2026-12-30 (#89), together with a target of $100 a month.

| File | Change |
|---|---|
| `backend/src/pace.ts` | Prices of Opus 5.6 and Sonnet 5.6, the higher Haiku 5.5 price for a request over 100,000 input tokens (cached or not), and $0.01 per web search. Checked on 2026-12-30 against the [pricing page](https://platform.claude.com/docs/en/about-claude/pricing) |
| `backend/src/db.ts` | Migration 008 adds `ai_usage.web_searches` (default 0). Migration 009 adds `insight_inputs`: per job a SHA-256 digest of the app data the last insight was written from, never the data |
| `backend/src/claude.ts`, `usage.ts` | Each usage row holds the number of web searches |
| `backend/src/insights.ts`, `scheduled-run.ts` | A job can name a check that runs before Claude. No new records: the result is `nothing-new`, nothing is stored, and the app is read again after 3 hours |
| `.env.example`, `README.md` | The budget may be lower than the credit; the skipped days |

Choices:

- `study-log-daily` runs only when a study log exists for yesterday. A review round that is due does not count as a new
  record.
- `mock-trading-daily` runs only when the held securities changed since its last insight. The app serves no other tool, so
  a trade that leaves the same securities, or a new headline, is not seen. The first run after the deploy always happens.
- When the app no longer serves the tool of the check, the job runs as before.
- No Claude request in this service uses web search yet. The count is for the jobs that follow.

Verified: `npm run typecheck`, `npm test` and `npm run build`, with fake apps and fake Claude clients. Both migrations only
add a column and a table.
