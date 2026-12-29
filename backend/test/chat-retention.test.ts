import assert from 'node:assert/strict';
import test from 'node:test';

import { CHAT_RETENTION_DAYS, deleteOldConversations, startChatRetention } from '../src/chat-retention.js';
import type { Db } from '../src/db.js';

test('only conversations without a message for the retention period are deleted (#106)', async () => {
  const queries: { text: string; values: unknown[] | undefined }[] = [];
  const db: Db = { query: async <R>(text: string, values?: unknown[]) => (queries.push({ text, values }), { rows: [{ deleted: '3' }] as R[] }) };
  assert.equal(await deleteOldConversations(db), 3);
  assert.equal(queries.length, 1);
  assert.match(queries[0]!.text, /delete from chat_conversations where updated_at < now\(\) - make_interval\(days => \$1\) returning/);
  assert.deepEqual(queries[0]!.values, [CHAT_RETENTION_DAYS]);
  assert.equal(CHAT_RETENTION_DAYS, 90);
});

test('the retention job runs at start and again after a failure, which is one error line (#106)', async () => {
  const lines: string[] = [];
  let runs = 0;
  let finished!: () => void;
  const third = new Promise<void>((resolve) => (finished = resolve));
  const db: Db = {
    query: async <R>() => {
      runs += 1;
      if (runs === 1) throw new Error('secret detail');
      // After the job's own log line for this run.
      if (runs === 3) setImmediate(finished);
      return { rows: [{ deleted: runs === 2 ? '2' : '0' }] as R[] };
    },
  };
  const stop = startChatRetention(db, { intervalMs: 5, log: (line) => lines.push(line) });
  // The job's timer does not keep the process alive, so this one does.
  const alive = setTimeout(() => {}, 5_000);
  await third;
  stop();
  clearTimeout(alive);
  assert.equal(lines.length, 3);
  assert.match(lines[0]!, /"event":"chat_retention_failed"/);
  assert.ok(!lines[0]!.includes('secret detail'));
  assert.deepEqual(lines.slice(1).map((l) => JSON.parse(l) as unknown), [{ job: 'chat_retention', deleted: 2 }, { job: 'chat_retention', deleted: 0 }], 'a run that deletes nothing is logged too');
});
