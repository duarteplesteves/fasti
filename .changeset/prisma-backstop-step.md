---
"@fastijs/scheduler": minor
---

New `backstopStep(schema)` in `@fastijs/scheduler/prisma` (experimental, Prisma 8, Postgres): add it to a migration `prisma migration plan` wrote, and it creates the backstop, replaces an earlier one (even under a renamed table's old name), and skips itself when the constraint already matches the schema. The databases guide's Prisma section shows the step; it replaces pasting `backstopSql` into `prisma migration new`, which Prisma 8 doesn't support.

**One-time migration on upgrade:** `prismaModels` now writes the Status `CHECK` as `<status> in (<blocking>) or <status> in (<the rest>)`. It allows the same values, but its expression and name change, so your next `prisma migration plan` writes a migration that drops and re-adds the Booking table's Status `CHECK`. From now on, flipping a Status's `blocking` changes the contract too, so `migration plan` writes a migration you can add `backstopStep(schema)` to. Drizzle's `bookingTable` is unchanged.
