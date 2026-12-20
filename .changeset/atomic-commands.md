---
"@pimacore/core": minor
"@pimacore/storage": minor
"pimacore": minor
---

Commands called outside a transaction can now be atomic. `createErp({ transactions })` runs each command on the default handle in a transaction of its own, and `createErp({ outsideTransaction: 'refuse' })` fails such a command with the new `TRANSACTION_REQUIRED` error before it writes anything. Without either, a command that fails half-way on PostgreSQL or MySQL still keeps what it wrote, as before. `@pimacore/storage` adds ready runners: `pgPoolTransactions`, `pgClientTransactions`, `mysqlPoolTransactions`, `sqliteTransactions`, `nodeSqliteTransactions`, `prismaTransactions`, and `drizzleTransactions` from `@pimacore/storage/drizzle`.
