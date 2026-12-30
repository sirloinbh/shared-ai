// Deletes old AI shell conversations (#106). They hold tool results copied from the apps, so a record the owner deletes in
// an app would otherwise stay here. A conversation counts from its last message (`updated_at`, see chat-store.ts).
import type { Db } from './db.js';
import { logError } from './log.js';

/** Days after its last message that a conversation is kept. */
export const CHAT_RETENTION_DAYS = 90;

/** Deletes the conversations with no message for `CHAT_RETENTION_DAYS` and returns how many. */
export async function deleteOldConversations(db: Db): Promise<number> {
  const { rows } = await db.query<{ deleted: string }>(
    `with gone as (delete from chat_conversations where updated_at < now() - make_interval(days => $1) returning 1)
     select count(*)::text as deleted from gone`,
    [CHAT_RETENTION_DAYS],
  );
  return Number(rows[0]?.deleted ?? 0);
}

/** Runs the deletion now and then every `intervalMs` (default a day), with one log line each time, also for 0 rows. A failure is logged and tried again the next time. */
export function startChatRetention(db: Db, options: { intervalMs?: number; log?: (line: string) => void } = {}): () => void {
  const log = options.log ?? ((line: string) => console.log(line));
  const run = async () => {
    try {
      const deleted = await deleteOldConversations(db);
      log(JSON.stringify({ job: 'chat_retention', deleted }));
    } catch (err) {
      logError('chat_retention_failed', err, {}, options.log);
    }
  };
  const timer = setInterval(() => void run(), options.intervalMs ?? 86_400_000);
  timer.unref();
  void run();
  return () => clearInterval(timer);
}
