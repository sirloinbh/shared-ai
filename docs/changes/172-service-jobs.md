# Jobs of service callers (#172)

An app's backend can now run a named job on `POST /api/service/chat`. Each job has a fixed model, effort and dollar cap.
news-digest needs this for the jobs the owner chose on 2026-12-30 (#89).

| Job | Model | Estimate a month | Cap per credit cycle |
|---|---|---|---|
| `news-digest-summary` | Sonnet 5.6 | $6.60 | $10 |
| `news-digest-brief` | Opus 5.6 | $6.00 | $9 |
| `news-digest-deep-read` | Fable 5.2 | $9.46 | $14 |
| `news-digest-security-brief` | Opus 5.6 | $7.80 | $12 |

| File | Change |
|---|---|
| `backend/src/service-jobs.ts` | New: the list of jobs and their system prompt |
| `backend/src/service.ts` | `job` in the chat body; no tools and no conversation for a job; 403 `job_off` |
| `backend/src/claude.ts`, `backend/src/usage.ts` | The dollar cap of a job, checked before each request; its rows do not count against the caller's token limit |
| `backend/src/insights.ts` | `AI_JOBS_OFF` accepts the ids of service jobs |

Choices:

- The caller sends the name of a job, not a model. The price of a job is then decided in one place, and a caller cannot
  raise it.
- The list is in the code and not in the environment, like the fixed insight jobs (ADR-0038), so the server needs no new
  setting. `AI_JOBS_OFF` is the switch for both kinds.
- A service chat normally sends every readable tool to Claude. A job sends none, which also lowers its cost.
- Nothing runs until news-digest asks for a job.

Verified: `npm run typecheck`, `npm test`, `npm run build`, with a fake Claude.
