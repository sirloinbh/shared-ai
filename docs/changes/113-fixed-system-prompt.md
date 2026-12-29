# Keep the system prompt fixed for the life of a conversation (#113)

The chat rebuilt the system prompt with the date, app and page on every turn while it replayed Claude's thinking blocks.

**What the Claude API reference says** (Claude Code's bundled `claude-api` reference, read 2026-12-30; no live request was made):

- A thinking block is bound to the `system` prompt, the `tools` (name, description and schema) and every message before it.
- On Claude Opus 5.5 (the configured model) a replayed block that no longer fits might or might not be refused with a 400.
  On Claude Opus 5.6 and Sonnet 5.6 it is a 400 on every account.
- Removing all thinking blocks from the history is allowed. The alternative is
  `thinking.block_binding.prefix_mismatch_behavior: "drop_block"` with a beta header.

**What changed**

- `SYSTEM_PROMPT` is constant. `userTurn` puts the date, the app and the page in a `<context>` block before the user's text,
  and both are stored, so an old turn is replayed as it was sent.
- `withoutThinking` drops the thinking of earlier turns when a new turn starts. Within a turn it stays.

Dropping was chosen over `drop_block`: the tools also change when an app drops out of the hub, stored conversations were made
with the old prompts, and it needs no beta header that could not be tried here. The cost is that Claude does not see its
earlier reasoning in a later turn; the answers, tool calls and results stay.

Verified: `npm run typecheck`, and the `chat`, `service` and `claude` tests, with a fake Claude client.
