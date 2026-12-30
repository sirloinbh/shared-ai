# Coding problem of the day (#168)

The third job of the seven the owner chose on 2026-12-30 (#89). On working days the owner gets three hints for one
algorithm problem from their list in study-log, and a review of a solution they recorded since the last working day.

| File | Change |
|---|---|
| `backend/src/insights.ts` | The job `study-log-coding-daily`: Opus 5.6, medium, one Claude request, cap $5 per credit cycle (estimate $3.34 a month). A check can now give its answer to the prompt (`inPrompt`), so Claude reads nothing else |

Choices:

- study-log picks the problem (sirloinbh/study-log#851): a problem whose target date has come first, else one step along
  the list per working day. Here only the date is sent.
- The same answer as last time (the same problem and no new attempt) makes no Claude call.
- Claude gives hints, not the solution.
- Until study-log serves the tool, the job does not run (`no-tools`), so the order of the two deploys does not matter.

Verified: `npm run typecheck`, `npm test`, `npm run build`, with a fake app and a fake Claude.

After the first week the real cost is compared with the estimate on #168.
