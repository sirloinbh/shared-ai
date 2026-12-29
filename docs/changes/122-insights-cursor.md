# Return each insight once when polling (#122)

`insights.created_at` holds microseconds, but `createdAt` goes out in milliseconds. A caller that sent the newest
`createdAt` back as `since` got that insight again on every poll.

- `insightsSince` compares `date_trunc('milliseconds', created_at)` with `since`. No migration: the stored value stays.
- The order is `created_at, job, period_start`, so it is the same on every read.
- The README names `(job, start)` as the key to skip an insight that is already stored; it is the table's primary key.

Not covered: if more than 100 insights shared one millisecond, those past the first 100 would be skipped. The jobs run one
after another with a Claude request between them, so this does not happen.

Verified: `npm run typecheck`, the `insights` tests, and the comparison on a throwaway PostgreSQL 17: with `>` on the bare
column a row stored at `.123456` came back for `.123`; with `date_trunc` it did not.
