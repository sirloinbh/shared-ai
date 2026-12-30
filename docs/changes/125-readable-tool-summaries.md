# Readable tool summaries, docs that match the code, and test ports (#125, #121, #158)

| File | Change |
|---|---|
| `backend/src/summary.ts` | New. The `summary` of a tool call was the first 300 characters of the raw JSON. Now a change names the app, the tool and its input values, a read gives the number of results, and a failure gives its reason (#125) |
| `backend/src/chat.ts`, `service.ts`, `capture.ts`, `loop.ts` | Use it. `onToolResult` also gets the tool. Claude still gets the raw result |
| `README.md`, `.env.example`, `AGENTS.project.md`, comments | The token claims, the internal usage answer, the write tools of a service caller, where token digests are made, and the managed test verifier are described as the code has them (#121) |
| `backend/test/listen.ts` and the tests that start a server | A test server gives back a port that `fetch` refuses and takes another. Windows may hand out such a port, and the test then failed with "bad port" (#158) |

Choices:

- A change is summed up from its input, not from the app's answer: every app answers in its own shape, and the input is
  what the user allowed.
- The `scope` of the `limit` event (#121) was already sent and tested, so only the documentation needed work.

Verified: `npm run typecheck`, and the 16 test files that use the changed code or the port helper, one file at a time. CI
runs the full suite.
