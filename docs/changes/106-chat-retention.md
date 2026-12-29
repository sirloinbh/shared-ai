# Delete conversations 90 days after their last message (#106, part 2)

`chat_conversations` kept every conversation forever, with full tool results copied from the apps. `startChatRetention`
(`backend/src/chat-retention.ts`) now deletes a conversation once its `updated_at` is more than 90 days old. It runs at
start and once a day, and logs only the number of deleted rows, also when it is 0.

The owner approved the 90 days on 2026-12-30.

- `updated_at` moves when a message arrives in a conversation (`ChatStore.load`) and when its turn is saved. Before, a last
  message whose turn failed or was stopped did not count.
- 90 days was chosen over 30: it is the longer of the two periods the issue names, so it deletes less.
- No index on `updated_at`: one scan a day over a small table needs none.
- Effect on existing data: the chat API first existed on 2026-11-20, so nothing is old enough before 2027-02-18.
- Backup: every deploy makes a `predeploy` dump and every night a normal one; the server keeps them for 14 days.
- Rollback: revert the commit to stop the job. Deleted rows come back only from a dump made before the deletion.

Verified again on 2026-12-30 with the real code on a throwaway PostgreSQL 17: rows of 91 days and of 90 days and 1 minute were
deleted; rows of 89 days 23:59, 89 days and 0 days stayed, and so did a row of 95 days that had just got a new message.

Verified: `npm run typecheck`, the `chat-retention`, `chat` and `service` tests with a fake database, and the delete SQL once on a throwaway PostgreSQL 17 (a
row of 91 days was deleted, rows of 89 and 0 days stayed).
