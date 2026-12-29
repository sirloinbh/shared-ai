# Save chat history when a turn fails after tools ran (#110)

A chat turn was stored only when every Claude request in it succeeded. When a request failed after an approved write,
the turn was lost, and asking again could write the same record twice.

| File | Change |
|---|---|
| `backend/src/loop.ts` | `onProgress` hook after each round of tool results: the history so far, and whether a write ran (`made`), may have run (`unknown`), or neither |
| `backend/src/chat.ts`, `service.ts`, `chat-store.ts` | A failed turn stores the last complete history. The `error` or `limit` message says when a change was, or may have been, made |
| `backend/src/hub.ts` | A write that times out or loses its connection answers that the outcome is unknown. A refused connection or an unknown host still says "did not answer", because the request never arrived |

Choice: the warning is part of `message`, not a new event field, because the shell in the apps shows `message` as it is.

A failure before any tool round still stores nothing.

Verified: `npm run typecheck`, and `chat`, `service`, `hub` and `claude` tests one file at a time. CI runs the full suite.
