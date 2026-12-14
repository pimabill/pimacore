---
"@pimacore/payments": patch
"@pimacore/storage": patch
---

Two requests that record the same payment with one idempotency key at the same moment no longer fail with `IDEMPOTENCY_CONFLICT` on PostgreSQL. The second is refused with a retryable `RETRYABLE_CONFLICT`, and retrying the transaction returns the original payment.

Unique-violation and already-exists errors are now recognised when a query builder or ORM wraps the driver error and keeps it as `cause`, so executors built on Drizzle or Prisma get the same conflict handling as the built-in ones.
