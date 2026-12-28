---
"@fastijs/scheduler": minor
---

`prismaAdapter` works with instant columns your Prisma contract reads as JavaScript `Date`, Prisma's default `DateTime`, so you can keep your own model of a fasti table without moving the rest of your app to Temporal. It looks up each column in your contract, so `Date` and Temporal columns can be in one table. fasti's API still takes and returns `Temporal.Instant`, your own queries keep the types you declared, and generated models don't change. An instant column of a type fasti can't use, such as `DateTime(storage: timestamp)`, `DateTime(as: string)` or `DateTime(precision: 6)`, now gives an `AdapterError` whose `cause` names the table, the column and the fix, on `cancel` too, which could succeed before. A custom codec that takes Instants is refused as well. See [Instants: `Date` or Temporal](https://github.com/duarteplesteves/fasti/blob/main/docs/guides/databases.md#instants-date-or-temporal).
