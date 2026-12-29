# Tell an app that is down apart from an unknown tool (#119)

One failed list refresh removed an app's tools for up to 3 minutes. Service callers then got a 404 that looks permanent, the
Today cards lost the app, and an app's own 401 looked like a refused service token.

- The hub keeps the last tool list of each app (`downTools`) and knows which configured app a tool name belongs to
  (`downApp`, by its prefix, so it also works for an app that never answered since the start). The list offered to Claude
  and to MCP clients is unchanged: an app that is down is not in it.
- `/api/service/tools/:tool`: 503 with `Retry-After: 60` for an app that does not answer. The caller's app list and the
  owner-only rule are checked first. A change that may have been made gets no `Retry-After`.
- An app's 401 or 403 becomes a 502 with a message that names the app.
- `collectCards` adds an error card for an app that served `today_summary` before and is down now. What an app served is
  kept in memory, so after a restart of shared-ai an app that is still down has no card until it answered once.

Verified: `npm run typecheck`, and the `hub`, `service`, `today` and `mcp` tests against a fake app.
