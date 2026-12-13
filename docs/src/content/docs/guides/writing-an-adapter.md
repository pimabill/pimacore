---
title: Writing an adapter
description: Connect any database client through SqlExecutor.
---

An adapter is a `SqlExecutor` over your database client. That is the whole surface: the kernel compiles every query with Kysely against a driver bound to the executor, so your client never sees pimacore types — only SQL text and a flat parameter array.

## 1. The executor

```ts
import type { SqlExecutor } from '@pimacore/core'

export function myExecutor(client: MyClient): SqlExecutor {
  return {
    dialect: 'postgres', // stamp it: createErp refuses unstamped executors
    async query<T>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
      const result = await client.query(sql, params)
      return result.rows as T[]
    },
    async execute(sql: string, params: readonly unknown[] = []) {
      const result = await client.query(sql, params)
      return { affected: result.rowCount ?? 0 }
    },
  }
}
```

If your client already matches one of the shipped shapes, use the wrappers from `@pimacore/storage` instead of writing your own: `pgExecutor` (pg `PoolClient`), `mysqlExecutor` (mysql2 connection), `sqliteExecutor` (better-sqlite3-style) and `nodeSqliteExecutor` (`node:sqlite`).

Rules:

- **One executor, one transaction.** The executor handed to `createErp` is the default; the executor handed to `erp.withTx(tx)` must be bound to that single host transaction. A pool-backed executor outside `withTx` is only safe for reads and migrations.
- **Never begin, commit or roll back.** The transaction is the host's. The Kysely driver throws `TRANSACTION_OWNED_BY_HOST` if anything tries.
- **Pass savepoints through.** Each command runs inside `SAVEPOINT` / `RELEASE SAVEPOINT` / `ROLLBACK TO SAVEPOINT`, sent through `execute` with no parameters, so a failed command undoes only its own writes. If your client cannot send these statements as prepared statements (MySQL cannot), send them as plain text, as `mysqlExecutor` does.
- **Parameters stay flat.** The storage driver converts values at the boundary (booleans, bigints, dates, ISO timestamps for MySQL `DATETIME`); your client receives plain bindable values.

## 2. A new dialect family is a kernel change

Supporting a client for an existing family (postgres, mysql/mariadb, sqlite) is a local adapter. A new family means new `DialectKind` and capability declarations in `@pimacore/core`/`@pimacore/storage` — declare capabilities honestly (`sharedLock`, `returning`, `ddlInTransaction`, …). A missing capability is a supported configuration; a false one is a bug the conformance suite will find.

## 3. Prove it with the suite

An engine is supported when the conformance suite is green against the real thing (see [Conformance](../../reference/conformance/)):

```sh
PIMACORE_TEST_PG_URL=postgres://user:pass@localhost:5432/db pnpm test packages/testing/test/engines.test.ts
PIMACORE_TEST_MYSQL_URL=mysql://root:pass@localhost:3306/db pnpm test packages/testing/test/engines.test.ts
```

Run the suite in both the `full` and `guardless` profiles. Community adapters ship with the exact suite result in their README and no support promise.
