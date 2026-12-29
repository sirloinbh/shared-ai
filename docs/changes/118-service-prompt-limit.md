# Give service chat its own prompt size limit (#118)

`/api/service/chat` used the AI shell's limits (8,000 characters, 32 kB), but `dev-career-portfolio` sends up to 60,000
characters and got a bare 400 or 413.

| File | Change |
|---|---|
| `backend/src/service.ts` | `/api/service/chat` takes 60,000 characters and a 256 kB JSON body (60,000 Korean characters are 180 kB). The 400 and 413 texts name the field and the limit, and both are in the request log |
| `backend/src/chat.ts` | The body schema takes its limit as a parameter; `/api/chat` keeps 8,000 characters |

The other service routes keep 32 kB. The monthly token limit per caller is unchanged and still bounds the cost.

Verified: `npm run typecheck`, and the `service` and `chat` tests with 30,000 and 60,000 Korean characters, with a fake
Claude client.
