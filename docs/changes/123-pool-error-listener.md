# Add an error listener to the database pool (#123)

An idle connection dropped by a database restart ended the API process, and with it the turns in progress, the waiting
confirmations and the capture proposals.

`createPool` in `backend/src/db.ts` now makes the pool: it writes one JSON error line (`db_connection_lost`, with the
error's name and code, never its message) and keeps running, and a connection that does not open in 5 seconds fails, so
`/api/health` answers 503 instead of hanging.

The 5 seconds cover opening a connection and waiting for a free one. They do not limit a running query.

Verified: `npm run typecheck` and the new `test/db.test.ts`, which emits the pool error and connects to a server that
never answers. No real database was restarted.
