# Write tools always need confirmation; the monthly token cap follows the plan

Card: sirloinbh/shared-security#34

## Purpose

With other users, text stored in an app can carry instructions that make the AI call write tools (prompt injection), and one user can run up the Claude bill. The shell already asked before a change (`readOnlyHint: false`) and a flat per-user token limit existed (#77); two gaps remained.

## Changes

- `src/hub.ts`: `readOnlyHint` and `destructiveHint` come from the tool's scope (`<app>:write` is never read-only and is destructive; `<app>:read` is read-only), not from what the app claims. An app that labels a write tool read-only can no longer skip the confirmation, and MCP clients get write tools annotated as destructive.
- `src/chat.ts`: a change that is refused, not answered in time, or whose stream closed is sent as a `tool_call.refused` security event (key `write_not_confirmed`, tool name as detail).
- Cap per plan: the session user carries the plan shared-auth puts in the session; `AI_PLAN_TOKEN_LIMITS` (`free:200000,plus:1000000`) sets the monthly token cap per plan, a plan not listed gets `AI_USER_MONTHLY_TOKEN_LIMIT`. `ClaudeCaller` takes the cap per request (`userTokenLimit`); `/api/chat/usage` shows the plan's cap. A bad value stops the start. Reaching the cap already refuses with a clear message and sends `ai.limit_reached` (#77).
- `compose.yaml`, `.env.example`, `README.md`.

## Verification

- `npm run typecheck`, `npm test`: 117 passed (one unrelated timing flake in `today.test.ts` on the first run, green on rerun).
- New tests: scope decides the annotations; refused and timed-out writes are events and nothing runs; the cap follows the plan (free over, plus under, unlisted gets the default); `AI_PLAN_TOKEN_LIMITS` parsing.

## Not in this change

The cap counts tokens, not dollars. The dollar budget of the shared credit cycle (ADR-0036) is shared-ai#88's area and is unchanged.
