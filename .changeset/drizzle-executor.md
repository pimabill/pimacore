---
"@pimacore/storage": minor
---

`drizzleExecutor` from `@pimacore/storage/drizzle` runs PimaCore through a Drizzle database or transaction on PostgreSQL, MySQL or SQLite, so PimaCore's writes commit with the app's own Drizzle writes. It needs `drizzle-orm` 0.44 or later, which stays an optional peer dependency.
