# @fastijs/scheduler

## 0.13.0

### Minor Changes

- d827e30: `findSlots` can search several Resources in one call: `findSlots({ ...search, resourceIds: ["room-1", "room-2"] })`, for an "any available" calendar. You get one flat list by start, each slot with its `resourceId`; a tie goes to the Resource listed first. Pass exactly one of `resourceId` and `resourceIds`: both, neither, or an id of the wrong type is a type error, and `InvalidParams` at runtime before any database call. The 10,000 Grid-time limit is shared across the Resources, and going over is `InvalidParams` at `resourceIds`. If one Resource fails, the whole search does. `FindSlotsParams` is now a union type, not an interface: if you extend it with `interface`, use a type alias with `&` instead, and don't use a plain `Omit` or `Pick` on it, which merges the two forms. See [On several Resources](https://github.com/duarteplesteves/fasti/blob/main/docs/guides/actions.md#on-several-resources).
- 3010d38: Read stored records through the scheduler, in both forms: `getBooking({ id })`, `listBookings({ resourceId, from, to })` and, with `blocks()`, `blocks.get({ id })`. They return the same records as the write Actions, with your Developer Fields and logical Statuses. A missing one is `BookingNotFound` or `BlockNotFound`. `listBookings` returns every Booking overlapping `[from, to)` on one Resource, `cancelled` ones too, by start and then id. It has no row limit, so pass a calendar-sized range. These reads don't authorize access: check the caller first. **A Plugin can no longer be named `getBooking` or `listBookings`**: `defineSchema` throws, so rename yours. See [Actions](https://github.com/duarteplesteves/fasti/blob/main/docs/guides/actions.md#getbooking).

### Patch Changes

- 4c177e8: `findFirstSlot` does less work when many slots are free. The slot it returns, the Policy checks it runs and its failures are unchanged.
- 3738365: `findSlots({ resourceIds })` orders large listings faster. The slots and their order are unchanged.
- d1c6237: On the Drizzle Postgres Adapter, `findSlots({ resourceIds })` and `findFirstSlot` make fewer queries over four or more Resources, and are faster for a staff calendar under load. The slots they return are unchanged. Resources read together also fail together: a Policy `load` that catches its own failed read no longer saves the search.

## 0.12.0

### Minor Changes

- 2c91fde: **Breaking (installation):** `effect` is now a required peer dependency (`^4.1`) instead of a regular one, so fasti uses your app's version of Effect. Fixed: in a monorepo with two versions of Effect 4, `@fastijs/scheduler/effect` could get a different one from your app, and correct code didn't type-check (`yield*` on an Action gave `never`, and `also` matched no overload).
  
  npm, Bun, pnpm and nub install the peer by default, so most apps change nothing. If yours has that turned off, run `npm install effect@^4.1`. If you import Effect, declare it in the package that does. An app that depends on an incompatible Effect, such as 3.x, now has a peer conflict, even if it uses only the plain API or the Core: npm refuses the install, and other package managers may allow it, but the plain API then fails on import. Move to Effect 4 first, or stay on `0.11`. No code changes. See [Migrating from 0.11](https://github.com/duarteplesteves/fasti/blob/main/docs/guides/migrating.md#from-011).
- 911d7b3: A Policy can judge the Booking's own Developer Fields, such as which customer or service it is for: `definePolicy(schema, { name, appliesTo: ["book", "reschedule"], requiresFields: ["customerId"] }, load, check)`, in the plain and the Effect form. `load` and `check` get those fields, and only those, as `fields`, with the values the write would store. `findSlots` and `findFirstSlot` then need them too, as a type error when missing: `findSlots({ ...search, fields: { customerId } })`, so a search hides exactly the slots `book` would refuse for that customer. With `excludeBookingId` they come from the Booking, and `fields` is an optional patch. A missing or wrongly typed value is `InvalidParams` before any database call. Register Policies directly from `definePolicy`, `notice` or `buffer`. Both scheduler forms now reject hand-built or spread copies, which could give callbacks a different field list. See [Using the Booking's own fields](https://github.com/duarteplesteves/fasti/blob/main/docs/guides/policies.md#using-the-bookings-own-fields).
- 82775c8: `prismaAdapter` works with instant columns your Prisma contract reads as JavaScript `Date`, Prisma's default `DateTime`, so you can keep your own model of a fasti table without moving the rest of your app to Temporal. It looks up each column in your contract, so `Date` and Temporal columns can be in one table. fasti's API still takes and returns `Temporal.Instant`, your own queries keep the types you declared, and generated models don't change. An instant column of a type fasti can't use, such as `DateTime(storage: timestamp)`, `DateTime(as: string)` or `DateTime(precision: 6)`, now gives an `AdapterError` whose `cause` names the table, the column and the fix, on `cancel` too, which could succeed before. That includes your own `column.instant()` fields: one with a value in a column of such a type makes the whole Booking unreadable, even when `start` and `end` are fine, so every read of it fails. A custom codec that takes Instants is refused as well. See [Instants: `Date` or Temporal](https://github.com/duarteplesteves/fasti/blob/main/docs/guides/databases.md#instants-date-or-temporal).
- b1070bc: `prismaSchema` in `@fastijs/scheduler/prisma` takes `omit`, so you can keep your own Prisma model of a fasti table, with your relations, extra columns, defaults and indexes: `prismaSchema(schema, { omit: ["booking"] })`. Until now Prisma refused the contract with `CONTRACT.NAME_DUPLICATE`. `omit` takes logical names, `"booking"` or an installed Plugin's table, and any other name is a type error and throws. fasti still reads and writes the table, so your model must have the columns it expects, and its constraints and migrations are yours. Without `omit`, the file doesn't change. See [Keep your own model](https://github.com/duarteplesteves/fasti/blob/main/docs/guides/databases.md#keep-your-own-model).
- d3359e5: **Breaking (types, Drizzle):** `drizzleAdapter`, on Postgres and SQLite, no longer accepts the `tx` of a transaction you opened, which used to compile. `drizzleAdapter` and `prismaAdapter` also throw a `TypeError` when they are created over one, for JavaScript and wider types.
  
  Fixed: over an open transaction, fasti's own was only a savepoint, so an Action could return `ok` and run its after-commit Hooks before your transaction committed, or even if it rolled back. On Postgres, an outer `REPEATABLE READ` could also let two Bookings overlap. Pass the root database client, and move writes that belong with an Action into its `also`. See [Migrating from 0.11](https://github.com/duarteplesteves/fasti/blob/main/docs/guides/migrating.md#from-011).
- f716d01: `AdapterError` has a `reason`: `"ResourceLockTimeout"` when a write gave up waiting for other writes on the same Resource, and `"Unknown"` for everything else, so you can tell that apart from other database failures without reading your driver's error. `drizzleAdapter` on Postgres and `prismaAdapter` take `resourceLockTimeoutMs` to limit that wait. A `lock_timeout` set in your database is recognised too. Without the option, nothing changes in how long a write waits or what SQL it runs. fasti doesn't retry a lock timeout, and it isn't a `SlotConflict`: the time was never checked. If you build `AdapterError`-shaped objects yourself, TypeScript now asks for `reason`; `new AdapterError(cause)` still works. Prisma's own transaction timeout still gives `"Unknown"`: set a shorter `resourceLockTimeoutMs` to get the precise one. See [Waiting for the lock](https://github.com/duarteplesteves/fasti/blob/main/docs/guides/databases.md#waiting-for-the-lock).

### Patch Changes

- a8d1c4a: Fixed: `backstopStep` in `@fastijs/scheduler/prisma` dropped your own exclusion constraints on the Booking table when their names ended in `_no_overlap`, and the migration still succeeded. It now replaces only the constraint it marked as its own, with the comment it has always left on it, whatever the names are. If something else has the name `<booking table>_no_overlap`, such as a constraint you added with `backstopSql`, or if two constraints have fasti's comment, the migration now fails before dropping anything and says what to do.
  
  **If you have such a constraint, check your databases and migrations.** Upgrading doesn't change migrations already written with 0.10 or 0.11, which can still drop it, and doesn't restore one already dropped. See [Migrations written with fasti 0.10 or 0.11](https://github.com/duarteplesteves/fasti/blob/main/docs/guides/databases.md#migrations-written-with-fasti-010-or-011).
- a8d1c4a: The Conformance Suite no longer fails at random on an Adapter with the backstop: the Bookings it generates never overlap by chance.
- 0083734: When Prisma's transaction timeout ends a write while your code is still running in it, fasti no longer starts the next Policy, Plugin busy time, `also` or Hook on the dead transaction, and releasing the Effect form's Layer waits for the code that is still running. Before, the Layer could release a Hook's services and then run that Hook. The Action still fails at the timeout with the same `AdapterError`, and nothing is saved. A custom Adapter whose database client can end a transaction early can say so with the new optional `expired` on the locked handle. See [When Prisma's transaction times out](https://github.com/duarteplesteves/fasti/blob/main/docs/guides/databases.md#when-prismas-transaction-times-out).

## 0.11.0

### Minor Changes

- 35dd8a2: `@fastijs/scheduler/prisma` now runs on the stable Prisma 8 and is no longer experimental. The `@prisma/orm-postgres` peer dependency is `^8.0.1`.
  
  **Breaking:** Prisma 8's release candidates are no longer supported. Follow [Prisma's upgrade guides](https://github.com/prisma/orm/releases/tag/v8.0.1), which can ask you to run `prisma db sign` once per database. `defineContract` now needs your capabilities: `defineContract({ requiredCapabilities: [...postgres18, ...postgresDriver] }, …)`. fasti's own tables don't change, so there is no migration for them.
  
  Fixed: a schema that kept fasti's default `status` column was refused by Prisma with `CONTRACT.CHECK_NAME_RESERVED`. The Status `CHECK` is now named `<booking>_fasti_status` on a Booking table with a `status` column, and keeps its name on any other.

### Patch Changes

- 4208586: Fixed: on Postgres, `availability.set` could save a rule that no longer read back. A window ending at `23:59:59.999999999` was rounded to `24:00:00`, and after that every read, search and replacement of that Resource's rules failed. A `timeWindow` edge finer than a microsecond is now refused with `InvalidParams`, on every Adapter. If you use `23:59:59.999999999` as the end of a day, change it to `23:59:59.999999`. fasti doesn't repair rules already saved: see [Rules finer than a microsecond](https://github.com/duarteplesteves/fasti/blob/main/docs/guides/databases.md#rules-finer-than-a-microsecond).
- b11b457: `findFirstSlot` now searches at most eight Resources at a time. It used to search all of them at once, so one call over many Resources could use up the database's connection pool. It still searches every Resource, and a tie still goes to the one listed first.
- 83bb502: Fixed: `findSlots`, `findFirstSlot` and the Core's `findFreeSlots` could go over the limit of 10,000 Grid times. The limit was checked against an estimate from the search's span, but the Grid restarts at each midnight, so a range that starts late in a day can have more. With many Resources, `findFirstSlot` could do up to twice the allowed work. Such a search is now refused with `InvalidParams`, before any read.
- a3c2c05: Fixed: on the memory Adapter, changing a value you had passed in or read back could change the stored one, even after a veto rolled the write back. For example, editing a rule in the `previous` that `availability.set` gives `also` changed the stored rule. Values are now copied on the way in and out, as a database does.
- 4e4f298: Fixed: `expandRules` threw a `RangeError` when `from` and `to` were in different calendars, such as an ISO start and a Gregorian end. It now counts the days between them whatever their calendars, and the windows stay in `from`'s calendar.
- 5172a4c: Fixed: `findSlots`, `findFirstSlot` and the Core's `findFreeSlots` could offer a slot ending after year 9999, which `book` then refused. Such a search is now `InvalidParams` at `duration`, naming the start, before any read. `blocks.list` now refuses a `from` or `to` outside the years 0001–9999, as the other Actions do.
- 2929d26: Fixed: a `relax` entry that may be one of several names (`relax: [name]`, with `name: "availability" | "notice"`) no longer drops all of those Policies from the error type. Only a Policy the call always relaxes is dropped, so `PolicyViolation` stays for the others. This changes types only, but an exhaustive error handler may now have to handle `PolicyViolation` where it was missing.
- 3f00c2d: Fixed: on Drizzle SQLite and the memory Adapter, a `column.uuid()` Resource id in another letter case named a different Resource, so one Resource could be double-booked. UUID Resource ids now ignore letter case there too, as on Postgres. Stored ids aren't rewritten, and `text` ids stay case-sensitive.
  
  **Drizzle SQLite with UUID Resource ids:** generate a migration after upgrading. It replaces fasti's Resource indexes with ones that ignore case, named `<table>_resource_nocase_start_idx` and `<table>_resource_nocase_idx`. Until you apply it, lookups are correct but scan the whole table. First check for Resources whose ids differ only in case. With foreign keys on, deleting a Resource now scans the tables that reference it. See [Upgrading a database with UUID Resource ids](https://github.com/duarteplesteves/fasti/blob/main/docs/guides/databases.md#upgrading-a-database-with-uuid-resource-ids).
  
  The conformance suite checks this for UUID schemas, so a custom Adapter that compares UUID Resource ids exactly now fails it.

## 0.10.0

### Minor Changes

- 5403c26: **Breaking:** `defineHook` and `definePolicy` take the definition first, then their functions as arguments, in the order they run: `defineHook(schema, adapter, { when, appliesTo }, run)`, `definePolicy(schema, { name, appliesTo }, check)` and `definePolicy(schema, { name, appliesTo }, load, check)`. Behaviour and the returned values don't change. A plain Hook or `load` that returns an Effect, and a `check` that returns a Promise or an Effect, are now type errors. See [Migrating](https://github.com/duarteplesteves/fasti/blob/main/docs/guides/migrating.md#from-09).
  
  `@fastijs/scheduler/effect` adds Effect-native `defineHook` and `definePolicy`. Their handler, or `load`, returns an Effect; pass it directly, or an Effect that obtains your services and returns it. `Scheduler.layer` builds each once, so the Layer carries their services and setup failures, and a missing service is a type error. Handlers run with the caller's Clock, span and log annotations, with no nested runtime. A native `load` failing with its own error fails the Action as a named `PolicyLoadError`, never a refusal, even under `relax`.
  
  An after-commit Hook that interrupts itself is now logged and the next Hook runs; the Action used to fail although the Booking was saved.
- 4ebf00f: New `backstopStep(schema)` in `@fastijs/scheduler/prisma` (experimental, Prisma 8, Postgres): add it to a migration `prisma migration plan` wrote, and it creates the backstop, replaces an earlier one (even under a renamed table's old name), and skips itself when the constraint already matches the schema. The databases guide's Prisma section shows the step; it replaces pasting `backstopSql` into `prisma migration new`, which Prisma 8 doesn't support.
  
  **One-time migration on upgrade:** `prismaModels` now writes the Status `CHECK` as `<status> in (<blocking>) or <status> in (<the rest>)`. It allows the same values, but its expression and name change, so your next `prisma migration plan` writes a migration that drops and re-adds the Booking table's Status `CHECK`. From now on, flipping a Status's `blocking` changes the contract too, so `migration plan` writes a migration you can add `backstopStep(schema)` to. Drizzle's `bookingTable` is unchanged.
- e656960: New `prismaSchema(schema, { references? })` in `@fastijs/scheduler/prisma` (experimental, Prisma 8, Postgres): fasti's tables as a `.prisma` file, for contracts written in Prisma's schema language. Write it to `fasti.prisma` from `prisma.config.ts` and point `contract.path` at a glob; it compiles to the same storage as `prismaModels`. Models are named `FastiBooking` and `Fasti<PluginTable>` whatever `names` says, so a rename plans as `RENAME`. `references: { model: "Staff", field: "id" }` adds the foreign key with no field on your model. The backstop is `backstopStep(schema)`, as for a TypeScript contract. The databases guide's Prisma section covers both contract sources.
- d274706: Releasing the Effect form's Scheduler Layer now waits for every write still running on it, its after-commit Hooks included, before it releases the services your Hooks and Policies acquired. A write whose caller was interrupted could until now find its Mailer or database closed under it. After `runtime.dispose()`, or once a program with `Effect.provide` returns, no write is still using the database. There is nothing to configure, and interrupting an Action still returns at once. See [Shutdown](https://github.com/duarteplesteves/fasti/blob/main/docs/guides/effect.md#shutdown).
  
  **Behaviour change:** a Layer provided per request now holds that request until its writes settle, even after an `Effect.timeout` on the Action, and a Hook that never settles holds shutdown open. Provide the Layer at application scope, and set timeouts on what your Hooks call. A write started once the release has begun dies before it takes the Resource Lock and saves nothing, so a scheduler returned out of `Effect.provide(AppScheduler, live)` no longer writes: use `ManagedRuntime.make(live)`. See [Migrating](https://github.com/duarteplesteves/fasti/blob/main/docs/guides/migrating.md#from-09).
- 99be6c7: `duration` in `findSlots`, `findFirstSlot` and the Core's `findFreeSlots` can now be a function that chooses the length for each start: `duration: (start) => (start.dayOfWeek === 1 ? 60 : 30)`. `start` is a `Temporal.ZonedDateTime` in the search's `timezone`. The function must be pure and synchronous, since every length is chosen before anything is read. A start whose length doesn't fit has no slot, and a bad value is `InvalidParams` naming the start. A number works as before. The new `SlotDuration` type is exported from `@fastijs/scheduler` and `@fastijs/scheduler/core`.
  
  **Type change:** code that reads `FindSlotsParams["duration"]`, `FindFirstSlotParams["duration"]` or `FindFreeSlotsParams["duration"]` as a `number` stops compiling, because it can now be a function. Type your own value as `number`, or narrow it first.
- 2a33446: Write Actions now report what their transaction did: how long until it was entered, how often the Adapter reran it, whether it committed, and which after-commit Hooks failed. In the plain form, pass `onDiagnostic` to `createScheduler`, or as a write Action's new second argument for one call: `scheduler.book(params, { onDiagnostic })`. In the Effect form, the same events go to your `Logger` at debug level, with your annotations and span. Events never carry ids, Developer Fields or errors. The new types are `Diagnostic`, `DiagnosticHandler` and `WriteOptions`. See [Diagnostics](https://github.com/duarteplesteves/fasti/blob/main/docs/guides/actions.md#diagnostics).
  
  **Behaviour change:** the log entry for a failed after-commit Hook no longer includes the error, which could hold your provider's data. It has the `action` and the kind of failure. To keep the details, catch the error in the Hook and log what is safe.
  
  **Type change:** because of the second argument, passing a plain write Action straight to `map`, as in `list.map(scheduler.cancel)`, no longer compiles. Wrap it: `list.map((params) => scheduler.cancel(params))`.

## 0.9.0

### Minor Changes

- 90eea5a: New prebuilt `buffer` Policy: `buffer(schema, { minimum, appliesTo })` refuses a Booking closer than `minimum` minutes to a blocking Booking on the same Resource, on either side. The Booking being moved never counts against itself, and `findSlots` hides the slots that break it.
- 7da62f6: New `findFirstSlot` Action: `scheduler.findFirstSlot({ resourceIds, from, to, duration, interval, timezone })` returns the earliest free Slot across the listed Resources, or `null` when none has one. A tie goes to the Resource listed first. Each Resource is judged as `findSlots` judges it, and the 10,000 Grid-time budget is summed across Resources.
  
  `findFirstSlot` is now a reserved scheduler key: a Plugin named `findFirstSlot` is refused by `defineSchema`.

## 0.8.3

### Patch Changes

- c39b305: The package ships what its docs and source maps point to: the glossary, the decision records, the changelog, the roadmap, the `examples/basic` app, and the TypeScript source (without tests). Links in the README and guides no longer dead-end when read from `node_modules`, and go-to-definition and stack traces land in the `.ts` source.

## 0.8.2

### Patch Changes

- afa2d7c: The package ships a `fasti` skill for coding agents, at `skills/fasti/SKILL.md`. `npx skills experimental_sync` links it into a project, so it updates with the installed version. It sends the agent to the guides and lists the mistakes agents make most often: `Date` instead of `Temporal`, booking a slot's `ZonedDateTime`, writes outside `tx` in `also`, and emails inside the transaction.

## 0.8.1

### Patch Changes

- 465cfea: In the Effect form, interrupting `findSlots` now rejects the reads a Policy's `load` is waiting for or makes afterwards, so `load` stops there, as a Plugin's already did. Before, it ran on.
- dfb0881: The README is now a short introduction, and its reference sections are guides under `docs/guides`, shipped in the package. They add examples, and say what the README didn't: `definePlugin` needs `actions` (which can be empty), and `drizzle/sqlite` has no `backstopSql`.

## 0.8.0

### Minor Changes

- 7cf1eed: Temporal polyfills are no longer supported: fasti needs a runtime with native `Temporal` (Node.js 26+, Bun 1.4+). Nothing stops a polyfill from working, but none was ever tested.
- 7e2f689: The Drizzle and Prisma tables now declare an index on the Resource id, `start` and `end` (the Resource id alone on untimed Plugin tables), so booking and searching no longer scan the whole table. Generate a migration after upgrading; on a large live Postgres table, create the indexes concurrently. fasti works without them, only slower.

### Patch Changes

- 4c0810c: `findFreeSlots` and `findSlots` compare Bookings and availability windows as numbers, check valid Bookings without allocating, and zone a Slot's `end` only when the Slot is returned. Same Slots and issues, in less time. Untyped callers who pass a string as a blocking Booking's `start` or `end` to `findFreeSlots`, which the types never allowed, now get a `TypeError`.
- e455323: `findSlots` makes its reads at once instead of one after another, so a search waits for one round trip. A search can use one pool connection per read; give your Adapter a pool rather than a single client. Policies' `load`s still run in order, but now start before the stored Bookings have been checked.
- 6109d68: `findFreeSlots` and `findSlots` compute Grid times as numbers and zone a Slot's `start` only when the Slot is returned. Same Slots and issues, in less time.
- 9d22a1c: Availability windows are computed as numbers, in one place: `findFreeSlots`, `findSlots`, `expandRules`, `isSlotValid` and the `availability` Policy all use it. Same Slots, windows, issues and Policy answers, in less time.
- 8dc3307: A rule's dates are worked out as numbers, and a search or Policy call prepares each rule once, so both take less time. Rule dates in a calendar other than ISO are now read by the date they name: such an exception was ignored or such an `effectiveFrom` could throw. `expandRules` windows are always in `from`'s calendar.

## 0.7.3

### Patch Changes

- 8ff2059: In the plain form, `also: undefined` is now the same as leaving `also` out. Before, it rolled the write back and rejected with "also is not a function".
- 160b51c: On a spring-forward day, an availability rule's window with an edge in the missing hour is now clipped to the times that exist, and one wholly inside it opens nothing. Before, the edge moved forward, so people could be booked outside the rule's hours, and `expandRules` could return a window ending before it starts.
- 353392d: A search's 10,000-Grid-time limit now counts Grid times by the day: the span in days times the Grid times in a day, rounded up, because the Grid restarts at each midnight. An `interval` that divides a day is counted as before; one that doesn't reaches the limit slightly sooner.
- 74ff6b9: After-commit Hooks now run when the caller is interrupted, in the Effect form. The unit of work already finished and committed, but its Hooks were lost. The caller still returns at once: the unit and its Hooks finish in the background.
- 6d8cf4f: The Drizzle and Prisma Postgres Adapters now run every unit of work at `READ COMMITTED`, whatever the database's default isolation level. On a database or role defaulting to `REPEATABLE READ`, concurrent writes could double-book a Resource. If you default to `SERIALIZABLE`, units of work now run at `READ COMMITTED`, your `also` writes and in-transaction Hooks included.
- b3e9814: `defineSchema` now throws on a Booking Developer Field named after a Booking column (`id`, `resourceId`, `start`, `end`, `status`), which was only a type error: plain JavaScript could declare one, and its `fields` patch could then move a Booking past the Resource Lock and the overlap check. A Plugin write Action with an `also` param is now a type error, since fasti takes `also` for itself. A Status named after an inherited property (`toString`, `constructor`) is now refused as unknown instead of reading as not blocking.
- af2d71d: On Postgres, a `uuid` Resource id passed in another spelling (`A0EE…` for a stored `a0ee…`) no longer makes `book`, `blocks.create` and `findSlots` return `AdapterError` once the Resource has a Booking in the range.

## 0.7.2

### Patch Changes

- fc1cfe2: A very long slot no longer expands availability rules over its whole span. `isSlotValid` and the availability Policy on `book` and `reschedule` now refuse a slot longer than any window could hold before expanding anything, and `expandRules` walks only each rule's effective dates, with a constant-time exception lookup.
- 1f73c6e: `cancel`, `transition`, `reschedule` and `blocks.update` no longer retry forever when an outside writer keeps moving or changing the row between reads: after 3 attempts they fail with `AdapterError`, as an exhausted transient retry does.
- 3b067ad: Searches, rule checks and `expandRules` now have fixed limits, and every date must fall in the years 0001–9999 (ADR 019). Going over is `InvalidParams`, never a truncated list or a thrown `RangeError`. A search (`findSlots`, `findFreeSlots`) covers at most 10,000 Grid times, with a `duration` of at most 31 days. A direct `expandRules` call spans at most 366 days. A call takes at most 100 rules (so does `availability.set`), with at most 1,000 exceptions each. The limits are exported from `@fastijs/scheduler/core` as `MAX_GRID_TIMES`, `MAX_DURATION_MINUTES`, `MAX_EXPAND_DAYS`, `MAX_RULES` and `MAX_EXCEPTIONS`.
- 4e12046: On a uuid Resource id, the Postgres Adapters now take the Resource Lock on Postgres's own spelling of the id, so `A0EE…`, `a0ee…` and `{a0ee…}` share one lock. Plugin and Action names can no longer contain a dot, which let two Actions share one Hook target (`a` + `b.c` and `a.b` + `c`).
- 606e0d3: A Plugin's busy range whose id equals the Booking being moved no longer vanishes from `reschedule` and `findSlots({ excludeBookingId })`: only the stored Booking is left out. A Conflict now keeps its own `kind` when a busy range shares its id with a Booking.
- 8e64b0c: `findFreeSlots` and `findSlots` no longer rescan every Booking and every availability window at each Grid time. They sweep both once, in start order, alongside the Grid. A one-year search on a 15-minute Grid with 3,000 Bookings drops from about 27 s to 130 ms, with the same slots.

## 0.7.1

### Patch Changes

- 54b6a9e: Promise-style Plugin Actions with no failure path of their own now have `AdapterError` as their error type, not `unknown`. This covers a write whose `lock` work never returns `Failed`, and a read that only resolves `ok`, in both the plain and Effect forms. `lock` no longer needs explicit type arguments to get there. The new `RanContext` type is exported so that declarations naming an expanded `Ran` still emit.

## 0.7.0

### Minor Changes

- d686a2d: **Plugins.** Extend fasti without forking it: install Plugins in `defineSchema({ plugins })`. A Plugin can bring tables (stored by every Adapter through one generic `records` verb group), Actions on `scheduler.<plugin>` in both forms, Policies, busy time that no Booking may overlap, and Hooks. Write one with plain async functions (`definePlugin`, `ok`, `fail` from the root) or natively in Effect (`definePlugin` from `@fastijs/scheduler/effect`). New column kinds for Plugin tables: `column.date()`, `column.time()`, `column.json<T>()` and `column.dates()`. See the README's Plugins section and ADR 018.
  
  Availability and Blocks are now first-party Plugins, `availability()` and `blocks({ fields })`. Their tables don't change, so there is **no database migration**. Breaking changes, each with its one-line migration:
  
  - **Availability is off unless installed.** Add `plugins: [availability()]` to keep `scheduler.availability`, the `availability` Policy and `relax: ["availability"]`.
  - **`defineSchema({ block: { fields } })` is gone.** Use `plugins: [blocks({ fields })]`.
  - **Drizzle:** use `recordTables(schema)` (one table per Plugin table, by logical name) in place of `blockTable(schema)` and `availabilityRuleTable(schema)`. The old names stay in `0.7` as **deprecated aliases** and go in a later minor.
  - **Custom Adapters:** replace `getRules`, `replaceRules` and the Block verbs with the `records` group (`getRecord`, `listRecords`, `insertRecord`, `updateRecord`, `deleteRecord`, `replaceRecords`), and `Adapter<Tx, "blocks">` with `Adapter<Tx, "records">`. Removed types: `BlockReads`, `BlockWrites`, `ListBlocksQuery`, `UpdateBlockResult`, `DeleteBlockResult`, `ReplaceRulesParams`, `BlockRecord`, `BlockChanges`, `BlockFieldsOf`, `BlockColumn`, `AvailabilityRuleColumn`, `HasBlocks`.
  - **Policies:** `load`'s `reads` no longer has `getRules` or `listBlocks`.
  - **Policy names** are unique across your Policies and every installed Plugin's; `definePolicy` no longer reserves `availability`.
  - **`SlotConflict`'s `kind`** is `"booking"` plus every installed Plugin's busy `kind` (`"block"` with `blocks()`).
  - **Conformance Suite:** rule cases now run only when your test schema installs `availability()`. Install `conformancePlugin` (from `@fastijs/scheduler/testing`) to run the new `records` cases.

## 0.6.0

### Minor Changes

- 3c5f318: The Conformance Suite now proves Hooks are atomic with the write: a throwing in-transaction Hook leaves no Booking (and, with a `tx` probe, no probe row), and a transient retry stores the Booking once and runs after-commit Hooks once. `@fastijs/scheduler/testing` exports `RetryProbe`, `"retry"` is a case tag, and `CaseContext` gains `unbound` and `retry`.
  
  **Custom Adapter authors:** `testAdapter`'s `groups` now requires `retry`. Pass `{ transient: () => <a value your Adapter retries> }` (the Postgres Adapters use `{ code: "40001" }`), or `retry: null` if your Adapter never retries.
- 616dbb3: Hooks in the Effect form: pass `hooks` to `Scheduler.layer`. An in-transaction throw fails the Action with a defect carrying the thrown value, and an after-commit failure is logged at error level to your own `Logger`, annotated with `action`. `defineHook` now types a Hook by its `when` (`Hook<S, Tx, A, W>`), so an after-commit Hook fits a scheduler over any Adapter, while an in-transaction one still needs that Adapter's `tx`.
- 2a8b88c: Export the target-name types Hooks will use: `BookingActionName` (`book`, `reschedule`, `cancel`: what a Policy can name), `WriteActionName<S>` (every write Action, with `blocks.*` only when the schema has `block`) and `HookTarget<S>`. `ActionTarget` is now a deprecated alias of `BookingActionName`.
- 4932e69: Hooks now fire on every write Action: `reschedule`, `cancel`, `transition`, `availability.set` and `blocks.create`/`update`/`delete`, as well as `book`. `appliesTo` takes write Action names, Transition edges (`{ to }`, `{ from, to }`) or `"*"`, and `defineHook` throws on an empty `appliesTo`, an unknown name, `blocks.*` on a schema without `block`, an undeclared edge, or an edge into `cancelled`. No Hook runs on a Veto, a typed failure, a repeat `cancel` or a read.
  
  `availability.set`'s `also` context now carries `resourceId`. `SetAvailabilityAlso` takes the schema as its first type parameter: `SetAvailabilityAlso<S, Tx>`.
- bc952f0: **Hooks.** Register cross-cutting work once with `defineHook(schema, adapter, { when, appliesTo, run })` and pass it as `hooks` on `createScheduler` or `Scheduler.layer`. Hooks only observe: they can't change an Action's params, value or errors, or refuse one.
  
  - `when: "inTransaction"` runs on the Action's `tx`, after `also`; a throw rolls the whole write back and the Action rejects with it.
  - `when: "afterCommit"` runs once, after the final commit, and is awaited before the Action returns; a failure is logged and never changes the result. It isn't retried, and is lost if the process dies after the commit: write an outbox row from an in-transaction Hook for work that must never be lost.
  
  See the README's Hooks section and ADR 017.
- 3ac0b93: `policies` is now optional on `createScheduler` and `Scheduler.layer`: `createScheduler({ schema, adapter })` behaves exactly like `policies: []`, and the Effect form's Policies type parameter defaults to `readonly []`. The Invariants and the built-in `availability` still apply, and past starts stay bookable unless you register `notice`.

## 0.5.0

### Minor Changes

- d6ed13d: Two new first-party Adapters, each passing the full Conformance Suite.
  
  **`@fastijs/scheduler/drizzle/sqlite`**: the Drizzle SQLite Adapter, for a libsql file database, with the same names and shapes as `drizzle/pg`. `bookingTable`, `blockTable` and `availabilityRuleTable` build your tables for drizzle-kit: Instants are integer `timestamp_ms`, recurrence and exceptions JSON text, Status `text` with a `CHECK` over its stored values, and `references` adds a foreign key with `ON DELETE RESTRICT`. `drizzleAdapter(db)` runs units on one database object one after another, each inside `BEGIN IMMEDIATE`. SQLite has no backstop, so `insertBooking` never returns `conflict`. Only async drivers type-check; a sync driver (better-sqlite3, `node:sqlite`, `bun:sqlite`) is a type error. Use a file database (`:memory:` and embedded replicas have one connection) and leave libsql's `timeout` unset, as it blocks the event loop. Write to the file from one process only; another process writing to it makes units fail with `SQLITE_BUSY`.
  
  **`@fastijs/scheduler/prisma`** (experimental): the Adapter for Prisma 8 on Postgres. Spread `prismaModels(schema, helpers)` into your `defineContract` models and pass `prismaAdapter(db)` to `createScheduler`; `tx` is Prisma's own transaction. Pass `{ references: { model: staff, field: "id" } }` for a foreign key with `ON DELETE RESTRICT` to your Resource model. It takes the same advisory lock as the Drizzle Postgres Adapter, so units through either Adapter on one Resource exclude each other. Apply `backstopSql(schema)` through `prisma migration new`'s raw SQL, and an overlapping Booking write becomes a `conflict` (inside a savepoint, so the unit keeps going). A unit that fails with `40001` or `40P01` reruns whole, `also` included, up to 3 attempts. `@prisma/orm-postgres` (`>=8.0.0-rc.24 <9`) is an optional peer dependency.

## 0.4.0

### Minor Changes

- 45193bd: `findSlots` honours Policies, and agrees with the writes by construction: it runs the same Policy pass on each Grid slot. A slot that breaks an unrelaxed Policy is hidden. With `relax`, a slot that breaks only relaxed Policies is listed, with those Violations in `waived` (`Slot<S, W>`); `relax: ["availability"]` lists Grid slots outside the rules. Each Policy's `load` runs once per search, over `[from, to + duration)`. Without `excludeBookingId` the `book` Policies run on a `book` candidate. With it, the `reschedule` Policies run, with `previous` set to that Booking, and `relax` narrows to their names. An unknown `relax` name is `InvalidParams` at `["relax", i]`, before any Adapter call.
  
  Breaking: `FindSlotsError` adds `BookingNotFound` (an `excludeBookingId` that names no Booking). `Slot` takes a second type parameter `W` (default `never`).
- 59e3c8f: Add the prebuilt `notice` Policy, written with `definePolicy`: `notice(schema, { minimum, appliesTo, name? })` breaks when the start is before `now + minimum` (whole minutes, at least 0; `name` defaults to `"notice"`). On `book` and `reschedule` it compares the candidate's start, on `cancel` and Transition edges the stored Booking's, and reports `detail: { earliest }`. `minimum: 0` refuses past starts; a negative, fractional or non-finite `minimum` throws. Rename it to register more than one, e.g. `bookingNotice` and `cancelNotice`, each relaxed on its own.
- 66035f5: Policies on Transition edges. `appliesTo` takes edges: `{ to }` is every declared edge into `to`, `{ from, to }` one edge; edges into `cancelled` belong to `cancel`. `definePolicy` throws on an undeclared edge, or on `{ to }` with no declared edge into it (both are type errors too). `transition` runs the Policies on its edge after `StatusMismatch` and the overlap check, with candidate `{ action: "transition", booking, from, to, now }`; `load` gets the stored Booking's range. `relax` and `waived` work as on `book`, typed per edge.
- dcb55b4: Run Policies on `reschedule` and `cancel`. A Policy with `"reschedule"` in `appliesTo` gets `{ action: "reschedule", resourceId, start, end, previous, now }`, where `resourceId` is the destination and `previous` the stored Booking; `availability` runs there too. A Policy with `"cancel"` gets `{ action: "cancel", booking, now }`, and its `load` gets the stored Booking's range. The Invariants come first (`StatusMismatch`, `SlotConflict`, `TransitionNotDeclared`). Both take `relax` and report `waived` as `book` does; on `cancel`, `waived` is on the `alreadyCancelled: false` branch only. A repeat `cancel` runs no Policy and no `also`. `RescheduleCandidate` and `CancelCandidate` are exported.
  
  Breaking: `RescheduleError` drops `PolicyViolation` (the scheduler types it from its Policies), and `CancelError` adds `InvalidParams` (an unknown `relax` name).
- a9ad04f: Add Policies: define one with `definePolicy(schema, { name, appliesTo: ["book"], load?, check })` and register it through `createScheduler({ schema, adapter, policies })`. `book` runs every applicable Policy under the Resource Lock, after the Invariants, with the built-in `availability` first, and reports every broken one in a single `PolicyViolation<V>` whose `detail` is typed per Policy. `load` gets `{ resourceId, from, to, now, reads }` and runs once per call; `also` sees the same `now`.
  
  Breaking: `policies` is now required (pass `policies: []` for none), the plain `Scheduler` type and `SchedulerService` take the Policies tuple as a third type parameter, and the Effect-form `Scheduler<Self, S, Tx, P>` takes it as a required fourth. `BookError` no longer lists `PolicyViolation`; the scheduler types it from its Policies.
- 301aef3: Add `relax` to `book`: `book({ ..., relax: ["name"] })` skips the named Policies, `availability` included. Every applicable Policy still runs; the unrelaxed broken ones make up `PolicyViolation`, and the relaxed broken ones come back as `waived` on the Booking. `waived` is present exactly when `relax` was passed (`[]` when nothing relaxed broke). An unknown name is `InvalidParams` at `["relax", i]`, before any Adapter call. The types narrow `relax` to the names that apply, and drop `PolicyViolation` from the error when every applicable Policy is relaxed.
  
  Breaking: a Booking Developer Field can't be named `waived` (a type error and a `defineSchema` throw).

## 0.3.0

### Minor Changes

- 3dd36e5: `also` on every existing write Action (ADR 015): `book`, `cancel`, `availability.set` and `blocks.create / update / delete` take an optional `also({ tx, now, ... })` that runs after fasti's write, on the same unit of work. It may be sync or async and returns a `Result`: its value comes back as `also` on the Action's value, and a failure rolls everything back and fails the Action with `Vetoed { reason }` (only in the error union when `also` is passed). A throw rolls back and rejects. `also` doesn't run when nothing changed (a repeat `cancel`); a no-op `blocks.update` still runs it, with `block === previous`. **Breaking (types only):** `CancelValue` is now a union on `alreadyCancelled: true | false`. When a unit fails, the Adapter's `withResourceLock` now rejects with the original error behind an `AdapterError`, or with what `also` threw, so an Adapter can classify it. New exports: `Vetoed`, `BookAlso`, `ChangeAlso`, `SetAvailabilityAlso`, `CreateBlockAlso`, `UpdateBlockAlso`, `DeleteBlockAlso`. In the Effect form, `also` returns an Effect; its services and a typed `tx` come later.
- a9eee49: Conformance Suite `tx` group: prove that writes through `locked.tx` share fasti's unit of work, which `also` relies on. `testAdapter` now takes `groups.tx`: a `TxProbe<Tx>` (`write(tx)` inserts a row in a table of your own through `tx`, `count()` counts those rows outside any transaction), or `null` to register the `tx` cases as skipped, as for an Adapter whose `tx` is no transaction. **Breaking for Adapter authors:** `groups.tx` is required; pass `null` to keep today's behavior. New exports from `/testing`: the `TxProbe` type and the `"tx"` case tag.
- c207bea: Developer Statuses and Transitions (ADR 009): `defineSchema({ booking: { statuses, transitions, initial } })` declares Statuses beyond `booked` and `cancelled`, each with `blocking`, the Transitions between them (`booked → cancelled` is always present), and the Statuses `book` may create a Booking in (default `["booked"]`). With more than one initial Status, `book` takes a required `status`; a non-blocking one skips the overlap check but not availability. Declared Statuses are stored, blocked on and backstopped like the base ones: the Drizzle `CHECK` constraint and `backstopSql` list them, so add a migration and re-run `backstopSql` when blocking Statuses change. Redeclaring a base Status, naming an unknown Status in `transitions` or `initial`, two Statuses sharing a stored value, and a Booking or Block Developer Field named `also` (now reserved) throw at definition time and are type errors. `Schema` gains two type parameters, `transitions` and `initial`; the Status codec gains `canMove(from, to)`.
- 0830c98: The Drizzle Adapter retries transient errors (ADR 008): a unit of work that fails with `40001` (serialization failure) or `40P01` (deadlock), found anywhere on the error's `cause` chain, reruns whole, `also` included, up to 3 attempts. Other errors aren't retried. When attempts run out, the error surfaces as before: an `AdapterError` when it came from fasti's own write, a rejection with what was thrown when it came from `also`.
- 5629a17: In the Effect form, `also` can require your own services (they join the Action's requirements, `Effect<V, E, R>`), its `now` comes from Effect's `Clock` (so `TestClock` controls it), and its `tx` has the Adapter's type (ADR 010, amended). New export from `@fastijs/scheduler/effect`: `TxOf<A>`, an Adapter's transaction type.
  
  **Breaking (types only):** `Scheduler` from `@fastijs/scheduler/effect` takes the Adapter's transaction type as a required third parameter, and `SchedulerService<S>` becomes `SchedulerService<S, Tx>`.
  
  Before:
  
  ```ts
  class AppScheduler extends Scheduler<AppScheduler, typeof schema>()("app/Scheduler") {}
  const live = AppScheduler.layer({ schema, adapter: drizzleAdapter(db) });
  ```
  
  After:
  
  ```ts
  const adapter = drizzleAdapter(db);
  class AppScheduler extends Scheduler<AppScheduler, typeof schema, TxOf<typeof adapter>>()("app/Scheduler") {}
  const live = AppScheduler.layer({ schema, adapter });
  ```
- 9730edf: `reschedule({ id, start, end, resourceId?, fields?, also? })` moves a blocking Booking in time or to another Resource, keeping its id and Status. It takes one Resource Lock, on the destination, checks overlap ignoring the Booking itself and then availability, and carries `also` with `{ tx, booking, previous, now }`. A Booking in a non-blocking Status gives the new `StatusMismatch { id, status }`. `findSlots` takes `excludeBookingId`, so it returns exactly the slots a reschedule of that Booking accepts. New exports: `RescheduleParams`, `RescheduleError`, `StatusMismatch`.
- 9a7ae90: **Breaking (types only):** `Scheduler` now takes the Adapter's transaction type, so `Scheduler<typeof schema>` becomes `Scheduler<typeof schema, Tx>`; `createScheduler` infers `Tx` from the Adapter. `BlockActions` takes `Tx` and the form as well: `BlockActions<S, Tx, "effect" | "plain">`. Calling the Actions is unchanged in both forms.
- d288d18: `transition({ id, from, to, fields, also })` moves a Booking along a declared Transition (ADR 009), compare-and-set on `from`: a stale `from` gives `StatusMismatch { id, status }` with the stored Status. `to` is narrowed by `from` and never `cancelled` (use `cancel`); an undeclared pair gives `InvalidParams` at `["to"]` before any Adapter call. `transition` exists on the Scheduler exactly when some declared Transition doesn't end in `cancelled` (`TransitionEdge<S>`). Moving into a blocking Status from a non-blocking one re-checks overlap; availability isn't checked. `cancel` now follows the declared Transitions: from a Status with no edge to `cancelled` it gives `TransitionNotDeclared { id, from, to }`, and it takes a partial `fields` patch. **Breaking (types only):** `CancelParams` and `CancelError` now take the schema as a type parameter. New exports: `TransitionParams`, `TransitionError`, `TransitionEdge`, `StatusMismatch`, `TransitionNotDeclared`, `FieldsPatch`.

## 0.2.0

### Minor Changes

- 1d4c000: Blocks now occupy time. `book` over a Block is refused with `SlotConflict`, whose items can now be `ConflictingBlock` (`kind: "block"`, `id: BlockId`), sorted with any Bookings by start, then id; the overlap is still reported ahead of a `PolicyViolation`. `findSlots` no longer offers slots that overlap a Block. A schema without `block` makes no Block read. The Conformance Suite gains a concurrency case racing a Block write against bookings of one slot.
- 66100b0: Blocks, part one: declare `block: { fields }` in `defineSchema` (renamable via `names.tables.block` and `names.columns.block`) and the scheduler gains `blocks.create` and `blocks.list`. `create` refuses an overlap with a blocking Booking as `SlotConflict`; Blocks may overlap each other. Without `block`, `schema.block` is `null` and there is no `scheduler.blocks`.
  
  Adapters now declare the optional verb groups they implement: `Adapter<Tx, G>`, with `"blocks"` adding `getBlock`, `listBlocks` and `insertBlock`. `memoryAdapter()` implements it. A schema with `block` needs such an Adapter at `createScheduler`; every existing `Adapter<Tx>` still compiles for schemas without `block`. `LockedAdapter` and `SchemaAdapter` are now type aliases rather than interfaces, so code that extends them with `interface … extends` must use an intersection instead. The Conformance Suite runs its new `blocks` cases when the schema declares `block`.
- aa752ff: Blocks, part two: `blocks.update({ id, start, end, fields })` moves, resizes or re-annotates a Block, and `blocks.delete({ id })` removes it, freeing its time. `start` and `end` come together or not at all; `fields` are merged; the Resource never changes. A new range is checked against blocking Bookings (`SlotConflict`), a fields-only update isn't, and an update that changes nothing writes nothing. Both refuse an unknown id with the new `BlockNotFound`.
  
  The `"blocks"` verb group gains `updateBlock` (compare-and-set, `ok | changed`) and `deleteBlock` (`ok | missing`), with `BlockChanges`, `UpdateBlockResult` and `DeleteBlockResult` on `/adapter`. Custom Adapters that declare `"blocks"` must implement both. The Conformance Suite covers them, including rollback.
- 8fd715d: Blocks on Postgres: `drizzleAdapter(db)` now implements the `"blocks"` verb group, so a schema with `block` works with it. Make the table with the new `blockTable(schema, { references })` from `/drizzle/pg`: a uuid primary key, the Resource id column (with an optional `ON DELETE RESTRICT` foreign key), `start`/`end` as `timestamptz`, and your Developer Fields, all under your physical names. Block writes run under the same Resource Lock as Bookings. A schema without `block` needs no Block table.
- a51d499: **Breaking:** each `SlotConflict.conflicts` item now has a `kind` (`"booking"` for now; Blocks add `"block"`), and the list is typed as the new exported `Conflict` union, sorted by start, then id. Code reading `id`, `start` and `end` keeps working; code that builds `ConflictingBooking` literals or matches their exact shape must add `kind: "booking"`.

## 0.1.0

### Minor Changes

- 14f5e58: First stable release: the thin framework. `createScheduler` with `book`, `cancel`, `findSlots` and `availability.set`, the Effect form at `@fastijs/scheduler/effect`, and typed errors exported from the root.
