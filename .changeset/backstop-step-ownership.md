---
"@fastijs/scheduler": patch
---

Fixed: `backstopStep` in `@fastijs/scheduler/prisma` dropped your own exclusion constraints on the Booking table when their names ended in `_no_overlap`, and the migration still succeeded. It now replaces only the constraint it marked as its own, with the comment it has always left on it, whatever the names are. If something else has the name `<booking table>_no_overlap`, such as a constraint you added with `backstopSql`, or if two constraints have fasti's comment, the migration now fails before dropping anything and says what to do.

**If you have such a constraint, check your databases and migrations.** Upgrading doesn't change migrations already written with 0.10 or 0.11, which can still drop it, and doesn't restore one already dropped. See [Migrations written with fasti 0.10 or 0.11](https://github.com/duarteplesteves/fasti/blob/main/docs/guides/databases.md#migrations-written-with-fasti-010-or-011).
