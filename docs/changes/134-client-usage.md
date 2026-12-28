# Record the calling client in usage and limit service chat per caller (#134)

Card: sirloinbh/shared-security#75.

| File | Change |
|---|---|
| `backend/src/db.ts`, `usage.ts`, `claude.ts` | Migration `007_ai_usage_client` adds `ai_usage.client`; each request records it |
| `backend/src/claude.ts`, `config.ts`, `compose.yaml` | A monthly token cap per service caller (`AI_SERVICE_CALLER_MONTHLY_TOKEN_LIMIT`, default 500000) |
| `backend/src/service.ts` | At most 4 chat turns of one caller at once |
| `backend/src/internal-usage.ts` | `clients`: this month's tokens per client |

The migration only adds a column and an index; existing rows are not changed.
