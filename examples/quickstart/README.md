# Quickstart

The full business flow over in-memory SQLite: a UGX invoice is drafted by one user, approved by another, posted to the ledger, paid, and the books reconcile.

```bash
pnpm --filter @pimacore/example-quickstart start
```

See [src/index.ts](./src/index.ts). Swap `nodeSqliteExecutor` for `pgExecutor` or `mysqlExecutor` from `@pimacore/storage` to run the same flow on PostgreSQL or MySQL.
