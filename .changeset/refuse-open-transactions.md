---
"@fastijs/scheduler": minor
---

**Breaking (types, Drizzle):** `drizzleAdapter`, on Postgres and SQLite, no longer accepts the `tx` of a transaction you opened, which used to compile. `drizzleAdapter` and `prismaAdapter` also throw a `TypeError` when they are created over one, for JavaScript and wider types.

Fixed: over an open transaction, fasti's own was only a savepoint, so an Action could return `ok` and run its after-commit Hooks before your transaction committed, or even if it rolled back. On Postgres, an outer `REPEATABLE READ` could also let two Bookings overlap. Pass the root database client, and move writes that belong with an Action into its `also`. See [Migrating from 0.11](https://github.com/duarteplesteves/fasti/blob/main/docs/guides/migrating.md#from-011).
