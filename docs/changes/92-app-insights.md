# #92 Write scheduled per-app insights and give them to home

Sub-issue of #89 (central tracking: sirloinbh/project-standards#1718). The owner wants each app to get regular AI insights, stored and sent by Web Push and KakaoTalk (project-standards #1715). This change writes and stores them; home stores and sends them (project-standards #1719).

## Change

| File | Content |
|---|---|
| `backend/src/insights.ts` | 12 jobs (3 daily, 6 weekly, 3 monthly) from the #1718 list; each reads one app through its read-only tools at the review times and stores one insight per job and period; a scheduler runs the due jobs one after another |
| `backend/src/db.ts` | Migration `006_insights` |
| `backend/src/service.ts`, `backend/src/server.ts` | `POST /api/service/insights` and wiring |
| `backend/test/insights.test.ts`, `backend/test/service.test.ts` | Tests |
| `README.md` | The route and the jobs |

## Choices made without asking

- An insight is half the length of the review of the same period at the current pace level.
- The jobs use the same times as the reviews, so the day's Claude work comes in two batches (07:00 and Sunday 20:00).
- When the credit pauses one job, the scheduler stops the rest of that tick; they are tried again 10 minutes later.

## Checks

- `npm test` (backend): all tests pass.
- `npm run typecheck` (backend): passes.
