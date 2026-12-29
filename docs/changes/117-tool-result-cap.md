# Limit the size of tool results kept in a conversation (#117)

A tool result went into the prompt and the stored history at any size, and every later step and turn sent it again.

- `runTool` (`backend/src/loop.ts`) replaces a result of more than 40,000 characters with an error that asks for less. A
  tool that changes data already ran, so its long answer becomes "The change was made" and not an error, or Claude would
  make the change again.
- A conversation whose last request had more than 150,000 input tokens (cached ones included) answers 409 like one with 80
  messages. The number comes from the conversation's last `ai_usage` row, so there is no migration.
- 40,000 and 150,000 were chosen, not measured: the first is in the range the issue names, the second leaves room for the
  tool list and several full results. Both are constants (`MAX_RESULT_CHARS`, `MAX_PROMPT_TOKENS`).

Verified: `npm run typecheck`, and the `claude`, `chat` and `service` tests, with a fake Claude client.
