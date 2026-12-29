# Catch up the weekly review and insights after Sunday evening (#112)

The weekly review and the weekly insights could only be written on Sunday from 20:00 to 24:00, and three failures within
about 20 minutes, or one spent budget, ended the week.

- `reviewWeek` returns the week that ended last from Sunday 20:00 until Wednesday 20:00 (Asia/Seoul). The stored row still
  stops a second run. The weekly insights use the same function.
- `Attempts` (`backend/src/scheduled-run.ts`) counts tries for all three schedulers. `budget` is no longer final for the
  weekly review.
- A failure before Claude gave any answer costs nothing and is the new result `unreachable`. It is not counted, and is tried
  again after 5, 10, 20 ... minutes, at most 6 hours. This includes a database that does not answer.
- Still counted: a failure after a paid answer, a timeout (Claude may have worked on it), and a 4xx other than 429, which
  would fail the same way each time.
- When one insight job is `unreachable`, the others wait for the next tick, so an outage writes one error line and not twelve.

Limit: tries are kept in memory, so a restart gives a failing period three new ones, now over three days.

Verified: `npm run typecheck`, and the `scheduled-run`, `weekly-review`, `period-review` and `insights` tests, with a fake
Claude client and a fake clock.
