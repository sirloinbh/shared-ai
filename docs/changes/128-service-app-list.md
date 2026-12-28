# Apply a service token's app list to reviews and insights (#128)

Card: sirloinbh/shared-security#71.

| File | Change |
|---|---|
| `backend/src/service.ts` | A caller with an app list gets 403 from `/service/weekly-review` and `/service/review` |
| `backend/src/insights.ts`, `backend/src/server.ts` | `insightsSince` filters by the caller's apps in SQL, so the limit of 100 counts only visible rows |
| `backend/test/service.test.ts`, `backend/test/insights.test.ts` | A limited caller on all three routes, and the SQL filter |
| `README.md`, `.env.example` | What the app list limits |

`home` reads the weekly review, so its entry in `AI_SERVICE_TOKENS` must have no app list (`home:<token>`, as documented).
