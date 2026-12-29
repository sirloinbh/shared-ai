# Close unanswered tool_use blocks when a response is cut off (#108)

When an answer stopped at `max_tokens` or with a refusal while it held a tool call, the call was stored without a
result. The Messages API then rejected every later turn of that conversation, and the client saw a normal `done`.

| File | Change |
|---|---|
| `backend/src/loop.ts` | Such calls never run and get an error result. An answer that is empty or ends in thinking is closed with a short text in the history. The loop returns `stopReason` |
| `backend/src/chat.ts` | `done` carries `stopped` (`max_tokens` or `refusal`), and a sentence is sent as `text`, which the shell already shows |
| `backend/src/service.ts` | `done` carries `stopped` only, because a backend may use the text as it is |
| both | `max_tokens` 4096 to 16000: thinking counts against it. Requests are not streamed, so it stays below the SDK's timeout limit |

Verified: `npm run typecheck`, and the `claude`, `chat` and `service` tests one file at a time, with fake Claude clients.
