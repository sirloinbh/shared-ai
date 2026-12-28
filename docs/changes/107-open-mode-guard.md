# Name the app in session checks and refuse AI_OPEN_TO_USERS for now (#107)

| File | Change |
|---|---|
| `backend/src/session.ts`, `chat.ts` | The session check sends `X-Sirloinbh-App: ai`; a 403 is a clear refusal instead of "does not answer" |
| `backend/src/config.ts` | The service does not start with `AI_OPEN_TO_USERS=true` |

Still needed before the flag can be allowed: each app's mode in the generated app list (a project-standards change), and
a filter that offers non-owners the tools of open apps only.
