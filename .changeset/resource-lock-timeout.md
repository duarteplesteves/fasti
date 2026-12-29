---
"@fastijs/scheduler": minor
---

`AdapterError` has a `reason`: `"ResourceLockTimeout"` when a write gave up waiting for other writes on the same Resource, and `"Unknown"` for everything else, so you can tell that apart from other database failures without reading your driver's error. `drizzleAdapter` on Postgres and `prismaAdapter` take `resourceLockTimeoutMs` to limit that wait. A `lock_timeout` set in your database is recognised too. Without the option, nothing changes in how long a write waits or what SQL it runs. fasti doesn't retry a lock timeout, and it isn't a `SlotConflict`: the time was never checked. If you build `AdapterError`-shaped objects yourself, TypeScript now asks for `reason`; `new AdapterError(cause)` still works. Prisma's own transaction timeout still gives `"Unknown"`: set a shorter `resourceLockTimeoutMs` to get the precise one. See [Waiting for the lock](https://github.com/duarteplesteves/fasti/blob/main/docs/guides/databases.md#waiting-for-the-lock).
