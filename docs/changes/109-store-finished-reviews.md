# Store a review or insight only when Claude finished it (#109)

The scheduled jobs stored any text that was not empty, also text cut at `max_tokens` or the sentence beside a tool call
at the step limit. The stored row then blocked a second run for that period.

| File | Change |
|---|---|
| `backend/src/scheduled-run.ts` (new) | One run-and-store helper for the weekly review, the daily and monthly reviews and the insights. It stores only on `end_turn`; anything else is `unfinished`, logged with its stop reason |
| `backend/src/loop.ts` | The last allowed request has `tool_choice: none` and a line that asks for the final answer, for chat too. The result carries `stepLimit` |
| `backend/src/pace.ts` | The plan sets the effort: `medium` on and ahead of the pace, `high` behind it |
| `backend/src/weekly-review.ts`, `period-review.ts`, `insights.ts` | Use the helper. `max_tokens` is 16000; the prompt sets the length |

Choices:

- Effort was not set before, so each model used its default (Opus 5.5 `medium`, Sonnet 5.5 and Fable 5.2 `high`, from the
  Claude API reference). Only Sonnet, used when the credit is spent too fast, changes: from `high` to `medium`.
- An unusable answer (`empty` or `unfinished`) is tried twice, not three times, because each try pays for the whole
  loop. A failed request is still tried three times.
- Rows stored before this change are not touched.

Verified: `npm run typecheck`, and the `insights`, `weekly-review`, `period-review`, `claude`, `chat` and `service` tests
one file at a time, with fake Claude clients.
