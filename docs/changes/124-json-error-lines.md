# Log shared-ai errors as JSON so the daily report counts them (#124)

The daily report and the deploy script count lines with `"level":"error"`, but shared-ai wrote plain text, so its error
count was always 0.

| File | Change |
|---|---|
| `backend/src/log.ts` (new) | `logError(event, err, fields)` writes one JSON line with the error's class and short code, never its message |
| chat, service, capture, scheduled jobs, hub, `ClaudeCaller`, internal usage, pool | Use it for their failure lines |
| `backend/src/app.ts` | An error no route caught is one JSON error line and a JSON 500. Before, Express wrote a stack trace the report does not count. A bad or too large body is a JSON 400 or 413 and is not logged |

Choices:

- An app that drops out of the hub is `warn`, not `error`: a normal deploy of that app would otherwise fail the report.
- A reached budget is not an error line. It is already a security event (`ai.limit_reached`).
- The start-up warnings and the security-event send failures stay plain text.

After this change the report can show errors for shared-ai for the first time. That is the purpose, not a new fault.

Verified: `npm run typecheck`, and the `chat`, `service`, `claude`, `hub`, `db`, `capture`, `insights`,
`weekly-review`, `period-review`, `internal-usage` and `app` tests one file at a time.
