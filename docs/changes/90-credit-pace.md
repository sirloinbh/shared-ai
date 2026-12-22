# #90 Pace Claude spend against the monthly credit cycle

Sub-issue of #89 (central tracking: sirloinbh/project-standards#1718). ADR-0036 in project-standards says credit B ($200 a month, renews on the 20th) pays for app features, and scheduled jobs follow a pace so that the credit is nearly used up by the end of each cycle.

## Change

| File | Content |
|---|---|
| `backend/src/pace.ts` | Price table (Claude pricing page, 2026-12-22), cost of usage, credit cycle bounds in Asia/Seoul, spend since the cycle start, and the pace level `high`, `normal`, `low` or `stop` with a 10% reserve |
| `backend/src/claude.ts` | With a credit set, the shared budget check uses the dollars of the cycle instead of the tokens of the calendar month |
| `backend/src/config.ts`, `.env.example`, `compose.yaml` | `CLAUDE_CREDIT_BUDGET_USD` and `CLAUDE_CREDIT_CYCLE_DAY` (optional) |
| `backend/src/internal-usage.ts` | `credit` in the answer: cycle, spend, target, daily target, level |
| `backend/test/pace.test.ts`, `backend/test/internal-usage.test.ts` | Tests |
| `README.md` | The budget line mentions the credit cycle |

## Choices made without asking

- A model not in the price table costs as much as Fable 5.2, so the estimate errs high.
- The level band is 10% of the usable budget around the target.
- The settings are optional: without them nothing changes.

## Checks

- `npm test` (backend): 99 tests pass.
- `npm run typecheck` (backend): passes.
