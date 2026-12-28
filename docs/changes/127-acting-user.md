# Name the user in service API calls (#127)

Card: sirloinbh/shared-security#70.

| File | Change |
|---|---|
| `backend/src/service.ts`, `backend/src/server.ts` | `/service/chat` and `/service/tools/:tool` take `actingUser` (a user ID or `system`). Another user's ID is 403 while `AI_OPEN_TO_USERS` is off; when on, the call is signed for that user |
| `backend/test/service.test.ts` | Tests for owner, other user, `system`, missing and open mode |
| `README.md` | The field, and that callers must send it before sign-up opens |

A missing field stays accepted (and logged) only while `AI_OPEN_TO_USERS` is off, so current callers keep working and no date has to be remembered. Follow-ups: news-digest and dev-career-portfolio send the field.
