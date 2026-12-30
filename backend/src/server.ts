import Anthropic from '@anthropic-ai/sdk';

import { createApp } from './app.js';
import { startChatRetention } from './chat-retention.js';
import { ChatStore } from './chat-store.js';
import { ClaudeCaller, CLIENT_OPTIONS } from './claude.js';
import { loadConfig } from './config.js';
import { createPool } from './db.js';
import { ToolHub } from './hub.js';
import { securityEventsFor } from './security-events.js';
import { createSessionCheck } from './session.js';
import { createSigner } from './signing.js';
import { insightsSince, jobsOn, startInsightScheduler } from './insights.js';
import { latestPeriodReview, startPeriodReviewScheduler, type StoredPeriod } from './period-review.js';
import { latestReview, startWeeklyReviewScheduler } from './weekly-review.js';

const config = loadConfig();
const pool = createPool(config.databaseUrl);
// Security events for shared-security (#1606): off (a no-op) until both SECURITY_EVENTS_URL and SECURITY_EVENTS_TOKEN are set.
const events = securityEventsFor(config.securityEventsUrl, config.securityEventsToken);
const hub = new ToolHub({ apps: config.apps, signer: createSigner(config.signingKey), owner: config.owner });
// The hub is kept fresh here for the AI shell (#612); the health check shows which apps answer.
await hub.start(config.refreshMs);

// The AI shell needs the sign-in service to know who asks; without AUTH_INTERNAL_URL /api/chat is not served.
const caller = config.anthropicApiKey
  ? new ClaudeCaller({ client: new Anthropic({ apiKey: config.anthropicApiKey, ...CLIENT_OPTIONS }), db: pool, monthlyTokenLimit: config.monthlyTokenLimit, credit: config.credit, userMonthlyTokenLimit: config.userMonthlyTokenLimit, callerMonthlyTokenLimit: config.callerMonthlyTokenLimit, unlimitedUserIds: [config.owner] })
  : undefined;
const chat = config.authUrl
  ? { session: createSessionCheck({ authUrl: config.authUrl }), store: new ChatStore(pool), caller, hub, owner: config.owner, openToUsers: config.openToUsers, userMonthlyTokenLimit: config.userMonthlyTokenLimit, planTokenLimits: config.planTokenLimits, db: pool, model: config.model, rootDomain: config.rootDomain, events }
  : undefined;
if (!chat) console.error('WARNING: AUTH_INTERNAL_URL is not set, so /api/chat is off');
else if (config.owner === 'owner') console.error('WARNING: AI_OWNER_ID is not set, so no one may use /api/chat');

if (config.openToUsers) console.error('WARNING: AI_OPEN_TO_USERS is on: every signed-in user may use the tools of the open apps. Those apps must scope their data per user (sirloinbh/project-standards#1321)');

const capture = chat ? { session: chat.session, caller, hub, owner: config.owner, model: config.model, events } : undefined;
const today = chat ? { session: chat.session, hub, owner: config.owner } : undefined;
const review = chat ? { session: chat.session, db: pool, owner: config.owner } : undefined;
// Conversations without a message for 90 days are deleted, once a day (#106).
startChatRetention(pool);
// The weekly review (#1316) needs a Claude key; the check is cheap when it is not Sunday evening.
if (caller) startWeeklyReviewScheduler({ db: pool, caller, hub, model: config.model, credit: config.credit });
// The daily and monthly reviews (#91) follow the same pace.
if (caller) startPeriodReviewScheduler({ db: pool, caller, hub, model: config.model, credit: config.credit });
// The per-app insights (#92) run at the same times, one job after another.
if (caller) startInsightScheduler({ db: pool, caller, hub, model: config.model, credit: config.credit }, { jobs: jobsOn(config.jobsOff) });

// App backends call /api/service with a bearer token from AI_SERVICE_TOKENS (#53). Only a digest of each token is kept in memory.
const service = config.serviceCallers.length > 0 ? { callers: config.serviceCallers, hub, store: new ChatStore(pool), caller, owner: config.owner, openToUsers: config.openToUsers, model: config.model, jobsOff: config.jobsOff, events, latestReview: () => latestReview(pool), latestPeriodReview: (period: StoredPeriod) => latestPeriodReview(pool, period), insightsSince: (since: Date, apps: readonly string[] | null) => insightsSince(pool, since, apps) } : undefined;
const app = createApp({ ping: async () => void (await pool.query('select 1')), apps: () => hub.apps(), chat, capture, review, today, service, internalUsage: config.usageToken ? { db: pool, token: config.usageToken, credit: config.credit } : undefined });
app.listen(config.port, () => console.log(`ai http://localhost:${config.port} (tools from: ${hub.apps().join(', ') || 'no app yet'})`));
