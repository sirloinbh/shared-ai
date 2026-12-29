# Check the stop reason before offering quick-capture proposals (#114)

Quick capture built proposals from any answer, so one that was cut off could offer a partial last record and drop the rest
of the note without a word.

- Cut off (`max_tokens`, or a full context window): a tool call at the very end is dropped, because it may be partial. A
  call that Claude had already finished stays. `note` says the list may be incomplete.
- `refusal`: no proposals, and `note` says so.
- `max_tokens` went from 2,048 to the chat's 16,000, enough for 10 calls plus thinking. It is a ceiling, not a target.

Verified: `npm run typecheck` and `capture.test.ts`, with a fake Claude client.
