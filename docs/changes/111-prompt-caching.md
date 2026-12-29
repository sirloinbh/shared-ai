# Turn on prompt caching in the tool loop (#111)

Every step of a tool loop paid the full input price for the tools, the system prompt and all earlier tool results.

| File | Change |
|---|---|
| `backend/src/loop.ts` | A cache breakpoint after the system prompt, and the top-level `cache_control`, which moves with the last message. The last allowed step has only the first one: it changes `tool_choice`, which makes the cached messages useless |
| `backend/src/chat.ts`, `service.ts` | The tools of the app the conversation began in stay first. Before, a move to another app changed the order and so the whole prefix |
| `backend/src/usage.ts` | Only a comment: a cache read counts in full in the token limits |

Read on 2026-12-30 in the [prompt caching documentation](https://platform.claude.com/docs/en/build-with-claude/prompt-caching):

- The smallest prompt that is cached is 512 tokens for Opus 5.5, Sonnet 5.5 and Fable 5.2 (the models in `pace.ts`), and Haiku 5.5.
- A 5-minute write costs 1.25 times the input price. A read costs 0.05 times (Opus 5.5, Sonnet 5.5), 0.025 times (Fable 5.2) or 0.1 times (Haiku 5.5). The prices in `pace.ts` match.
- An entry is written only at a breakpoint, and a change of the tools, their order or the system prompt loses everything after it.

## What it should save

Calculated with the prices of Opus 5.5, for a prompt of 10,000 tokens that grows by 2,000 tokens a step (input only):

| Requests in the turn | Before | With caching | Difference |
|---|---|---|---|
| 1 | $0.040 | $0.050 | +25% |
| 2 | $0.088 | $0.062 | -30% |
| 5 | $0.280 | $0.100 | -64% |

A turn without a tool call costs more, unless another turn follows within 5 minutes. These are examples, not measurements.

## Decisions

- The token limits count cache reads in full. They mean the same as before, and nobody can use more than today. The dollar budget (`CLAUDE_CREDIT_BUDGET_USD`) already uses the cache prices.
- Quick capture is not cached: it asks Claude once.

## How to check it in the usage records

After a turn that used a tool, or after the daily review:

```sql
select coalesce(client, 'scheduled') as client, model, count(*) as requests,
       sum(input_tokens) as input, sum(cache_write_tokens) as cache_write, sum(cache_read_tokens) as cache_read
  from ai_usage where error_code is null and created_at > now() - interval '7 days'
 group by 1, 2 order by 1, 2;
```

`cache_read` must be above 0. A client whose `cache_write` stays larger than its `cache_read` mostly sends single
requests and pays more than before.

Verified: `npm run typecheck`, and the `claude`, `chat`, `service`, `insights`, `period-review` and `weekly-review` tests one file at a
time, with a fake Claude client. Not verified: a real cache read, because tests make no paid requests.
