# Name the limit in every 413 (#120)

#146 and #147 already gave the API a final error handler. Two gaps were left: the 413 of the routes outside `/api/service`
did not say what the limit is, and no test covered a failing store.

- `onError` in `backend/src/app.ts` reads the limit from the body parser's error: `The request body must be at most 32 kB`,
  the same words as the service routes use.
- Tests: a large body on `/api/chat` is a JSON 413 and not logged; a store that fails while a conversation is loaded is a
  JSON 500 with one log line that holds neither the prompt nor the database's message.

Verified: `npm run typecheck` and the `chat` tests.
