# Databases

fasti runs on your database, through an Adapter. It never changes your database schema: you build its tables from your [fasti schema](./schema.md), next to your own, and migrate them with your own tools.

| Adapter                                   | Lock                       | Backstop | Notes                                        |
| ----------------------------------------- | -------------------------- | -------- | -------------------------------------------- |
| [Drizzle on Postgres](#drizzle-on-postgres) | Per Resource             | Yes      | `drizzle-orm` 1.0 RC.5+                       |
| [Drizzle on SQLite](#drizzle-on-sqlite)   | The whole database         | No       | libsql file databases, one writer process     |
| [Prisma on Postgres](#prisma-on-postgres) | Per Resource               | Yes      | `@prisma/orm-postgres` 8.0.1+                 |
| [Memory](#memory)                         | In process                 | No       | For tests and prototypes                      |

For anything else, [write your own](./custom-adapter.md).

## Pass the root client

`drizzleAdapter` and `prismaAdapter` take your root database client, never the `tx` of a transaction you opened. With Drizzle an inferred `tx` is a type error, and with Prisma any `tx` is. If one gets past the types, the Adapter throws a `TypeError` as soon as you create it:

```typescript
const scheduler = createScheduler({ schema, adapter: drizzleAdapter(db) });

await db.transaction(async (tx) => {
  drizzleAdapter(tx); // type error, and throws
});
```

Inside your transaction, fasti's own would only be a savepoint, and releasing a savepoint isn't a commit:

- **Your transaction can still roll back**, after the Action returned `ok` and the after-commit Hooks sent their emails.
- **A savepoint can't change the isolation level.** On Postgres, the Resource Lock needs `READ COMMITTED`. Under an outer `REPEATABLE READ`, fasti would read an old snapshot and could book the same slot twice.

To save your own rows with an Action, write them in its [`also`](./also.md). A root-client Action called inside your transaction isn't a substitute. On Postgres it commits on its own connection, whatever your transaction does next, and can wait forever on rows your transaction has locked. On SQLite it fails with `SQLITE_BUSY`.

## Drizzle on Postgres

Build the tables and let your own drizzle-kit migrate them. `references` is optional: it adds a foreign key to your own Resource table.

```typescript
import { pgTable, integer } from "drizzle-orm/pg-core";
import {
  bookingTable,
  drizzleAdapter,
  recordTables,
} from "@fastijs/scheduler/drizzle/pg";

export const staff = pgTable("staff", { id: integer().primaryKey() });
export const appointments = bookingTable(schema, { references: () => staff.id });
// One Drizzle table per Plugin table, by logical name: here `availabilityRule`.
export const { availabilityRule } = recordTables(schema, { references: () => staff.id });

const adapter = drizzleAdapter(db);
```

Units of work, `also` and in-transaction Hooks included, run at `READ COMMITTED` whatever your database's default isolation level, because the Resource Lock needs it. A unit that fails with a deadlock or serialization failure reruns whole, up to 3 attempts.

### Waiting for the lock

Writes on one Resource take turns. By default fasti sets no limit on the wait: only your database's own settings, such as `lock_timeout`, do. To stop waiting sooner, pass a limit to either Postgres Adapter:

```typescript
const adapter = drizzleAdapter(db, { resourceLockTimeoutMs: 2000 });
// or, on Prisma
const adapter = prismaAdapter(db, { resourceLockTimeoutMs: 2000 });
```

Past it, the write fails with an `AdapterError` whose `reason` is `"ResourceLockTimeout"`: see [When the Resource Lock times out](./actions.md#when-the-resource-lock-times-out). A `lock_timeout` set in your database gives the same `reason` when it ends the wait for this lock, with or without the option.

- **The value** is a whole number of milliseconds, from 1 to 2,147,483,647. Anything else throws when you create the Adapter.
- **The shorter limit wins**, when your database has a `lock_timeout` too.
- **It covers only the wait for this lock**, not the whole Action. Waiting for a pooled connection isn't counted, and neither are your `also`, your Hooks or any other lock: fasti puts `lock_timeout` back before they run. A [rerun](#drizzle-on-postgres) after a deadlock waits again, with the full limit.
- **Leave room before your other deadlines**, such as Postgres's `statement_timeout` or Prisma's `transactionOptions: { timeout }`. Whichever ends first decides the error, and those give `reason: "Unknown"`: they also end slow work that never waited for a lock, so fasti can't tell why. With Prisma's at 5 seconds, a limit of 2 leaves 3 for the work.
- **It costs two more statements** per write. Without the option there are none.

### Indexes

The builders declare an index on the Resource id, `start` and `end` (`<table>_resource_start_idx`), or on the Resource id alone for an untimed Plugin table (`<table>_resource_idx`), so fasti's reads don't scan the whole table. After upgrading fasti, generate a migration.

On a large live table, change the generated statement to `create index concurrently` and run it outside a transaction: a plain one blocks writes until it finishes.

### The backstop

fasti's lock keeps its own writes from overlapping. The backstop is a Postgres `EXCLUDE` constraint that also refuses overlaps from writes outside fasti: no two blocking Bookings can overlap on one Resource.

Drizzle can't express `EXCLUDE`, so add it as a custom migration, after the one that creates the tables:

```bash
npx drizzle-kit generate --custom --name=fasti-backstop
```

Print the statements, and paste each into the generated file, separated by `--> statement-breakpoint`:

```typescript
import { backstopSql } from "@fastijs/scheduler/drizzle/pg";

console.log(backstopSql(schema).join("\n--> statement-breakpoint\n"));
```

drizzle-kit doesn't know about this constraint: later migrations neither include nor drop it. **Redo it by hand**, dropping the old constraint and adding the new statements in a new custom migration, when you:

- rename the Booking table, its columns or a blocking Status;
- add, remove or flip a blocking [Status](./statuses.md#changing-statuses-later).

The constraint assumes one Booking per Resource at a time, as fasti does.

The `CHECK` constraint on `status` is separate, and drizzle-kit generates its changes for you.

## Drizzle on SQLite

The same names and shapes as `drizzle/pg`, apart from the backstop, so moving between the two is an import change.

```typescript
import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { integer, sqliteTable } from "drizzle-orm/sqlite-core";
import {
  bookingTable,
  drizzleAdapter,
  recordTables,
} from "@fastijs/scheduler/drizzle/sqlite";

export const staff = sqliteTable("staff", { id: integer().primaryKey() });
export const appointments = bookingTable(schema, { references: () => staff.id });
export const { availabilityRule } = recordTables(schema, { references: () => staff.id });

const db = drizzle({ client: createClient({ url: "file:app.db" }) });
const adapter = drizzleAdapter(db);
```

Before you use it:

- **One writer process per file.** Another process writing to the same file makes units fail with `SQLITE_BUSY` instead of waiting. Cross-process writes wait on a libsql fix ([#142](https://github.com/duarteplesteves/fasti/issues/142)).
- **File databases only.** `:memory:` and embedded replicas get a single connection, so a read during a unit of work fails. Turso isn't tested.
- **Async drivers only.** A database on better-sqlite3, `node:sqlite` or `bun:sqlite` is a type error: their transactions can't stay open across an `await`. Switch to libsql: a different `drizzle(…)` import and client, with the same file, tables and queries. Sync drivers are on the [roadmap](../../ROADMAP.md#beyond-the-framework).
- **No backstop.** SQLite has no `EXCLUDE` constraint, so a write to the bookings table outside fasti isn't caught by the database.

Set it up:

- **Use WAL**: run `PRAGMA journal_mode = WAL` once, in your own setup. fasti never runs it ([ADR 007](../adr/007-hybrid-schema-ownership.md)).
- **Foreign keys** from `references` are enforced only with `PRAGMA foreign_keys = ON` on each connection.
- **Leave libsql's `timeout` unset.** A busy timeout blocks Node's event loop while it waits.

How it behaves:

- **The lock is the whole database.** Units on one `db` run one after another, each inside `BEGIN IMMEDIATE`, so writes to different Resources take turns. Waiting never blocks the event loop.
- **Storage.** Instants are integer milliseconds, Plugin `date` and `time` columns ISO text, `json` and `dates` columns JSON text, and Status `text` with a `CHECK` over its stored values.
- **Indexes.** The builders declare the same [indexes as on Postgres](#indexes): generate a migration after upgrading. With UUID Resource ids they ignore letter case, and are named `<table>_resource_nocase_start_idx` and `<table>_resource_nocase_idx`.
- **UUID Resource ids ignore letter case.** With `column.uuid()` ids, `0193B6E2-…` and `0193b6e2-…` name the same Resource, as on Postgres. Ids are stored as you wrote them, and `text` ids stay case-sensitive. A foreign key still needs the parent key's exact spelling.

### Upgrading a database with UUID Resource ids

fasti 0.10 and earlier compared UUID Resource ids exactly on SQLite, so one Resource could be booked twice under two spellings. Only schemas with `resource: { idType: column.uuid() }` need these steps.

1. **Look for collisions.** Two rows of your own Resource table whose ids differ only in case are now one Resource to fasti. Any overlaps already booked across two spellings stay as they are. fasti never merges or rewrites them, so decide what to do with each. Look for Blocks and other Plugin records under two spellings the same way: they now belong to one Resource, so replacing its rules, for example, replaces the rules under both.

   ```sql
   select lower(id), count(*) from rooms group by lower(id) having count(*) > 1;

   -- Overlapping Bookings under two spellings. Filter on your blocking Statuses.
   select a.id, b.id
   from booking a
   join booking b
     on a."resourceId" = b."resourceId" collate nocase
     and a."resourceId" < b."resourceId"
     and a."start" < b."end" and b."start" < a."end";
   ```

2. **Generate and apply a migration**, as after any upgrade. It replaces the Resource index of the Booking table and of each Plugin table with one that ignores case. Until you apply it, lookups are correct but scan the whole table.

With foreign keys on, deleting a Resource scans fasti's tables that reference it, because SQLite's own check can't use an index that ignores case. If you delete Resources often, add a plain index on the Resource column in a custom migration.

## Prisma on Postgres

Needs Prisma 8.0.1 or later. Postgres only. fasti gives your contract a model for the Booking table and for every Plugin table, and Prisma's tooling creates the tables. How depends on what your contract is written in: TypeScript or `.prisma` files.

### With a TypeScript contract

Spread `prismaModels` into your contract:

```typescript
import { defineContract, postgres18, postgresDriver } from "@prisma/orm-postgres/contract-builder";
import postgres from "@prisma/orm-postgres/runtime";
import { prismaAdapter, prismaModels } from "@fastijs/scheduler/prisma";

const requiredCapabilities = [...postgres18, ...postgresDriver] as const;

export const contract = defineContract({ requiredCapabilities }, (helpers) => {
  const staff = helpers
    .model("staff", {
      fields: { id: helpers.field.column(helpers.type.Int()).id() },
    })
    .sql({ table: "staff" });

  return {
    models: {
      staff,
      ...prismaModels(schema, helpers, { references: { model: staff, field: "id" } }),
    },
  };
});

const db = postgres({ contract, url: process.env.DATABASE_URL! });
const adapter = prismaAdapter(db);
```

`requiredCapabilities` is Prisma's own list of what your contract needs. Take the one for your oldest Postgres, `postgres15` to `postgres18`, and keep `postgresDriver`: without it Prisma has no transactions, which fasti needs.

### With a `.prisma` contract

fasti's models go in a file of their own, `fasti.prisma`, which `prisma.config.ts` rewrites from your schema every time Prisma runs. Don't edit it by hand.

1. Write the file from `prisma.config.ts`, and point `contract` at a glob, so Prisma reads your files and fasti's as one contract:

   ```typescript
   // prisma.config.ts
   import "dotenv/config";
   import { writeFileSync } from "node:fs";
   import { defineConfig as ormConfig, postgres18, postgresDriver } from "@prisma/orm-postgres/config";
   import { definePrismaConfig } from "prisma/config";
   import { prismaSchema } from "@fastijs/scheduler/prisma";
   import { schema } from "./src/schedule";

   writeFileSync(
     "./src/prisma/fasti.prisma",
     prismaSchema(schema, { references: { model: "Staff", field: "id" } }),
   );

   export default definePrismaConfig({
     orm: ormConfig({
       contract: {
         path: "./src/prisma/*.prisma",
         requiredCapabilities: [...postgres18, ...postgresDriver],
       },
       db: { connection: process.env["DATABASE_URL"]! },
     }),
   });
   ```

   If your `.prisma` files already have a `capabilities` block, as `prisma orm init` writes, leave `requiredCapabilities` out: Prisma refuses both. The block needs `+postgresDriver` too.

   Use a glob, not a directory: Prisma doesn't read a directory. Keep `schema` in a module with no side effects, since `prisma.config.ts` imports it.

2. `references` names your Resource model and its key field, as your `.prisma` files name them. fasti's models declare the foreign key (`ON DELETE RESTRICT`), so your model needs no new field. The field's type must be the Resource id's exactly: `Int4` for `column.integer()`, `String` for `column.text()`, `Uuid` for `column.uuid()`. Prisma doesn't check this. Without `references` there is no foreign key.

3. Run Prisma as usual: `prisma contract emit`, then `prisma migration plan`, then add [the backstop](#the-backstop-on-prisma) before `prisma db migrate`.

At runtime nothing changes: load the emitted contract and pass `prismaAdapter(db)`, as above.

fasti's models are named `FastiBooking` and `Fasti<PluginTable>`, whatever you call the tables in `names`. So when you rename a table or column, add a Plugin or change a Developer Field, the next Prisma command rewrites `fasti.prisma` and `prisma migration plan` writes the migration, with renames as `RENAME`, not as a drop and an add. This covers the models fasti generates, not [those you keep yourself](#keep-your-own-model). Commit `fasti.prisma` with your migrations.

#### Keep your own model

Prisma allows one model per table. If you want your own model of a fasti table, for example with relations, extra columns, defaults or indexes, list the table in `omit`, and fasti generates the rest:

```typescript
// src/schedule.ts
export const schema = defineSchema({
  names: {
    columns: { booking: { resourceId: "staff_id", start: "starts_at", end: "ends_at" } },
    tables: { booking: "appointments", block: "time_off" },
  },
  plugins: [availability(), blocks({ fields: {} })],
  resource: { idType: column.uuid() },
});

// prisma.config.ts: writes FastiAvailabilityRule and FastiBlock, but no FastiBooking
writeFileSync(
  "./src/prisma/fasti.prisma",
  prismaSchema(schema, {
    omit: ["booking"],
    references: { model: "Staff", field: "id" },
  }),
);
```

```prisma
// use prisma-8
model Staff {
  id Uuid @id
  appointments Appointment[]
  @@map("staff")
}

model Appointment {
  id Uuid @id
  staffId Uuid @map("staff_id")
  startsAt DateTime(as: temporal, precision: 3) @map("starts_at")
  endsAt DateTime(as: temporal, precision: 3) @map("ends_at")
  status String
  source String @default("web") // yours: fasti doesn't know it
  staff Staff @relation(fields: [staffId], references: [id], onDelete: Restrict, index: false)

  @@index([staffId, startsAt, endsAt], map: "appointments_resource_start_idx")
  @@check(expression: sql`"status" in ('booked') or "status" in ('cancelled')`, name: "appointments_fasti_status")
  @@map("appointments")
}
```

`omit` takes logical names: `"booking"`, or a Plugin table's name such as `"block"`, not `"time_off"`. It only leaves the model out of the file. fasti still reads and writes the table, so your model must have every column fasti expects, with the same types; an instant column can also be [read as `Date`](#instants-date-or-temporal). fasti finds tables and columns by their names in the database, so your model and field names are up to you.

**To take over a generated model**, move it from `fasti.prisma` to a file of your own, rename it, and add its table to `omit`. Until you change more than the model's name, there is nothing to migrate. Then extend it.

**To use a table you already have**, map its names in [`names`](./schema.md), and bring its columns to the types fasti generates, or to `DateTime` for [an instant your app reads as `Date`](#instants-date-or-temporal). If they are `timestamp` now, check which timezone the data is in first. Review the plan from `prisma migration plan` before you apply it: it must not drop or recreate a table that has data, or remove constraints you need.

**In either case, check the Booking backstop**, even if Prisma plans no migration. Compare the table's Postgres `EXCLUDE` constraint with `backstopSql(schema)` from `@fastijs/scheduler/prisma`: it must reject overlapping `[start, end)` ranges for the same Resource, using the mapped columns and only the stored values of blocking Statuses. If it's missing or out of date, [add or replace it in the migration](#the-backstop-on-prisma). If Prisma plans none, review and apply the SQL change separately.

The model is then yours to maintain:

- **Its columns, constraints, indexes, defaults, relations and migrations.** Renaming something in `names` or adding a Developer Field no longer updates it, so make the same change in your model.
- **Extra required columns** need a database default or a [Developer Field](./schema.md), because fasti's inserts fill only the columns it knows.
- **The Status `CHECK`.** When you add a Status or flip its `blocking`, edit the two lists in the `CHECK`: blocking stored values first, then the rest. That changes the contract, so `migration plan` writes a migration, and you can add [`backstopStep(schema)`](#the-backstop-on-prisma) to it. Without that `CHECK`, or if you leave it as it was, Prisma may have nothing to plan, and you must update the backstop yourself.
- **Your own exclusion constraints.** `backstopStep` keeps them, whatever their names. Only `<booking table>_no_overlap` is reserved for fasti's.

If you keep your own model of every table, you can stop calling `prismaSchema`. Remove the old `fasti.prisma` from the contract glob or rewrite it once with every table in `omit` so only the header remains. Otherwise Prisma still reads the old models and rejects the duplicate tables.

#### Instants: `Date` or Temporal

fasti stores every instant as `timestamptz(3)`: `start`, `end`, and each `column.instant()` of yours or a Plugin's. In your own model, Prisma can read such a column as `Date` or as `Temporal.Instant`. fasti looks up each column's type in your contract and converts, so both can be in one contract, one table or one row. fasti's own API takes and returns `Temporal.Instant` either way, and your own queries, on `tx` too, get the type you declared.

| In your `.prisma` model                | Postgres type    | Your queries read  | With fasti                                                          |
| -------------------------------------- | ---------------- | ------------------ | ------------------------------------------------------------------- |
| `DateTime`                             | `timestamptz(3)` | `Date`             | Works                                                               |
| `DateTime(as: temporal, precision: 3)` | `timestamptz(3)` | `Temporal.Instant` | Works; what fasti generates                                         |
| `DateTime(storage: timestamp)`         | `timestamp(3)`   | `Date`             | Not supported: `AdapterError`, and no backstop on `start` and `end` |
| `TimestampInstant(3)`                  | `timestamp(3)`   | `Temporal.Instant` | Not supported: Actions run, but no backstop on `start` and `end`    |

Other precisions of the Temporal types work too, as before. A type that reads as neither, such as `DateTime(as: string)`, or a `Date` at another precision, such as `DateTime(precision: 6)`, gives an `AdapterError` whose `cause` names the table, the column and the fix. A `Date` has no microseconds, so fasti couldn't recognize a row that has them when it updates it.

**`DateTime` and `DateTime(storage: timestamp)` both read as `Date`, but store different things.** `timestamptz` is a point in time. `timestamp` is a date and a time with no timezone, so the same value means different instants depending on who reads it, and Postgres refuses it in the backstop.

**Before you migrate a `timestamp` column to `timestamptz`**, find out which timezone its values are in, from every writer: your app, jobs, imports and manual SQL. Without a `USING` clause, Postgres converts them in the migration session's timezone, which can move every Booking. State it in the migration, for example `ALTER COLUMN starts_at TYPE timestamptz(3) USING starts_at AT TIME ZONE 'UTC'`. fasti can't work this out for you.

### On either contract

- **The lock** is the same advisory lock as the Drizzle Postgres Adapter's, so units through either on one Resource exclude each other.
- **Isolation and retries** are the same too: `READ COMMITTED`, and a unit that fails with a serialization failure or deadlock reruns whole, `also` included, up to 3 attempts. `tx` is Prisma's own transaction.
- **Waiting for the lock** has no limit from fasti by default, but it counts towards Prisma's `transactionOptions: { timeout }`. Set a shorter [`resourceLockTimeoutMs`](#waiting-for-the-lock) to tell that wait from other failures.
- **Prisma's transaction deadline** is [below](#when-prismas-transaction-times-out).
- **Indexes.** The models declare the same [indexes](#indexes), under the same names: plan a migration after upgrading.

### When Prisma's transaction times out

Prisma's `transactionOptions: { timeout }` limits the whole transaction: the wait for the lock, your Policies, `also` and in-transaction Hooks. Past it:

- **The Action fails at once** with an `AdapterError`: its `reason` is `"Unknown"`, and its `cause` is Prisma's error, with `code: "RUNTIME.TRANSACTION_TIMEOUT"`. Nothing is saved, no after-commit Hook runs, and fasti doesn't retry.
- **Code of yours that is already running isn't stopped.** JavaScript can't cancel a Promise, so an `also` or Hook that was running carries on until it settles, though the Action has already failed. Its writes through `tx` are refused, and what it returns or throws is ignored. Anything it does outside `tx` still happens.
- **Nothing starts after it**: no further Policy, Plugin busy time, `also` or in-transaction Hook.
- **In the Effect form, releasing the Layer waits for that code**, so it never loses the services it uses: see [Shutdown](./effect.md#shutdown). In the plain form, disconnecting is up to you: a failed Action's `also` or Hook may still be running.

Give the calls you make in `also` and in Hooks their own timeouts, shorter than Prisma's.

### The backstop on Prisma

Prisma can't express `EXCLUDE` either, and it refuses a migration that doesn't change the contract. So the backstop goes into a migration that `prisma migration plan` writes. This is the same for both contract sources:

1. Run `prisma migration plan --name <name>` as usual.
2. In the `migration.ts` it wrote, import `backstopStep` and your schema, and add `backstopStep(schema)` at the end of `operations`:

   ```typescript
   import { backstopStep } from "@fastijs/scheduler/prisma";
   import { schema } from "../../../src/schedule.ts";

   // In `operations`, after the planned steps:
   backstopStep(schema),
   ```

3. Re-emit it with `node migrations/app/<dir>/migration.ts` (or `bun migrations/app/<dir>/migration.ts`), then run `prisma db migrate`.

Do this in the migration that creates the Booking table. Do it again in any later migration that touches the Booking table: renaming it, its columns or a Status, or adding, removing or flipping a blocking Status. With fasti's generated Booking model, each of these changes the contract, so `migration plan` always writes a migration for it. With [your own model](#keep-your-own-model), that depends on its `CHECK`. The step replaces fasti's old constraint, even under an old name, and does nothing when the constraint is already right. It leaves your own constraints alone.

- Run each `migration.ts` once, right after planning. Running an old one again rebuilds its backstop from today's schema.
- If your schema's imports use `.js` specifiers, re-emit with `npx tsx migrations/app/<dir>/migration.ts`: plain `node` can't resolve them. Bun can, so `bun` works either way.
- `prisma db update` and `db init` don't run migrations, so the databases they build have no backstop, or an old one. fasti's lock still keeps its own writes apart.

#### Constraints `backstopStep` refuses to touch

`backstopStep` marks its constraint with a comment, `fasti backstop: <the SQL that added it>`, and only ever drops a constraint that has one. Without that comment, a constraint isn't fasti's, whatever its name. That includes one you added with `backstopSql`. The migration fails, with every constraint still in place, when:

- **something else already has the name `<booking table>_no_overlap`**, such as a backstop you added with `backstopSql`, or
- **two constraints on the Booking table have fasti's comment.** Remove the comment from the one that isn't fasti's: `COMMENT ON CONSTRAINT <name> ON <table> IS NULL`.

To see what is there:

```sql
SELECT conname, pg_get_constraintdef(oid), obj_description(oid, 'pg_constraint')
FROM pg_constraint
WHERE conrelid = to_regclass('"booking"') AND contype = 'x'; -- your Booking table, in double quotes
```

**To replace a backstop without the comment**, first check that its definition really is fasti's: your Resource column `WITH =`, `tstzrange(<start>, <end>, '[)') WITH &&`, and a `WHERE` that lists blocking Statuses. Then drop it by name in the same migration, just before the step. Prisma runs the migration in one transaction, so if it fails, the old constraint stays:

```typescript
import { rawSql } from "@prisma/orm-postgres/migration";

// In `operations`, after the planned steps:
rawSql({
  id: "drop-old-backstop",
  label: "Drop the backstop added by hand",
  operationClass: "widening",
  target: { id: "postgres" },
  precheck: [],
  execute: [
    {
      description: "Drop booking_no_overlap",
      sql: 'alter table "booking" drop constraint if exists "booking_no_overlap"',
    },
  ],
  postcheck: [],
}),
backstopStep(schema),
```

Do the same if you renamed the table and the old backstop, without the comment, is still there under the old name. The step can't tell it from one of yours, so it keeps it and adds the new one next to it.

#### Migrations written with fasti 0.10 or 0.11

In those versions, `backstopStep` dropped **every** exclusion constraint on the Booking table whose name ended in `_no_overlap`, yours included, and the migration still succeeded. Upgrading fasti doesn't change migrations already written, and doesn't bring back a dropped constraint. If you have such a constraint of your own:

1. **Check each database that ran one:** run the query above and compare the result with the constraints you expect.
2. **Look for migrations still to run:** in the `ops.json` next to each `migration.ts`, an old step is described as `Drop every earlier backstop`. If no database has run it and no later migration touches the Booking table, emit it again with the new version. Otherwise leave it as it is, since running the file again rebuilds its backstop from today's schema, and put your constraint back afterwards, as in step 3. Never edit a migration a database has applied.
3. **To put your constraint back**, first look for rows that overlap: Postgres refuses to add it while there are any. Then use a `rawSql` operation like the one above, in the next migration Prisma plans for a contract change. Give it two statements, `alter table … drop constraint if exists …` and then your `alter table … add constraint …`, so it also works on databases that still have the constraint, and on new ones that run every migration from the start. If you can't wait for the next migration, run the same two statements on the database yourself in one transaction, and still add the operation later.

## Rules finer than a microsecond

fasti 0.10 and earlier let `availability.set` save `timeWindow` edges finer than a microsecond, which it now refuses. Postgres had already rounded them, and fasti doesn't repair saved rules.

**On Postgres**, with Drizzle or Prisma, two kinds of rule are broken. A window that ended within half a microsecond of midnight, such as at `23:59:59.999999999`, is stored as ending at `24:00:00`, and every read, search, booking and `availability.set` for its Resource gives `AdapterError`. A window whose two edges rounded to the same time makes searches and bookings give `AdapterError`. Find both:

```sql
select * from "availabilityRule"
where "windowEnd" = '24:00:00' or "windowStart" >= "windowEnd";
```

Use your own table and column names if you renamed them. Decide what each window should be, and fix the rows in a migration of your own. For windows that meant "until the end of the day":

```sql
update "availabilityRule" set "windowEnd" = '23:59:59.999999'
where "windowEnd" = '24:00:00' and "windowStart" < '23:59:59.999999';
```

It skips windows with no time left in them. Rewrite or delete those too: one broken rule is enough to fail its Resource.

**On SQLite**, nothing was rounded, and these rules still work. But passing one from `get` back to `set` is now `InvalidParams`. Find them with `length("windowStart") > 15 or length("windowEnd") > 15`.

## Memory

For tests and prototypes: nothing is persisted.

```typescript
import { memoryAdapter } from "@fastijs/scheduler/memory";

const scheduler = createScheduler({ adapter: memoryAdapter(), schema });
```

It holds the same lock and runs the same checks as the others, so it fits unit tests of your booking code. Its `tx` is `undefined`, so test an `also` that writes through `tx` on your real database.
