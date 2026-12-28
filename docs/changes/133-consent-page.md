# Lead a user without consent to the consent page (#133)

| File | Change |
|---|---|
| `backend/src/chat.ts` | A `consent_required` refusal answers 403 with `code`, `consentUrl` and a message that names the consent page |
| `backend/src/capture.ts`, `today.ts`, `weekly-review.ts` | The same answer instead of "may not use" |

The app name in the session check (`X-Sirloinbh-App: ai`) came with #107.

The shell in the apps shows `error` as plain text, so the user sees the address but cannot click it. A link needs a
change in the design system's AI shell.

Verified: `npm run typecheck` and `npm test` in `backend/`.
