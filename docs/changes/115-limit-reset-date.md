# Give the real reset date in the AI limit message (#115)

With a credit cycle set, the shared budget renews on the cycle day, but the chat, the service chat and quick capture all
said "at the start of next month".

- `BudgetExceededError` carries `resetsAt`: the end of the credit cycle for the credit budget, the next UTC month for the
  token limits (shared, per user, per caller).
- One helper, `limitMessage` (`backend/src/claude.ts`), builds the text for all three routes and names the day in Seoul
  time, for example "It resets on January 20, 2027."
- The `limit` event and capture's 429 body also have `resetsAt` (ISO time).
- A service call that hits a user's own limit now says so, as the AI shell already did.

Verified: `npm run typecheck`, and the `claude`, `pace`, `chat`, `service` and `capture` tests, with a fake Claude client.
