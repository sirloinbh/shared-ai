# Offer other users the tools of open apps only (#107)

| File | Change |
|---|---|
| `backend/src/apps.ts`, `loop.ts`, `chat.ts`, `service.ts` | A user who is not the owner is offered only the tools of apps whose mode is `open`; an app not in `APP_MODES` counts as owner-only |
| `backend/src/hub.ts` | The same rule at call time, for every path |
| `backend/src/service.ts` | While the service is open to users, reviews and insights need `actingUser` naming the owner or `system` |
| `backend/src/config.ts`, `server.ts` | `AI_OPEN_TO_USERS=true` is accepted again, with a warning at start |

Nothing changes while `AI_OPEN_TO_USERS` is off.

Consent: a browser session is checked with shared-auth under the name `ai`, so a user who has not accepted the terms is
refused. A service call names `actingUser` only; shared-auth has no way to look up a user's consent by ID, so this relies
on the calling app's own session check.

Verified: `npm run typecheck` and `npm test` in `backend/`: 131 pass.
