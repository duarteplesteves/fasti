# Actions

An Action is a method on the scheduler. Every one returns a `Result`: `{ ok: true, value }` or `{ ok: false, error }`, where `error._tag` says what failed. Only bugs reject the promise.

| Action                               | Value                                   | Errors (`_tag`), besides `AdapterError`                                                 |
| ------------------------------------ | --------------------------------------- | --------------------------------------------------------------------------------------- |
| [`findSlots`](#findslots)            | `Slot[]`, zoned in `timezone`           | `InvalidParams`, `BookingNotFound`                                                      |
| [`book`](#book)                      | the `Booking`                           | `InvalidParams`, `SlotConflict`, `PolicyViolation`                                      |
| [`reschedule`](#reschedule)          | the moved `Booking`, same id and Status | `InvalidParams`, `BookingNotFound`, `StatusMismatch`, `SlotConflict`, `PolicyViolation` |
| [`cancel`](#cancel)                  | `{ booking, alreadyCancelled }`         | `InvalidParams`, `BookingNotFound`, `TransitionNotDeclared`, `PolicyViolation`          |
| [`transition`](#transition)          | the `Booking`, in its new Status        | `InvalidParams`, `BookingNotFound`, `StatusMismatch`, `SlotConflict`, `PolicyViolation` |
| [`getBooking`](#getbooking)          | the `Booking`, in any Status            | `BookingNotFound`                                                                       |
| [`listBookings`](#listbookings)      | `Booking[]`, by start, then id          | `InvalidParams`                                                                         |
| [`availability.set`](#opening-hours) | `{ rules }`                             | `InvalidParams`                                                                         |
| [`availability.get`](#opening-hours) | the stored rules                        |                                                                                         |

- Every write Action can also fail with `Vetoed`, when you pass it an [`also`](./also.md).
- `PolicyViolation` is in an Action's error type only when some [Policy](./policies.md) applies to it and isn't relaxed.
- `availability.*` exists because the schema installs `availability()`. Every other Plugin adds its Actions under its own name the same way: see [`blocks.*`](./blocks.md).

The examples assume `at("09:00")` is an Instant on Monday 3 June 2030, and a schema with one Developer Field, `customerName`.

## Errors

Switch on `_tag`, and TypeScript narrows the rest. For example, over HTTP:

```typescript
const result = await scheduler.book(params);

if (result.ok) {
  return Response.json(result.value, { status: 201 });
}

switch (result.error._tag) {
  case "InvalidParams": // { issues: [{ path, message }] }
    return Response.json(result.error, { status: 400 });
  case "SlotConflict": // { conflicts: [{ kind, id, start, end }] }
  case "PolicyViolation": // { violations: [{ policy, detail }] }
    return Response.json(result.error, { status: 409 });
  case "AdapterError": // an Error, with your driver's error as `cause`
    if (result.error.reason === "ResourceLockTimeout") {
      return new Response(null, { status: 503 }); // not a conflict
    }
    console.error(result.error);
    return new Response(null, { status: 500 });
}
```

| Error                   | Means                                                     | Carries                                          |
| ----------------------- | --------------------------------------------------------- | ------------------------------------------------ |
| `InvalidParams`         | The call itself is wrong, such as an end before its start | `issues`: each a `path` and a `message`          |
| `SlotConflict`          | The time is taken                                         | `conflicts`: each a `kind`, `id`, `start`, `end` |
| `PolicyViolation`       | One or more Policies refused                              | `violations`: each a `policy` and `detail`       |
| `BookingNotFound`       | No Booking has this id                                    | `id`                                             |
| `StatusMismatch`        | The Booking isn't in the Status the call needs            | `id`, and the stored `status`                    |
| `TransitionNotDeclared` | `cancel` from a Status that can't be cancelled            | `id`, `from`, `to`                               |
| `Vetoed`                | Your `also` refused                                       | `reason`: what it returned                       |
| `AdapterError`          | The database failed                                       | `cause`: your driver's error, and a `reason`     |

All but `AdapterError` are plain objects with no `message`, safe to send to a client as JSON: a `SlotConflict` carries ids and times, never Developer Fields ([ADR 010](../adr/010-action-results-and-two-forms.md)).

**Overlap comes first.** Invariants are checked before any Policy, so an overlapping Booking outside hours is a `SlotConflict` alone ([ADR 014](../adr/014-invariants-and-relaxable-policies.md)).

**Ids.** A Booking's `id` is a branded string. When it comes from outside, such as a URL, brand it yourself; an unknown one is `BookingNotFound`:

```typescript
import type { BookingId } from "@fastijs/scheduler/core";

await scheduler.cancel({ id: request.params.id as BookingId });
```

### When the Resource Lock times out

An `AdapterError`'s `reason` is `"ResourceLockTimeout"` when a write gave up waiting for other writes on the same Resource, and `"Unknown"` for everything else. It happens only on Postgres, when you set [`resourceLockTimeoutMs`](./databases.md#waiting-for-the-lock) or your database has a `lock_timeout`.

- **It isn't a conflict.** The time may well be free: fasti never got to look. Don't show it as taken.
- **Nothing ran and nothing was saved** by that attempt: no Policy, `also` or Hook. The exception is your own: an Effect-native Policy whose `load` fails with an `AdapterError` from another call passes it on as it is.
- **fasti doesn't retry it.** Whether to is up to you. `book` isn't idempotent: if you retry after other failures too, such as a lost connection, the first call may have been saved, so make sure a repeat can't book twice.
- **`"Unknown"` can still be a wait for the lock.** When another deadline ends the wait first, such as Prisma's transaction timeout, fasti can't tell why, and neither can you from the elapsed time, a low `callbackCount` or a missing `transactionEntry` [event](#diagnostics).
- **Don't send the error to a client.** Its `cause` can hold SQL and ids. Send your own message.

## `findSlots`

Lists the free slots that start in `[from, to)`, on one Resource or [on several](#on-several-resources).

```typescript
const slots = await scheduler.findSlots({
  resourceId: "room-1",
  from: at("00:00"),
  to: at("23:59"),
  duration: 45, // minutes each slot lasts
  interval: 15, // minutes between possible starts
  timezone: "Europe/Lisbon",
});
// 09:00–09:45, 09:15–10:00, 09:30–10:15, …

if (slots.ok) {
  for (const { start, end } of slots.value) {
    console.log(`${start.toPlainTime()}–${end.toPlainTime()}`);
  }
}
```

- **The Grid.** Slots start at local midnight in `timezone` plus whole `interval`s, whatever the opening hours. Opening at 09:10 on a 15-minute Grid gives a first slot at 09:15.
- **A duration per start.** `duration` also takes a function from each start on the Grid, as a `Temporal.ZonedDateTime` in `timezone`, to its minutes. For a long first visit and shorter follow-ups:

  ```typescript
  await scheduler.findSlots({
    ...search,
    duration: (start) => (start.toPlainDate().equals(firstVisit) ? 60 : 30),
  });
  ```

  - It must be pure and synchronous: every duration is chosen before anything is read. Fetch what it needs before the call.
  - When the chosen length doesn't fit, that start has no slot. No shorter one is tried.
  - A bad value, such as `0` or `1.5`, is `InvalidParams` naming the first start it was returned for. A throw is a bug in your function, and rejects.
- **Booking a slot.** A slot's `start` and `end` are `Temporal.ZonedDateTime`, for display. `book` takes Instants: `slot.start.toInstant()`. A slot's end may pass `to`.
- **Policies.** It runs `book`'s Policies on every slot and hides those that break one. With `relax`, it lists them too, each with what it broke in `waived`:

  ```typescript
  await scheduler.findSlots({ ...search, relax: ["availability"] });
  // 08:30 has waived: [{ policy: "availability", detail: {} }], 09:00 has waived: []
  ```

- **`fields`.** When a Policy on `book` [requires Developer Fields](./policies.md#using-the-bookings-own-fields), the search takes their values, and TypeScript asks for them. Otherwise there is no `fields`:

  ```typescript
  await scheduler.findSlots({ ...search, fields: { customerId } });
  ```

- **For moving a Booking.** Pass `excludeBookingId` to list the times `reschedule` would accept. That Booking leaves the overlap check, and each slot is judged by `reschedule`'s Policies instead of `book`'s, on the Booking's own Developer Fields. To try other values, pass them in `fields`: they aren't stored. An unknown id is `BookingNotFound`.

### On several Resources

For an "any available" calendar, pass `resourceIds` instead of `resourceId`: exactly one of the two. Everything else is the same.

```typescript
const slots = await scheduler.findSlots({
  ...search, // as above, without resourceId
  resourceIds: ["room-1", "room-2"],
});
// 09:00 room-1, 09:00 room-2, 09:15 room-1, …
```

- **One flat list.** Each Slot has its `resourceId`. They are in start order, and a tie goes to the Resource listed first. Two Resources free at 09:00 are two Slots. To show each time once, group them yourself, for example by `slot.start.epochMilliseconds`.
- **All or nothing.** When one Resource fails, such as with an `AdapterError`, the whole search does: a Resource is never left out silently.
- **Repeated and no ids.** A Resource listed twice is searched, counted and listed twice. An empty list gives `[]`, as long as the search is valid for one Resource.
- **The limit is shared.** `resourceIds.length` × Grid times must stay within 10,000, or it's `InvalidParams` at `resourceIds` before anything is read. A month at 15 minutes is 2,880 Grid times, so three Resources fit and four don't: split the range or the Resources.
- **Reads grow with the Resources.** Each one makes its own reads and Policy `load`s, for at most eight Resources at a time. It's one call, not one query. The Drizzle Postgres Adapter puts the same list for four Resources in one query when they are asked for together.

## `findFirstSlot`

The earliest free slot across several Resources, or `null` when none has one. It takes `findSlots`' params, with `resourceIds` (never `resourceId`), and judges each Resource exactly as `findSlots` does (Policies, `relax`, `fields`, `excludeBookingId`).

```typescript
const first = await scheduler.findFirstSlot({
  ...search, // as findSlots', without resourceId
  resourceIds: ["room-1", "room-2"],
});
// first.value: the soonest Slot, with its resourceId; a tie goes to the Resource listed first
```

The search budget is shared: `resourceIds.length` × Grid times must stay within 10,000.

## `book`

```typescript
const result = await scheduler.book({
  resourceId: "room-1",
  start: at("09:00"),
  end: at("09:30"),
  fields: { customerName: "Ada" },
});
// { ok: true, value: { id, resourceId, start, end, status: "booked", customerName: "Ada" } }
```

- `status` picks the initial Status. It's required when the schema's [`initial`](./statuses.md) has more than one, and absent otherwise.
- `book` isn't idempotent: each call mints a new id, so dedupe retries in your backend.

## `reschedule`

```typescript
await scheduler.reschedule({ id, start: at("10:00"), end: at("10:30") });

// To another Resource, changing a field too:
await scheduler.reschedule({
  id,
  resourceId: "room-2",
  start: at("10:00"),
  end: at("10:30"),
  fields: { customerName: "Ada L." },
});
```

- The Booking doesn't conflict with itself, so it can move by 15 minutes.
- It takes the lock on the destination Resource only.
- A Booking in a non-blocking Status, such as `cancelled`, is a `StatusMismatch`.

## `cancel`

```typescript
await scheduler.cancel({ id }); // value: { booking, alreadyCancelled: false }
await scheduler.cancel({ id }); // value: { booking, alreadyCancelled: true }
```

- It's idempotent: a repeat writes nothing, and runs no Policy, `also` or Hook.
- From a Status with no Transition to `cancelled`, it's `TransitionNotDeclared`.
- It takes a partial `fields` patch.

## `transition`

```typescript
await scheduler.transition({ id, from: "booked", to: "noShow" });
// If the stored Status is something else: { _tag: "StatusMismatch", id, status: "cancelled" }
```

- Only [declared Transitions](./statuses.md) are allowed: `to` is narrowed by `from`. `cancelled` is never a `to`; use `cancel`.
- It is compare-and-set: it succeeds only if the stored Status is `from`.
- Moving from a non-blocking Status into a blocking one checks overlap again. Availability is never checked.
- It takes a partial `fields` patch.
- It exists when some declared Transition doesn't end in `cancelled`.

## `getBooking`

```typescript
const result = await scheduler.getBooking({ id });
// { ok: true, value: { id, resourceId, start, end, status: "cancelled", customerName: "Ada" } }
```

- It finds a Booking in any Status, `cancelled` too. An unknown id is `BookingNotFound`, never `null`.
- **It doesn't authorize access.** It returns the complete Booking, Developer Fields included, to whoever calls it. Check that the caller may see it before you send it on.
- On Postgres, an id that isn't a UUID is an `AdapterError`, not `BookingNotFound`. Validate an id from a URL first.

## `listBookings`

The Bookings of one Resource that overlap `[from, to)`, for a calendar:

```typescript
const day = await scheduler.listBookings({
  resourceId: "room-1",
  from: at("00:00"),
  to: at("00:00").add({ hours: 24 }), // exclusive: the next midnight
});

if (day.ok) {
  const active = day.value.filter((booking) => booking.status !== "cancelled");
}
```

- **Overlapping, not only inside.** A Booking that starts before `from` or ends after `to` is listed. One that ends exactly at `from`, or starts exactly at `to`, isn't.
- **Every Status is listed**, `cancelled` too. They are sorted by start, then id, and no match is `[]`.
- `to` must be after `from`, or it's `InvalidParams` before anything is read.
- **Use a calendar-sized range**: a day, a week or a month. There is no row limit, so a wide range returns everything in it. If your users choose the range, limit it yourself.
- **It doesn't authorize access.** It returns complete Bookings, Developer Fields included: check the caller first.
- **For your own joins and filters, write your own query**, on [the tables fasti built](./databases.md). Don't list the Bookings and then look up each one's details.

Both are plain reads: they take no Resource Lock, and run no Policy or Hook. For Blocks, see [`blocks.get` and `blocks.list`](./blocks.md#use).

## Opening hours

`availability()` adds `scheduler.availability` and the `availability` [Policy](./policies.md), which applies to `book` and `reschedule`. A Resource with no rules has no opening hours, so nothing on it is bookable unless the call relaxes `availability`.

```typescript
await scheduler.availability.set({
  resourceId: "room-1",
  rules: [
    {
      recurrence: {
        frequency: "weekly",
        interval: 1,
        daysOfWeek: [1, 2, 3, 4, 5],
      },
      timeWindow: {
        start: Temporal.PlainTime.from("09:00"),
        end: Temporal.PlainTime.from("13:00"),
      },
      timezone: "Europe/Lisbon",
      exceptions: [Temporal.PlainDate.from("2030-12-25")], // closed that day
    },
    {
      // Every other Saturday, summer only.
      recurrence: { frequency: "weekly", interval: 2, daysOfWeek: [6] },
      timeWindow: {
        start: Temporal.PlainTime.from("10:00"),
        end: Temporal.PlainTime.from("12:00"),
      },
      timezone: "Europe/Lisbon",
      effectiveFrom: Temporal.PlainDate.from("2030-06-01"),
      effectiveTo: Temporal.PlainDate.from("2030-08-31"),
    },
  ],
});

const rules = await scheduler.availability.get({ resourceId: "room-1" });
```

- `set` replaces the Resource's whole set of rules; `[]` clears it.
- Days are ISO: 1 is Monday, 7 is Sunday.
- A window can't cross midnight: use two rules.
- `timeWindow` edges go down to the microsecond. A finer one is `InvalidParams`, so end a day at `23:59:59.999999`, not `23:59:59.999999999`. Rules saved before this check may need [a repair](./databases.md#rules-finer-than-a-microsecond).
- A Booking must fit inside a single window: 12:00–14:00 doesn't fit 09:00–13:00 plus 13:00–17:00.

## Diagnostics

`onDiagnostic` tells you where a write spent its time, and whether it was saved when something after it failed. Set a default on the scheduler, or pass one as a write Action's second argument to use it for that call instead:

```typescript
const scheduler = createScheduler({ adapter, schema, onDiagnostic: (event) => appLog.debug(event) });

await scheduler.book(params); // the scheduler's
await scheduler.book(params, { onDiagnostic: (event) => requestLog.debug(event) }); // this one only
```

To add the timings to a request's one wide log event, capture its logger in the call:

```typescript
const log = useLogger(); // your request logger

await scheduler.book(params, {
  onDiagnostic(event) {
    if (event.phase === "transaction") log.set({ fastiTransaction: event });
    if (event.phase === "afterCommit") log.set({ fastiHookFailure: event });
  },
});
```

This keeps only the latest of each: collect them yourself if a request makes several writes.

Every event has the `action` (`"book"`, `"blocks.create"`), a `phase` and an `outcome`:

| `phase`            | When                                             | `outcome`                                      | Also carries                                                                 |
| ------------------ | ------------------------------------------------ | ---------------------------------------------- | ---------------------------------------------------------------------------- |
| `transactionEntry` | Each time the transaction starts running         | `entered`                                      | `callbackAttempt`, `elapsedMs`                                               |
| `transaction`      | Once per attempt at the Resource Lock, when it's over | `committed`, `noOp`, `failed` or `rowChanged`  | `callbackCount`, `durationMs`, and `firstEntryMs` if it was ever entered     |
| `afterCommit`      | Each time an after-commit [Hook](./hooks.md) fails | `failed`                                     | `callbackAttempt`, `failure`: `failure`, `defect` or `interrupt`              |

Reading them:

- **A high `firstEntryMs`** is time spent before the transaction could start: waiting for the Resource Lock, a pooled connection or the database. fasti can't tell which. A write that fails with [`ResourceLockTimeout`](#when-the-resource-lock-times-out) still reports only `failed` here: the `reason` is on the Action's result.
- **`callbackCount` above 1** means the Adapter reran the transaction, e.g. after a deadlock.
- **`rowChanged`** means an outside write changed the Booking or Block first. fasti reads it again and starts over, up to 3 times; `rowAttempt` numbers these, from 1. Only `reschedule`, `cancel`, `transition`, `blocks.update` and `blocks.delete` carry it.
- **`noOp`** means there was nothing to change: a repeat `cancel`, or a Plugin's [`NoOp`](./plugins.md#actions).
- **`afterCommit`** means the write is saved. Repair what the Hook missed; don't retry the write.

`durationMs` includes reruns, but not after-commit Hooks. Reads, and writes refused before they ask for the Resource Lock, such as `InvalidParams`, report nothing.

- **No private data.** Events never carry ids, Developer Fields, veto reasons or errors: an `AdapterError` still reaches you as the Action's result.
- **Return at once.** fasti calls the handler without awaiting it, sometimes inside the transaction, so a slow one holds the Resource Lock. What it throws or rejects with is ignored.
- **Best effort.** Events aren't stored or retried. For something that must not be lost, use [an outbox row](./hooks.md#when-it-must-never-be-lost).
- **Without a handler**, only failed after-commit Hooks are logged, on the console.
- **Passing an Action as a callback**, as in `list.map(scheduler.cancel)`, is a type error, since `map` passes the index second: write `list.map((params) => scheduler.cancel(params))`.

In the Effect form, the same events go to [your `Logger`](./effect.md#diagnostics).

## Limits

Searches and opening hours are bounded, and going over is `InvalidParams`, never a truncated list ([ADR 019](../adr/019-bounded-work-and-a-supported-date-range.md)):

| What                       | Limit                                                                                      |
| -------------------------- | ------------------------------------------------------------------------------------------ |
| Dates                      | Years 0001–9999                                                                            |
| One `findSlots` search     | 10,000 Grid times: its span in days × the Grid times in a day, summed across `resourceIds` |
| One `findFirstSlot` search | 10,000 Grid times, summed across its Resources                                             |
| `duration`                 | 31 days                                                                                    |
| `availability.set`         | 100 rules, each with at most 1,000 exceptions                                              |

The span × Grid times a day is an estimate, with a DST day counted as 24 hours. A search is refused when the estimate is over the limit, and also when the Grid times it really has are. There can be slightly more than estimated, mostly because the Grid restarts at each midnight: 23:59–00:01 with an `interval` of 1,439 has two, 23:59 and 00:00.

A slot's end counts as a date too. A slot may end after `to`, but when one would end after year 9999, the whole search is `InvalidParams` at `duration`, naming that start.

Page a longer search: the slots of `[a, b)` and `[b, c)` together are those of `[a, c)`.

`listBookings` and `blocks.list` check their dates, but have no limit on how many records they return: that is up to the range you pass.

Instants are floored to the millisecond.
