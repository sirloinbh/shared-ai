# shared-ai

One AI service for every daysofme app ([ADR-0017](https://github.com/sirloinbh/project-standards/blob/main/docs/adr/0017-ai-service-mcp-and-shell.md), [ADR-0019](https://github.com/sirloinbh/project-standards/blob/main/docs/adr/0019-claude-call-tracking-without-gateway.md)). It runs at `https://ai.daysofme.com` on the shared server, next to the apps.

- **Tool hub.** On start and every 3 minutes it reads each app's tool list from `GET http://<app>-api:<api port>/internal/tools` over the private Docker network `shared-ai`, and calls a tool with `POST /internal/tools/<name>`. An app that does not answer drops out until it answers again. The tools, their scope check, and their audit rows stay in the apps ([docs/ai-tools.md](https://github.com/sirloinbh/project-standards/blob/main/docs/ai-tools.md)).
- **Signed internal calls.** Every call carries a JWT signed here (EdDSA, Ed25519, valid 60 s): `iss` `shared-ai`, `aud` the app, `sub` the owner, `client`, `scope` (the one scope the called tool needs), `tool` (the tool's name, or `@list` for the tool list), and `jti` (a new ID per token, so an app accepts each token once). Apps check it with the public key. A client's own token is never forwarded.
- **Integrated MCP server.** One MCP server ([`@modelcontextprotocol/server`](https://www.npmjs.com/package/@modelcontextprotocol/server) v2) lists every app's tools as `<app>__<tool>`, for example `workout_memo__list_workouts`. Stage 1 is stdio over SSH (below).
- **Claude usage.** Every Claude request goes through one caller that first checks the monthly token budget (`AI_MONTHLY_TOKEN_LIMIT`, summed from `ai_usage` for the UTC calendar month; with `CLAUDE_CREDIT_BUDGET_USD` set, the estimated dollars of the credit cycle instead, see `src/pace.ts` and project-standards ADR-0036) and then writes one `ai_usage` row: conversation, user, app and page, model, input, output, cache read and cache write tokens, latency, stop reason, tool call count, web search count, error code. No prompt or answer text. The AI shell's `POST /api/chat` uses it (below).
- Express 5, PostgreSQL 17, Node 24. Tables are created by `dist/migrate.js` before the server starts.

## Endpoints

| Path | What it does |
|---|---|
| `/api/health` | 200 `{ status: "ok", apps: [...] }` with the apps whose tools the hub holds; 503 when the database does not answer |
| `POST /api/chat` | One AI shell turn, answered as a server-sent event stream (below). Needs the shared sign-in session of the owner, the header `X-Requested-With: ai-shell`, and a Claude key |
| `POST /api/service/chat` | The same turn as `/api/chat` for an app's backend, with a service token (below). Read-only tools only, no confirmation |
| `POST /api/service/tools/:tool` | One read-only tool called directly by an app's backend: `{ input }` answers `{ result }`. `:tool` is the hub name, for example `cert_manager__list_earned_certifications` |
| `POST /api/service/weekly-review` | The latest weekly review for an app backend with a service token: `{ review: { weekStart, weekEnd, body, createdAt } | null }`. No cookie; same token, throttle and refusals as the other service routes (project-standards #1316: home pushes when a new review exists) |
| `POST /api/service/review` | `{ period: 'day' | 'week' | 'month' }` → the latest review of that period, `{ review | null }` (day and month: `{ period, start, end, body, model, createdAt }`). Same token, throttle and refusals as the other service routes. Jobs in this service write the daily review from 07:00 Asia/Seoul for yesterday and the monthly one from 09:00 on the 1st for the past month into `period_reviews` (#91); the pace of the credit cycle (`src/pace.ts`) picks the model, length and number of requests, and pauses the reviews when the usable credit is spent |
| `POST /api/service/insights` | `{ since: ISO time in UTC }` → `{ insights: [{ job, app, period, start, end, title, body, model, createdAt }] }`, created after `since`, oldest first, at most 100. To poll, send the newest `createdAt` back as `since`; `(job, start)` names one insight, so use it as the key to skip one you already have (#122). Same token, throttle and refusals as the other service routes. Jobs in this service (`src/insights.ts`, #92) read one app each through its read-only tools at the review times (daily from 07:00, weekly from Sunday 20:00 with the same catch-up as the weekly review, monthly from 09:00 on the 1st, Asia/Seoul) and store one insight per job and period; a job whose app serves no read tool is skipped, the daily quiz (`study-log-daily`) and the trading insight (`mock-trading-daily`) skip a day without new records and make no Claude call (they look again every 3 hours, #165), and the pace of the credit cycle picks the model and length (half a review) and pauses them when the usable credit is spent. Two jobs read the merged pull requests of the owner's public GitHub repos instead of an app (`src/github.ts`, no token, #166, #167): `home-interview-daily` (five interview questions, Monday to Friday; Monday covers Friday to Sunday) and `dev-career-portfolio-case-study-weekly` (a case study draft). `study-log-coding-daily` (Monday to Friday, #168) gives three hints for the problem that study-log's `problem_of_the_day` tool picks and reviews a solution recorded since the last working day; the same answer as last time makes no Claude call. These three have a fixed model and their own dollar cap per credit cycle, which the pace does not change (ADR-0038). `AI_JOBS_OFF` turns single jobs off by id, service jobs included. home stores and sends them (project-standards #1719) |
| `POST /api/chat/capture` | Quick capture (project-standards #1313): `{ text, context?: { app } }` answers `{ captureId, proposals: [{ id, app, tool, input }], note }`. Claude is asked once with the tools that change data only; nothing runs. When the answer was cut off, its last and possibly partial proposal is left out and `note` says the list may be incomplete; a refused answer has no proposals (#114). Same access as `/api/chat` (its CORS and header guard cover it) |
| `POST /api/chat/today` | The home screen's today cards (project-standards #1312): `{}` answers `{ cards: [{ app, summary: { date, headline, items, empty, path } } | { app, error }] }`. No Claude: it calls each app's read-only `today_summary` tool (contract in project-standards docs/ai-tools.md) in parallel and checks every answer against the contract; an app that fails or answers another shape becomes an error card, also one that served the tool since shared-ai started and is down now (#119). Same access as `/api/chat` (its CORS and header guard cover it) |
| `POST /api/chat/capture/confirm` | `{ captureId, approve: [id] }` runs only the approved proposals, with the inputs kept here, and answers `{ results: [{ id, ok, summary }] }`; `summary` names the record, for example `workout-memo: add workout (date 2026-11-21, title Push day)` (#125). One answer per capture; proposals expire after 10 minutes (kept in memory, lost on restart). Calls use client `capture` |
| `POST /api/chat/weekly-review` | The latest weekly review: `{ review: { weekStart, weekEnd, body, createdAt } | null }`. Same access as `/api/chat`. A job in this service writes one review per week (project-standards #1316): from Sunday 20:00 Asia/Seoul it reads the apps through read-only tools, asks Claude for a review of Monday to Sunday (length and model from the pace of the credit cycle, #91; 300 words on pace), and stores it in `weekly_reviews`. It checks every 10 minutes, skips a week that has a row, and writes a missed week until Wednesday 20:00 (#112). It tries a failing week at most 3 times per process. A failure that cost nothing (no connection, 429 or 5xx before any answer) is not counted: it is tried again after 5 minutes, then after twice as long each time, up to 6 hours. A spent budget is checked again on every tick. The other scheduled jobs count the same way. Like the other scheduled jobs (`src/scheduled-run.ts`, #109), it stores a text only when Claude finished it: an answer that was cut off or refused is logged with its stop reason and tried once more, and the last allowed request runs without tools so that Claude writes the answer. Needs a Claude key |
| `POST /api/chat/confirm` | The owner's Allow or Refuse for a tool call that changes data: `{ conversationId, callId, approve }`, answer 204 |

## AI shell API (project-standards #612)

The AI shell panel in every app (`features.aiShell`) calls this service from `https://<app>.daysofme.com` with the shared session cookie.

- **Who may call.** CORS allows only `https://<label>.<AI_ROOT_DOMAIN>` (not `ai`) with credentials. Every POST needs `X-Requested-With: ai-shell`, so a preflight is forced. The session is checked with the sign-in service at `AUTH_INTERNAL_URL`, and only the user whose ID is `AI_OWNER_ID` may chat: **without `AI_OWNER_ID` nobody can**. A tool whose scope ends in `:write` is never read-only, whatever its app says (#34): the AI shell asks the user before it runs (Allow or Refuse; no answer in 120 s counts as refused, and each refusal is a `tool_call.refused` security event), and MCP clients get it annotated `destructiveHint: true`. The session check names the app `ai`, so shared-auth's terms consent applies; its refusal is a 403 with `code: "consent_required"`, a `consentUrl` (`https://auth.<AI_ROOT_DOMAIN>/consent` with the way back to the app) and a message that names the page (#133). **`AI_OPEN_TO_USERS=true` lets every signed-in user chat** (off by default). A user who is not the owner is offered, and can call, only the tools of apps whose mode is `open` in the generated app list (`APP_MODES`); an owner-only app, or an app the list does not name, is refused at call time too (#107). Turn it on only once the open apps scope their data per user (project-standards#1321). Their tool calls then carry their own user ID, and each one has a monthly token limit of their own (`AI_USER_MONTHLY_TOKEN_LIMIT`, default 200000; the owner is exempt; `AI_PLAN_TOKEN_LIMITS=free:200000,plus:1000000` sets it per plan from the plan in the session, and a plan not listed gets the default). A user over the limit gets a `limit` event with `scope: "user"`. `GET /api/chat/usage` (same CORS and cookie rules) answers `{month, tokensUsed, tokenLimit}` for the signed-in user. Quick capture, today and the weekly review stay owner-only. Without `AUTH_INTERNAL_URL` the routes are not served; without a Claude key `/api/chat` answers 503.
- **Request.** `{ conversationId?, messages: [{ role: "user", content }], context: { app, page } }`. One new user message per turn; the history is kept in `chat_conversations` by `conversationId` and sent to Claude with the tools of every app. The system prompt is the same for every turn; the date, the app and the page go into the user message, and Claude's thinking from earlier turns is not sent again (#113). The row is made when the first turn is accepted; a refused one leaves none (#106). **Retention:** a daily job deletes a conversation 90 days after its last message, also when that message got no answer (`src/chat-retention.ts`, first run at each start; each run logs `{"job":"chat_retention","deleted":<rows>}`); a database dump still holds it until the dump expires. Before `AI_OPEN_TO_USERS` is turned on, shared-ai also needs a handler for shared-auth's `user.deleted` event that deletes that user's conversations; there is none yet.
- **Events** (`text/event-stream`, one JSON object per `data:` line): `start {conversationId}` (first; the shell needs the id to answer a confirmation while the stream is open), `text {delta}`, `tool_call {id, app, tool, input, readOnly, needsConfirmation}`, `tool_result {id, ok, summary}` (`summary` is a short text for the user: what a change did, `3 results` for a read, or why the call failed; only Claude gets the raw result, #125), `limit {message, scope, resetsAt}` (a monthly limit is reached; `resetsAt` is the ISO time it starts again: the end of the credit cycle for the shared budget when `CLAUDE_CREDIT_BUDGET_USD` is set, else the next UTC month, and `message` names that day; quick capture's 429 has `resetsAt` too, #115), `error {message}`, `done {conversationId, stopped?}`. `stopped` is `max_tokens` or `refusal` when Claude did not finish the answer (#108): the shell also gets a sentence that says so as `text`, a service caller gets only the field and must check it before it uses the text. A keep-alive comment is sent every 15 s. When a Claude request fails after tools ran, the completed steps are kept in the conversation, and the `limit` or `error` message says so when a change was already made, or may have been (#110).
- **Confirmation.** A tool that is not read-only does not run until `POST /api/chat/confirm` approves it; the stream stays open meanwhile. No answer in 120 s, or a closed stream, counts as a refusal. Each call is made with client `ai-shell`, and the app writes its audit row.
- **Size of a conversation (#117).** A tool result may have 40,000 characters of JSON in a chat, a service chat or a scheduled job. Claude gets an error that asks for a shorter range or a lower limit instead of a longer one, so a tool that returns many rows should take a date range or a limit. (A change that was made is reported as made, without its long answer. `/api/service/tools/:tool` has no such cap.) A conversation with 80 messages, or whose last request had more than 150,000 input tokens, takes no new turn: 409 `This conversation is too long: start a new one`.
- **A closed stream ends the turn (#116).** When the shell or a service caller closes the stream before `done`, the running Claude request and any running read stop, and no further request is made. A change that is already running finishes, and one that waits for Allow counts as refused. The finished steps are kept in a stored conversation, which takes a new turn right away. The stopped request leaves an `ai_usage` row with the code `aborted` and no tokens, because no answer says how many it used. The turn does not go on in the background: the shell has no way to show an answer later. A request waits at most 8 minutes for Claude and is tried once more after a lost connection, a timeout, a 429 or a 5xx.
- **Prompt caching (#111).** Each step of a tool loop sends the tools, the system prompt and the whole turn again, so the loop asks Claude to cache them for 5 minutes: one breakpoint after the system prompt, and one that moves with the last message. The tool order stays the same within a conversation, led by the app it began in. A request that writes the cache pays 1.25 times the input price for the new part; one that reads it pays 0.05 times for Opus 5.5 and Sonnet 5.5, and 0.025 times for Fable 5.2. The token limits (shared, per user and per caller) count a cache read in full, so they mean the same as without caching; the dollar budget uses the cache prices. To see the effect, compare `cache_read_tokens` with `input_tokens` in `ai_usage` (query in [docs/changes/111-prompt-caching.md](docs/changes/111-prompt-caching.md)).
- Answers arrive per Claude response, not token by token (the Claude caller is not streaming yet).

## Service callers (#53)

An app's backend calls this service without a session cookie, with a bearer token of its own, at `http://shared-ai-api:3111` on the private Docker network `shared-ai` (the API container has that alias). Server to server on that network only: no CORS, and a request with an `Origin` header, or one that came through the public proxy (`X-Forwarded-For` or `X-Real-IP`), is 403 before the token is checked. A caller must use the Docker address, not `https://ai.<root domain>`.

- **Header.** `Authorization: Bearer <token>`. A missing, malformed or unknown token is 401.
- **Storage.** `AI_SERVICE_TOKENS` holds `<caller>:<token>[:<app>+<app>[:<write tool>+<write tool>]]`, comma separated (for example `dev-career-portfolio:<token>:cert-manager+dev-career-portfolio`). It is a secret like the other keys: set it in `.env` on the server (SSM, ADR-0014) and never write it into the repository, logs or chat. The caller keeps the same token in its own secret store. The token is 32 to 256 characters from `A-Z a-z 0-9 . _ ~ + / = -`. The optional third part limits which apps the caller may see (default: all): their tools and their insights (`/api/service/insights` returns only those), and a caller with an app list gets 403 from `/api/service/weekly-review` and `/api/service/review`, because a review covers every app. Empty: `/api/service` is off (404). A digest of each token is made at start; a request's token is digested and compared with every one in constant time (fixed-length digests, so length does not leak), and each client address is limited to 120 requests a minute on these routes (429 with `Retry-After`).
- **Read only, plus a named write list.** A caller sees only tools with `readOnlyHint` and a `:read` scope. Claude is offered only those, and a direct call to any other tool is 403 before an app is contacted. There is no confirmation flow on this path. The optional fourth part of an entry (`<caller>:<token>:<apps>:<hub tool>+<hub tool>`, apps empty for all) names the write tools that one caller may call directly, for example `news-digest:<token>:dev-career-portfolio:dev_career_portfolio__create_application`. Only those exact tools run, with the write scope and the audit row of the app (client `service:<caller>`); Claude is never offered them.
- **Acting user.** `/api/service/chat` and `/api/service/tools/:tool` take `actingUser` in the body: the shared-auth user ID the call is for, or `system` for a scheduled job (which acts for the owner). While `AI_OPEN_TO_USERS` is off, any other ID is 403. With `AI_OPEN_TO_USERS=true`, another user's call reaches open apps only, and `/api/service/weekly-review`, `/api/service/review` and `/api/service/insights` (the owner's data) also need `actingUser`, the owner or `system`. Consent for `actingUser` is the calling app's session check: shared-auth has no lookup by user ID. A call without the field is still treated as the owner's and logs `"actingUser":"missing"`, so callers can add it; with `AI_OPEN_TO_USERS=true` it is 400, and tool calls, the conversation and the monthly user limit are that user's. Every caller must send the field before sign-up opens (`AUTH_MODE=open` in shared-auth), and pass the signed-in user's ID for work a user started, never `system`.
- **Conversations (#106).** A `/api/service/chat` call without `conversationId` is a one-off: nothing of it is stored, and the ID in its `start` and `done` events only names its `ai_usage` rows, so sending it back is a 404. A call with the ID of a stored conversation continues and saves it.
- **An app that is down (#119).** A tool of an app that does not answer is a 503 with `Retry-After`, so the call can be tried again; 404 means that a live app does not list the tool. (Without `Retry-After`, a 503 for a change means it may have been made: check first.) When an app refuses shared-ai with 401 or 403, the caller gets a 502 that names the app; a 401 is always about the caller's own token.
- **Size limits (#118).** `messages[0].content` of `/api/service/chat` may have 60,000 characters and its JSON body 256 kB; the other service routes take 32 kB. A longer message is a 400 and a larger body a 413, and the `error` text names the field and the limit. The AI shell's `/api/chat` keeps 8,000 characters and 32 kB, and its 413 names the limit too (#120).
- **Audit.** Calls are made for the acting user with client `service:<caller>`, so each app's audit row names the caller. shared-ai logs one line per request (caller, route, tool, status; no token, input or answer). Chat turns write the usual `ai_usage` rows.
- **Spend limits (`/api/service/chat`).** Each caller may use `AI_SERVICE_CALLER_MONTHLY_TOKEN_LIMIT` tokens a calendar month (default 500000; over it the stream sends a `limit` event with `"scope": "caller"`) and run 4 turns at once (more is 429). Like the other caps it is soft: the request that crosses it still finishes. The shared budget applies too. `ai_usage.client` names who spent what, and `GET /api/internal/usage` returns it as `clients`.
- **Jobs (#172).** `job` in the body of `/api/service/chat` runs one of the caller's jobs from the list in `src/service-jobs.ts` (now four of news-digest). The model, the effort and a dollar cap per credit cycle are fixed there, not sent by the caller (ADR-0038). Claude gets no tools and a short system prompt that treats the material as data, so the message must hold everything; a job has no `conversationId`. Over the cap the stream sends the same `limit` event with `"scope": "caller"`; the spend of a job does not count against the caller's token limit, but the shared budget applies. A job named in `AI_JOBS_OFF` answers 403 with `"code": "job_off"`, and an unknown job, or one of another caller, answers 400. `ai_usage.page` is `job:<id>`.
- **Make a token (user step).** Generate 32 random bytes, for example `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`, put it in the caller's secret store and in `AI_SERVICE_TOKENS`.

## Use the tools from Claude Code on the PC (MCP over SSH)

The SSH key is the authentication; load a passphrase key into ssh-agent first. Every call is made for the owner with client `stdio`, and each app writes its own audit row.

```bash
claude mcp add shared-ai -- ssh ubuntu@<server> docker exec -i shared-ai-api-1 node dist/mcp-stdio.js
```

## Registry values

Slot 11 in `sirloinbh/project-standards` `registry/projects.json` (`sharedServices`): web `8111` (published on `127.0.0.1`, forwarded by the server proxy), API `3111` inside the container, DB `15411` (local only).

## Configuration

Every key is in [.env.example](.env.example). On the server the secret values come from AWS SSM (ADR-0014); never write them into the repository, logs, or chat.

| SSM parameter | Variable | Who reads it |
|---|---|---|
| `/sirloinbh/shared-ai/tools-signing-key` | `AI_TOOLS_SIGNING_KEY` (Ed25519 private key, one line with `\n` escapes) | shared-ai; required |
| `/sirloinbh/shared-ai/anthropic-api-key` | `ANTHROPIC_API_KEY` | shared-ai; optional (Claude calls are off without it) |
| `/sirloinbh/shared/ai-tools-public-key` | `AI_TOOLS_PUBLIC_KEY` | each app that serves tools |

**Burst limit on `/api/chat`.** Besides the monthly token limit, a user other than the owner may start 20 turns a minute and run 2 at once; more answers 429 with `Retry-After` (and counts as a `rate_limit.hit` event). The owner is exempt. The counters are in memory and reset on restart.

## Internal usage read (epic #1588)

`GET /api/internal/usage` answers `{month, users: [{userId, tokens}], clients: [{client, tokens}], credit}` for the admin console (largest first, at most 1000 of each, rows without a user or a client left out). `credit` is the pace of the credit cycle, `{cycleStart, cycleEnd, budgetUsd, spentUsd, targetUsd, dailyTargetUsd, level}`, or null when `CLAUDE_CREDIT_BUDGET_USD` is not set. It needs `Authorization: Bearer <AI_USAGE_TOKEN>` (SSM `/sirloinbh/shared-ai/ai-usage-token`, 32 to 256 characters; a user step to create) and is for the Docker network only (`http://shared-ai-api:3111/api/internal/usage`): a request with an `Origin` or `X-Forwarded-For` header (a browser, or anything that came through the server proxy) answers 403. Without the token the route is off (404). 60 requests a minute.

## Error log (#124)

A failure writes one JSON line on stderr, for example `{"time":"…","level":"error","event":"chat_turn_failed","error":"RateLimitError","code":"http_429"}`. The daily report (`deploy/report.sh`) and the deploy count the lines with `"level":"error"`, so any of them fails the day's report while `REPORT_ERROR_LIMIT` is 0. A line holds the event, the error's class and short code, and names such as the job or tool; never a prompt, a tool input, an answer or an error message. An app that stops answering the hub is `"level":"warn"` (`hub_app_dropped`), because a deploy of that app is enough for it. Find them with `docker compose logs api --since 24h | grep '"level":"error"'`.

## Security events (#1606)

shared-ai reports abuse signals to shared-security (contract: `docs/sending-events.md` there): `ai.limit_reached` (scope `user` or `service`), `tool_call.refused` (a service caller asked for a tool it may not use, or a signed-in account the AI shell refused) and `rate_limit.hit` (the 429s of `/api/service`). Hits are counted in memory per type and key; one event per key goes out every minute with `count`, `window` and the top labels (tool names and reasons, never tool input, prompts or answers). A send runs in the background with a 2 second timeout, logs one line on failure and is dropped, so it never breaks a request.

It is off until both `SECURITY_EVENTS_URL` and `SECURITY_EVENTS_TOKEN` are set. [User] The service must also join the Docker network `shared-security` (shared-security creates it) and the token must be added to shared-security's `INTAKE_TOKENS`; both come after shared-security is deployed.

## npm overrides

`backend/package.json` pins four transitive packages with `overrides`. None was added for a security advisory (none is recorded in the history); each one pins the range a parent asks for to the exact version in the lock file, in line with the exact-pin rule (`backend/.npmrc` `save-exact`). Without the pin npm could float to a newer release inside the range (today `router` 2.3.0, `standardwebhooks` 1.3.0).

| Override | Pulled in by | Remove when |
|---|---|---|
| `@babel/runtime` 7.29.10 | `json-schema-to-ts` (`^7.18.3`), via `@anthropic-ai/sdk` | the lock file alone is accepted as the pin, or `json-schema-to-ts` drops it |
| `encodeurl` 2.0.1 | `express`, `send`, `serve-static`, `finalhandler` (`^2.0.0`) | same; or `express` drops it |
| `router` 2.2.0 | `express` (`^2.2.0`) | same; or the pinned `express` itself requires a newer `router` |
| `standardwebhooks` 1.1.1 | `@anthropic-ai/sdk` (`^1.0.0`) | same; or `@anthropic-ai/sdk` is raised and requires a newer one |

## Local run and tests

```bash
cd backend
npm ci
npm test            # tsx --test; fake apps and a fake Claude client, no database, no key
npm run typecheck
```

The MCP test starts the real stdio entry point against a fake app that checks tokens with the apps' own `verifyCallToken` (`test/standard/tools.ts`, written by the central sync). A full local run needs Docker, a filled `.env`, and the network once: `docker network create shared-ai`, then `docker compose up --build`.

## Server deploy [User]

First install, in order. Each step says where to run it and what success looks like. `server-ssh` and `server-ip` are the project-standards tools (`tools/install.ps1`, then a new terminal); they connect to the server without a typed address. Keep every `server-ssh` command on one line and free of double quotes (Windows PowerShell 5.1 drops them).

### 1. DNS record and SSM read access (PC)

In `D:\github\shared-aws-infrastructure`, on updated main:

```powershell
terraform plan "-out=ai.tfplan"
terraform apply ai.tfplan
Resolve-DnsName ai.daysofme.com -Type A
```

- The plan must say `Plan: 1 to add, 2 to change, 0 to destroy`: the `ai` DNS record, the server reader policy (adds the `/sirloinbh/shared-ai/*` path), and the IAM user `study_log_files`. The last one **removes a tag that was added by hand in the console** (its key is an access key ID); it is a label only, but it is a change you did not type. Anything to destroy or replace: stop.
- Success: `Resolve-DnsName` answers the same address as `server-ip`.

### 2. Keys in SSM (PC)

Use the AWS profile that can write SSM (`$env:SIRLOINBH_AWS_PROFILE`). First list the missing names (names only, no values):

```powershell
aws ssm get-parameters --names /sirloinbh/shared-ai/tools-signing-key /sirloinbh/shared-ai/anthropic-api-key /sirloinbh/shared/ai-tools-public-key --query InvalidParameters --profile <profile> --region ap-northeast-2
```

`[]` means all three exist. Create only the ones listed, in the folder that holds both clones:

```powershell
node shared-ai/backend/scripts/signing-key.mjs --public-out ai-public.txt | node project-standards/tools/app-secrets.mjs set /sirloinbh/shared-ai/tools-signing-key
Get-Content ai-public.txt | node project-standards/tools/app-secrets.mjs set /sirloinbh/shared/ai-tools-public-key
Remove-Item ai-public.txt
# Optional (Claude calls stay off without it): a new Claude API key for shared-ai from the Console (ADR-0019), from the clipboard
Get-Clipboard | node project-standards/tools/app-secrets.mjs set /sirloinbh/shared-ai/anthropic-api-key
```

Success: the list command prints `[]` or only `anthropic-api-key`. Only `tools-signing-key` is `@required`; the deploy stops without it.

#### No SSM permission on the PC: use the AWS console

The CLI path above needs an AWS profile with `ssm:GetParameter` and `ssm:PutParameter` (and `ssm:GetParameters`) on `/sirloinbh/*`. If the only profile on the PC is the Terraform one (`workout-personal`), it has none of those; use the console instead, signed in as the account owner.

1. **Check the names.** Console, region **Asia Pacific (Seoul) ap-northeast-2**, Systems Manager, Parameter Store, My parameters. Search `/sirloinbh/shared-ai` and `/sirloinbh/shared/ai-tools`. You need `/sirloinbh/shared-ai/tools-signing-key`, `/sirloinbh/shared/ai-tools-public-key` and (optional) `/sirloinbh/shared-ai/anthropic-api-key`. Do not open a value to check it; a name in the list is enough.
2. **Make the key pair on the PC without printing it**, in the folder that holds both clones:

   ```powershell
   node shared-ai/backend/scripts/signing-key.mjs --public-out ai-public.txt > ai-private.txt
   ```

   Both files hold one line with `\n` escapes (not real line breaks); that is the format the server expects.
3. **Create the private key.** Create parameter: Name `/sirloinbh/shared-ai/tools-signing-key`, Tier Standard, Type **SecureString**, KMS key source "My current account", the default `alias/aws/ssm`. Value: put the file in the clipboard with `Get-Content ai-private.txt -Raw | Set-Clipboard`, paste it into the Value box, and check it is one line that starts with five dashes and `BEGIN PRIVATE KEY` (the same as the public key below, with `PUBLIC`). Create parameter.
4. **Create the public key** the same way: Name `/sirloinbh/shared/ai-tools-public-key`, Type SecureString, Value from `Get-Content ai-public.txt -Raw | Set-Clipboard` (one line starting with `-----BEGIN PUBLIC KEY-----\n`).
5. **Optional Claude key**: Name `/sirloinbh/shared-ai/anthropic-api-key`, Type SecureString, Value the new key from the Console (ADR-0019).
6. **Delete the local files and clear the clipboard**:

   ```powershell
   Remove-Item ai-private.txt, ai-public.txt
   Set-Clipboard -Value ' '
   ```

Success: the two required names appear in My parameters with type SecureString. Run it once: a second pair would sign with a key the apps do not trust, because the apps read the public key from SSM.

### 3. Proxy entry (PC)

In `project-standards`, on updated main (the generated config already has `ai.daysofme.com` -> `127.0.0.1:8111`):

```powershell
node scripts/proxy-config.mjs
$k = "$HOME/.ssh/workout-memo-lightsail"; $s = "ubuntu@$(server-ip)"
scp -i $k .local/proxy/nginx/apps.conf "${s}:/tmp/apps.conf"
server-ssh sudo cp /tmp/apps.conf /opt/project-standards/proxy/nginx/apps.conf
server-ssh cd /opt/project-standards/proxy && sudo bash cert.sh reload
```

Success: the reload prints no error (it runs `nginx -t` first and does not reload a broken config). The wildcard certificate already covers `ai`.

### 4. First deploy (server: `server-ssh`)

```bash
sudo install -d -o ubuntu -g ubuntu /opt/shared-ai
git clone https://github.com/sirloinbh/shared-ai.git /opt/shared-ai
cd /opt/shared-ai && bash deploy/deploy.sh
```

`deploy/deploy.sh` creates `.env` with a new DB password on the first run (`deploy/bootstrap-env.sh`), reads the `@ssm=` keys with the server's reader key, creates the Docker network `shared-ai` when missing, builds and starts the containers under the shared deploy lock, and waits for `/api/health`. Later updates: `cd /opt/shared-ai && bash deploy/deploy.sh` (it fast-forwards to `origin/main` first; `--no-pull` deploys the current checkout).

Success:

- It prints `deploy: created .env with a new DB password` (first run only) and `deployed <12 characters>`, and no `could not read ... @required` line. On `health check failed`, stop and look at `docker compose logs --tail 50 api` (do not paste `.env`).
- `curl -fsS http://127.0.0.1:8111/api/health` prints `{"status":"ok"}`.
- `cat .deployed` equals `git rev-parse --short=12 HEAD`.
- `docker ps --format '{{.Names}} {{.Status}}'` shows `shared-ai-api-1` Up (healthy) and `shared-ai-db-1` Up (healthy). The `api` service has a Compose healthcheck on `/api/health` and runs under a small init, so `docker compose stop api` ends in about 2 seconds.

### 5. Automatic deploys and backups (server)

```bash
sudo bash /opt/shared-ai/deploy/install-autodeploy.sh
sudo bash /opt/shared-ai/deploy/install-backup.sh
```

Success: both list their timers (table below). After 2 to 3 minutes `journalctl -u shared-ai-autodeploy -n 20 --no-pager` shows no error.

### 6. Public check (PC, from an allowed IP)

```powershell
curl.exe -sS -o NUL -w "%{http_code}`n" https://ai.daysofme.com/api/health
```

Success: `200`. `502` means nothing listens on 8111 (step 4); a timeout means DNS (step 1) or the firewall.

### 7. Record the memory

`docker stats --no-stream` on the server: record the memory of `shared-ai-api-1` and `shared-ai-db-1` in project-standards `docs/costs.md`.

### Automatic deploys and backups: what the timers do

| Timer | What it does |
|---|---|
| `shared-ai-autodeploy` | Every 2 minutes: when `origin/main` moved and every workflow run for that commit passed, moves the checkout to it and runs `deploy/deploy.sh --no-pull`. A failed commit is skipped until the next one (`.autodeploy-failed`). Until CI arrives with the central sync, no commit has a passing run, so it waits |
| `shared-ai-backup` | 03:30 Seoul: `pg_dump` to `/var/backups/ai` (14 days) with row counts, copied to `s3://<backup bucket>/shared-ai/` when `/opt/project-standards/.env` names the bucket |
| `shared-ai-restore-check` | Sunday 04:30 Seoul: restores the newest dump into a throwaway container and compares the row counts |

`deploy/deploy.sh` also dumps the database before each deploy (label `predeploy`). Optional healthchecks.io signals: `HEALTHCHECK_URL_DEPLOY`, `HEALTHCHECK_URL_BACKUP`, and `HEALTHCHECK_URL_RESTORE` in this repo's `.env`. Logs: `journalctl -u shared-ai-autodeploy` (and `-backup`, `-restore-check`).

The database holds only usage rows (and, with #612, chat history). To restore a dump: `gunzip -c /var/backups/ai/<dump>.sql.gz | docker exec -i shared-ai-db-1 psql -U ai -d ai` into an empty database.
