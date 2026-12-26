---
"@fastijs/scheduler": patch
---

Fixed: on Postgres, `availability.set` could save a rule that no longer read back. A window ending at `23:59:59.999999999` was rounded to `24:00:00`, and after that every read, search and replacement of that Resource's rules failed. A `timeWindow` edge finer than a microsecond is now refused with `InvalidParams`, on every Adapter. If you use `23:59:59.999999999` as the end of a day, change it to `23:59:59.999999`. fasti doesn't repair rules already saved: see [Rules finer than a microsecond](https://github.com/duarteplesteves/fasti/blob/main/docs/guides/databases.md#rules-finer-than-a-microsecond).
