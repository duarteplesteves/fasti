# Policies

fasti splits its checks in two ([ADR 014](../adr/014-invariants-and-relaxable-policies.md)):

|                | Invariant                                                                                          | Policy                                                          |
| -------------- | -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| What           | Valid params, no overlap, a declared Transition, and a Booking that exists in the expected Status  | Any other rule: opening hours, notice, buffers, limits          |
| Comes from     | fasti                                                                                              | You, or an installed Plugin                                     |
| Can be skipped | Never                                                                                              | By name, on one call: `relax: ["notice"]`                       |
| Fails as       | Its own error, alone                                                                               | `PolicyViolation`, listing every Policy that broke              |

No Policy runs by default, apart from your installed Plugins': `availability()` brings `availability`, on `book` and `reschedule`.

## `notice`

The prebuilt Policy: a minimum time before the start.

```typescript
import { createScheduler, notice } from "@fastijs/scheduler";

const scheduler = createScheduler({
  adapter,
  schema,
  policies: [
    // Book or move at least 2 hours ahead.
    notice(schema, { name: "bookingNotice", minimum: 120, appliesTo: ["book", "reschedule"] }),
    // Cancel at least a day ahead.
    notice(schema, { name: "cancelNotice", minimum: 24 * 60, appliesTo: ["cancel"] }),
  ],
});

await scheduler.cancel({ id }); // an hour before the start
// PolicyViolation: [{ policy: "cancelNotice", detail: { earliest } }]
```

- `minimum` is whole minutes, at least 0; anything else throws. **`0` refuses starts in the past**, which fasti otherwise accepts.
- It breaks when the start is before `earliest`, which is `now + minimum`. On `book` and `reschedule` that's the new start; on `cancel` and Transitions, the stored Booking's.
- `name` defaults to `"notice"`. Rename it to register more than one.

## `buffer`

The prebuilt Policy: a minimum gap between Bookings on the same Resource.

```typescript
import { buffer, createScheduler } from "@fastijs/scheduler";

const scheduler = createScheduler({
  adapter,
  schema,
  // 15 free minutes before and after every Booking.
  policies: [buffer(schema, { minimum: 15, appliesTo: ["book", "reschedule"] })],
});

await scheduler.book({ resourceId, start: at("11:05"), end: at("12:05") }); // next to 10:00–11:00
// PolicyViolation: [{ policy: "buffer", detail: { conflicts: [{ kind: "booking", id, start, end }] }]
```

- `minimum` is whole minutes, from 0 to 44 640 (31 days); anything else throws. A gap of exactly `minimum` passes. `0` always passes.
- Only **blocking** Bookings count, and never the Booking being moved: not on `reschedule`, a Transition, or `findSlots` with `excludeBookingId`.
- The Booking being judged always counts as blocking. On `book` the candidate has no Status, so a `buffer` on `book` also refuses non-blocking Bookings (a request, a hold) near a blocking one.
- `findSlots` hides the slots that break it, or lists them with `waived` under `relax: ["buffer"]`.
- `appliesTo` can't name `cancel`: cancelling frees time. A Transition edge re-checks the stored Booking's range. Name only edges out of a non-blocking Status, such as `{ from: "request", to: "booked" }`. An edge between two blocking Statuses would refuse a Booking that was already allowed.
- An overlap is still `SlotConflict` alone. The buffer reports only Bookings that are near without overlapping.
- Blocks and opening hours aren't padded. For a different gap per Resource, write your own Policy.
- `name` defaults to `"buffer"`. Rename it to register more than one.

## Write your own

`definePolicy` takes the schema, the Policy's `name` and the Actions it `appliesTo`, then its `check`. `check` returns `null` to pass; anything else is the violation's `detail`:

```typescript
import { definePolicy } from "@fastijs/scheduler";

const maxTwoHours = definePolicy(
  schema,
  { name: "maxTwoHours", appliesTo: ["book", "reschedule"] },
  ({ start, end }) => {
    const minutes = start.until(end).total("minutes");
    return minutes > 120 ? { minutes } : null;
  },
);
```

### Reading the database

`check` is synchronous. To decide on stored Bookings, pass a `load` before it, and `check` gets what it returned:

```typescript
const lisbonDay = (instant: Temporal.Instant) =>
  instant.toZonedDateTimeISO("Europe/Lisbon").toPlainDate();

const maxFourPerDay = definePolicy(
  schema,
  { name: "maxFourPerDay", appliesTo: ["book"] },
  // Once per call, under the Resource Lock on writes: does the I/O.
  ({ from, reads, resourceId, to }) =>
    reads.listBookings({
      overlapping: {
        from: from.toZonedDateTimeISO("Europe/Lisbon").startOfDay().toInstant(),
        to: to.toZonedDateTimeISO("Europe/Lisbon").startOfDay().add({ days: 1 }).toInstant(),
      },
      resourceId,
    }),
  // Once per candidate: one on a write, one per Grid slot in findSlots. No I/O.
  (candidate, bookings) => {
    const count = bookings.filter(
      (b) => b.status === "booked" && lisbonDay(b.start).equals(lisbonDay(candidate.start))
    ).length;

    return count >= 4 ? { count } : null;
  },
);
```

They are split so `findSlots` can judge hundreds of slots with one query per Policy, not one per slot.

- `load` gets `{ resourceId, from, to, now, reads }`. `from` and `to` are the candidate's range; on `cancel` and Transitions, the stored Booking's; in `findSlots`, the whole search, `[from, to + duration)`, with the longest duration when a function chooses it.
- `reads` holds `getBooking` and `listBookings`. Plugin data isn't there: a Plugin's own Policies read its tables.
- `load` returns its data or a Promise of it, never an Effect; `check` never returns a Promise or an Effect. Both are type errors.

### Using the Booking's own fields

To judge which customer or service a Booking is for, name the Booking Developer Fields the Policy needs in `requiresFields`. `load` and `check` then both get them as `fields`:

```typescript
// The schema has customerId and serviceId (required text), and notes (optional text).
const customerLimit = definePolicy(
  schema,
  {
    name: "customerLimit",
    appliesTo: ["book", "reschedule"],
    requiresFields: ["customerId"],
  },
  ({ fields, resourceId }) => loadLimit(fields.customerId, resourceId),
  // fields.customerId is a string; fields.notes is a type error, since it isn't named above.
  ({ start }, limit) => (exceedsLimit(limit, start) ? { reason: "limit" } : null),
);
```

The values are always the ones the write would store:

| Call                                              | `fields` comes from                                                                                       |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `book`                                            | its own `fields`; one left out is `null`                                                                  |
| `findSlots`, `findFirstSlot`                      | the search's `fields`: **required**, one value per field the Policies on `book` name                      |
| `reschedule`                                      | the stored Booking, with the call's `fields` patch over it. `previous` stays as stored                    |
| Either search with `excludeBookingId`             | that Booking, with an optional `fields` patch over it: only fields the Policies on `reschedule` name. Never stored |

```typescript
// No Policy on `book` names a field: anyone can search, as before.
await scheduler.findSlots(search);

// With customerLimit, a search is for one customer. Leaving customerId out is a type error.
await scheduler.findSlots({ ...search, fields: { customerId } });

// With a Policy that names notes, say so when there are none.
await scheduler.findSlots({ ...search, fields: { customerId, notes: null } });

// Moving a Booking: its own customer, or another one.
await scheduler.findSlots({ ...search, excludeBookingId: id });
await scheduler.findSlots({ ...search, excludeBookingId: id, fields: { customerId: nextCustomer } });
```

- Write `requiresFields` inline or use a tuple such as `const required = ["customerId", "notes"] as const`. An array of possible names cannot guarantee which fields the Policy receives.
- A search needs the fields of **every** Policy on `book`, and no others. Relaxed Policies count too: they still run, to fill `waived`.
- An optional field is `T | null`, never missing. Instants are cut to the millisecond, as in the database.
- A missing or wrongly typed input is `InvalidParams` at `["fields", "customerId"]`, before any database call. On a move, an invalid value inherited from the stored Booking is an `AdapterError` instead. A valid patch replaces it. Neither error includes the value.
- A Policy sees only the fields it names, and Policies that name none see no `fields`. Don't put a sensitive one in the violation's `detail`, which goes to the caller.
- It works only on Policies whose every target is `book` or `reschedule`, and only with Booking Developer Fields. Anything else is a type error, and `definePolicy` throws. On `cancel` and Transitions, read `booking`.
- Who is calling isn't a field. Decide on your backend, and pass the same `relax` to the search and the write.

### Effect-native Policies

`definePolicy` from `@fastijs/scheduler/effect` takes a `load` that returns an Effect, so it can use your services without `runPromise`. Pass it directly, or an Effect that obtains stable services and returns it. `check` stays synchronous:

```typescript
import { Effect } from "effect";
import { definePolicy } from "@fastijs/scheduler/effect";

const creditLimit = definePolicy(
  schema,
  { name: "creditLimit", appliesTo: ["book"] },
  Effect.gen(function* () {
    const credits = yield* Credits;
    return ({ resourceId }) => credits.remaining(resourceId);
  }),
  (_candidate, left) => (left > 0 ? null : { left }),
);
```

- The Scheduler class's `layer` runs the outer Effect once per build: its requirements and failures become the Layer's. `load` runs on the call's fiber, with the caller's Clock, span and log annotations. Its `reads` are Effects failing with `AdapterError`.
- A failing read stays `AdapterError`. Any other failure of `load` fails the Action as `PolicyLoadError`, with the Policy's `name` and your `error`: `{ _tag: "PolicyLoadError", policy: "creditLimit", error: CreditsUnavailable }`. It is typed on each Action the Policy applies to, and `relax` never waives it: failing to load isn't a refusal. `findSlots` fails rather than reporting no slots.
- `requiresFields` works the same: `load` gets `fields` beside `reads`.
- Pass it in the class's Policies tuple. `createScheduler` takes plain Policies only.

### On Transitions

`appliesTo` also takes Transitions, for preconditions on them:

```typescript
// With a `noShow` Status: it can only be recorded once the Booking has started.
const noShowAfterStart = definePolicy(
  schema,
  { name: "noShowAfterStart", appliesTo: [{ to: "noShow" }] },
  ({ booking, now }) =>
    Temporal.Instant.compare(now, booking.start) < 0 ? { start: booking.start } : null,
);
```

### `appliesTo` and the candidate

The candidate `check` gets is narrowed to the targets:

| Target                    | Candidate                                                                                                |
| ------------------------- | -------------------------------------------------------------------------------------------------------- |
| `"book"`                  | `{ action, resourceId, start, end, now }`                                                                |
| `"reschedule"`            | `{ action, resourceId, start, end, previous, now }`: `resourceId` is the destination, `previous` the stored Booking |
| either, with `requiresFields` | the same, plus [`fields`](#using-the-bookings-own-fields)                                            |
| `"cancel"`                | `{ action, booking, now }`: the stored Booking                                                           |
| `{ to }` / `{ from, to }` | `{ action: "transition", booking, from, to, now }`: every declared Transition into `to`, or that one     |

Transitions into `cancelled` belong to `"cancel"`. An undeclared Transition or an empty `appliesTo` is a type error, and `definePolicy` throws on it. Names are unique across your `policies` and every installed Plugin's: a clash is a type error, and `createScheduler` throws.

### Testing one

Call its `check` with a candidate and a fixed `now`:

```typescript
maxTwoHours.check({ action: "book", resourceId: "room-1", start: at("09:00"), end: at("12:00"), now: at("08:00") }, undefined);
// { minutes: 180 }
```

## `relax` and `waived`

Register the values returned by `definePolicy`, `notice` or `buffer` directly. Both `createScheduler` and `Scheduler.layer` reject object copies: changing `requiresFields` on a copy would leave the original callbacks expecting fields they no longer receive. To vary a Policy, vary the inputs to its constructor instead.

A call that breaks a Policy is refused. `relax` skips it by name, and `waived` reports what that call broke:

```typescript
const scheduler = createScheduler({ adapter, policies: [maxFourPerDay], schema });

const fifth = await scheduler.book({ ...slot, fields });
// { ok: false, error: { _tag: "PolicyViolation", violations: [{ policy: "maxFourPerDay", detail: { count: 4 } }] } }

const staff = await scheduler.book({ ...slot, fields, relax: ["maxFourPerDay"] });
// { ok: true, value: { …booking, waived: [{ policy: "maxFourPerDay", detail: { count: 4 } }] } }
```

- **Who may relax is up to your backend.** fasti has no users or roles, so don't pass a client's `relax` through unchecked.
- **`relax` is typed per Action and Transition**: only the Policies that apply. An unknown name is `InvalidParams` at `["relax", i]`, before any database call. There is no `"all"`, so a Policy you add later is never relaxed by old code.
- **`waived`** lists the relaxed Policies that actually broke, `[]` when none did. Without `relax`, the key is absent. Log it to see who booked outside hours. On `cancel`, only `alreadyCancelled: false` carries it.
- **Order.** Invariants run first, and a failing one comes back alone. Then every Policy that applies runs, relaxed ones included: Plugins' first, in Plugin order, then yours. Every unrelaxed one that broke is in `violations`. Nothing is written, and `also` doesn't run.
- `waived` is a reserved name: a Booking Developer Field can't be called that.

## `findSlots` agrees with the writes

`findSlots` runs the same Policies on each Grid slot: `book`'s, or `reschedule`'s when you pass `excludeBookingId`.

- A slot that breaks an unrelaxed Policy is hidden.
- With `relax`, a slot that breaks only relaxed Policies is listed, with them in `waived`. So `relax: ["availability"]` also lists the Grid slots outside opening hours.
- A slot it lists is one `book` (or `reschedule`) accepts with the same `relax` and the same [`fields`](#using-the-bookings-own-fields), at the same `now`.

Time moves between calls, though: a slot listed at 13:59 can be refused by `notice` at 14:01. Within one unit of work, every Policy and `also` see the same `now`. A retry reruns the whole unit with a fresh one, so `load` and `check` never decide on stale data.

## What a Policy can't do

- **Read your own tables.** `load` gets fasti's reads, not your `tx`. A check on your own data ("this customer's tier allows evenings") belongs in [`also`](./also.md), as a veto. It won't show in `findSlots`.
- **Enforce a limit across Resources.** It is race-free only for the Resource whose lock it runs under, so a limit such as sessions per pack, or bookings per customer, can be overfilled by concurrent bookings on different Resources. Make it a guarded update in `also`.
- **Throw to refuse.** A read that fails in `load` is an `AdapterError`. Anything else thrown from `load` or `check` is a bug: the unit rolls back and the promise rejects.
