# Stop storing chat rows nobody needs (#106, part 1)

`chat_conversations` got a row for every one-off service call and for first turns that were refused. The callers
(`news-digest`, `dev-career-portfolio`) never send a `conversationId`, so those rows were never read again.

| File | Change |
|---|---|
| `backend/src/service.ts` | A call without `conversationId` stores nothing, also when it fails. A stored conversation still continues |
| `backend/src/chat.ts` | The row is made after the length, busy and concurrency checks. If that insert fails, the turn's slot is freed and the answer is a 500 |
| `README.md` | Says what is stored, and that a `user.deleted` handler is needed before `AI_OPEN_TO_USERS` |

This part deletes nothing. The daily job that deletes old conversations is part 2, because it needs the owner's decision.

Verified: `npm run typecheck`, and the `service` and `chat` tests, with a fake Claude client.
