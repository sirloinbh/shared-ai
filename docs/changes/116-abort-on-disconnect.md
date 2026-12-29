# Stop a chat turn when the client disconnects (#116)

Closing the stream did not stop the tool loop: Claude requests went on, and the conversation stayed busy until the turn
ended. The Claude client also used the SDK's default timeout and retries.

| File | Change |
|---|---|
| `backend/src/chat.ts`, `service.ts` | `goneSignal` aborts when the response closes before it was finished; both chat routes pass it to the loop. An aborted turn keeps its finished steps and logs no error |
| `backend/src/loop.ts` | The signal is checked before each Claude request and each tool call. Calls that did not run get an error result, so the history can be continued |
| `backend/src/hub.ts` | An abort stops a read, never a change that is already running |
| `backend/src/claude.ts`, `server.ts` | The signal reaches the SDK; a stopped request has the code `aborted`. The client waits 8 minutes and retries once (SDK defaults: 10 minutes, 2 retries) |

Choices:

- The AI shell aborts too and does not finish in the background. It closes the stream only when the user starts a
  new conversation or leaves the page, and it has no way to show an answer that arrives later.
- 8 minutes, because an answer of 16,000 tokens is not streamed and can take several minutes. One retry, because a retry
  can pay for the whole prompt again.

Limit: Claude may bill a stopped request, but it reports no token count, so the row has 0 tokens and the monthly limits
do not see it. The turns-per-minute limit still holds for users other than the owner.

Verified: `npm run typecheck`, and the `chat`, `service`, `hub` and `claude` tests one file at a time. CI runs the full suite.
