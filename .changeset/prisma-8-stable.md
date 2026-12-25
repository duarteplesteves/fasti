---
"@fastijs/scheduler": minor
---

`@fastijs/scheduler/prisma` now runs on the stable Prisma 8 and is no longer experimental. The `@prisma/orm-postgres` peer dependency is `^8.0.1`.

**Breaking:** Prisma 8's release candidates are no longer supported. Follow [Prisma's upgrade guides](https://github.com/prisma/orm/releases/tag/v8.0.1), which can ask you to run `prisma db sign` once per database. `defineContract` now needs your capabilities: `defineContract({ requiredCapabilities: [...postgres18, ...postgresDriver] }, …)`. fasti's own tables don't change, so there is no migration for them.

Fixed: a schema that kept fasti's default `status` column was refused by Prisma with `CONTRACT.CHECK_NAME_RESERVED`. The Status `CHECK` is now named `<booking>_fasti_status` on a Booking table with a `status` column, and keeps its name on any other.
