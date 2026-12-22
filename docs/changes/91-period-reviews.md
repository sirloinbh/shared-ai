# #91 Write reviews for a day, a week or a month

Sub-issue of #89 (central tracking: sirloinbh/project-standards#1718; card "shared-ai: period review" of #1712 phase 4). The home assistant plans a daily brief, a weekly review and a monthly review, and ADR-0036 adds a Claude summary to all three, sized by the pace of the credit cycle (#90).

## Change

| File | Content |
|---|---|
| `backend/src/period-review.ts` | Daily review (from 07:00 Seoul, for yesterday) and monthly review (from 09:00 on the 1st, for the past month), stored once per period, with a scheduler that tries a failing period at most 3 times |
| `backend/src/pace.ts` | `planFor` and `currentPlan`: the level picks the model (Sonnet 5.5, the configured model, Fable 5.2), the word limit and the number of requests; `stop` pauses |
| `backend/src/weekly-review.ts` | The weekly review follows the same plan and pauses when the credit is spent |
| `backend/src/db.ts` | Migration `005_period_reviews` |
| `backend/src/service.ts` | `POST /api/service/review` with a period |
| `backend/src/server.ts` | Starts the scheduler and wires the route |
| `backend/test/period-review.test.ts`, `backend/test/service.test.ts` | Tests |
| `README.md` | Routes and the jobs |

## Choices made without asking

- Day and month reviews get a new table, `period_reviews`. The weekly review keeps `weekly_reviews` and its routes, so nothing moves and home keeps working. The issue proposed copying the weekly rows into the new table; that was left out because nothing needs it yet.
- The monthly review of the past month is also due later in the month when the 1st was missed; the stored row stops a second run.
- Word limits per level: day 120/200/350, week 200/300/500, month 300/500/800; requests 8/12/20.

## Checks

- `npm test` (backend): 106 tests pass.
- `npm run typecheck` (backend): passes.
