# Interview questions and a case study from the owner's own code (#166, #167)

Two of the seven jobs the owner chose on 2026-12-30 (#89). Both read the pull requests the owner merged in public GitHub
repos and store an insight, which home shows and sends like the others. The rules for new jobs are in
[ADR-0038](https://github.com/sirloinbh/project-standards/blob/main/docs/adr/0038-credit-b-target-and-chosen-jobs.md).

| Job | When | Model | Estimate | Cap per cycle |
|---|---|---|---|---|
| `home-interview-daily` | Monday to Friday from 07:00, for yesterday (Monday: Friday to Sunday) | Opus 5.6, medium | $8.80 | $13 |
| `dev-career-portfolio-case-study-weekly` | Sunday from 20:00, with the catch-up of the weekly review | Fable 5.2, high | $11.18 | $17 |

| File | Change |
|---|---|
| `backend/src/github.ts` | Lists merged pull requests and reads one, without a token, so GitHub returns public data only. The list also drops repos that are private or forks, and bots |
| `backend/src/insights.ts` | The two jobs, working days, `jobsOn` |
| `backend/src/scheduled-run.ts`, `pace.ts` | A fixed plan, and a cap per job from the `ai_usage` rows with its page; the new result `capped` |
| `backend/src/config.ts`, `compose.yaml`, `.env.example` | `AI_JOBS_OFF` |

Choices:

- The cap is about one and a half times the estimate. It is checked before a run, so the run that crosses it still
  finishes.
- The pace does not change these jobs, but it still stops them when 90% of the target is spent.
- Interview questions use `feat` and `fix` pull requests, the case study only `feat`. At most 350 titles are listed, shared
  equally by the days, because some days have more than 400 merged pull requests.
- Claude can read only a pull request of the list: at most 6 for the questions and 12 for the case study. This also stays
  within the 60 requests an hour that GitHub allows without a token.
- Public holidays count as working days.

Verified: `npm run typecheck`, `npm test`, `npm run build`, with a fake GitHub and a fake Claude. The reader was also run once
against GitHub without Claude: it listed 114 pull requests of 17 repos for 2026-12-29 and read one.

After the first week the real cost is compared with the estimate on #166 and #167.
