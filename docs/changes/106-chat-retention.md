# Delete conversations 90 days after their last turn (#106, part 2)

`chat_conversations` kept every conversation forever, with full tool results copied from the apps. `startChatRetention`
(`backend/src/chat-retention.ts`) now deletes a conversation once its `updated_at` is more than 90 days old. It runs at
start and once a day, and logs only the number of deleted rows.

- 90 days was chosen over 30: it is the longer of the two periods the issue names, so it deletes less.
- No index on `updated_at`: one scan a day over a small table needs none.
- Effect on existing data: the chat API first existed on 2026-11-20, so nothing is old enough before 2027-02-18.
- Backup: every deploy makes a `predeploy` dump and every night a normal one; the server keeps them for 14 days.
- Rollback: revert the commit to stop the job. Deleted rows come back only from a dump made before the deletion.

Verified: `npm run typecheck`, `chat-retention.test.ts` with a fake database, and the SQL once on a throwaway PostgreSQL 17 (a
row of 91 days was deleted, rows of 89 and 0 days stayed).
