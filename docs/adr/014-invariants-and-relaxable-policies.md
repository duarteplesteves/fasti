# ADR 014: Four Invariants, Everything Else a Policy the Caller Can Relax

**Status:** Accepted

**Date:** 2026-11-11

## Context

Some booking rules hold in theory but have legitimate exceptions in practice. Staff may book outside a Resource's availability, record a walk-in after the fact, or skip a buffer. An overlap with a blocking Booking, however, must never be allowed. Actions trust their caller and know nothing about roles (ADR 010), so any exception has to be decided per call by the developer's backend. ADR 009 left a Transition's preconditions ("`missed` only after the start") to this decision. Listing and booking must agree: a slot that `findSlots` shows must be bookable with the same exceptions.

Options considered:

1. **Hard-coded checks with boolean flags** (`allowOutsideAvailability: true`). Every new rule is a breaking change to every Action's params.
2. **Policies on by default**, replaced or disabled through config. Hidden defaults, and passing a custom list can silently drop the default ones.
3. **A small fixed set of Invariants, plus named Policies the developer lists**, relaxed per call by name.

## Decision

We choose option 3.

- **Invariants** are enforced on every call and can't be relaxed: params are meaningful (`InvalidParams`), no overlap with a blocking Booking on the same Resource, the Transition is declared, and the Booking exists with the expected Status. They are checked before any Policy. If one fails, its error comes back alone.
- **Policies** are everything else. Each is defined against the schema, so names, Transition edges and Developer Fields are typed:

  ```ts
  definePolicy(schema, {
    name: "missedAfterStart",
    appliesTo: [{ to: "missed" }],     // Action names, or Transition edges as { to } / { from, to }
    load: async (ctx) => data,          // optional; once per Action call
    check: ({ booking, now }, data) => null | detail,  // synchronous, once per candidate
  })
  ```

  - `load` runs once per call and `check` runs once per candidate, so `findSlots` can test every slot without a database round trip each time. For writes, both run under the Resource Lock.
  - There is no wildcard for all Transition edges, so a Policy is never applied by surprise when a new edge is declared.
- **Which Policies apply.**
  - `availability` belongs to the availability Actions. It is always present, because it enforces rules the developer stored on purpose, and it can be relaxed like any other Policy.
  - `createScheduler({ schema, adapter, policies })` requires `policies`; `[]` means none. Nothing else is on by default.
  - fasti exports the prebuilt `notice(schema, { minimum, appliesTo })`. A `minimum` of zero forbids past starts. An app whose notice varies writes its own.
- **Relaxing.**
  - The caller passes `relax: [...names]`, typed per Action and per Transition edge, so autocomplete lists exactly the Policies that apply. There is no `"all"`, because a Policy added later would then be relaxed by old code.
  - Broken Policies return `{ _tag: "PolicyViolation", violations: [{ policy, detail }, …] }`: every one that broke, not just the first, each with `detail` narrowed by `policy`.
  - A relaxed success returns `waived`, the relaxed Policies that actually broke, using the same element type.
- **`findSlots`** requires `timezone` and `interval`. It walks one grid from local midnight in `timezone`, in steps of `interval`. A candidate that breaks an Invariant or a Policy the caller didn't relax is hidden. A candidate that breaks only relaxed Policies is returned with them in `waived`. Passing the same `relax` to `book` succeeds, so listing and booking agree.
- **Time.** `now` comes from Effect's `Clock` in the Effect form, and from system time in the plain form. To test a Policy on its own, call its `check` directly.

## Consequences

- **Positive:** Buffers, group limits, notice and Transition preconditions all fit one shape. Adding a Policy never changes an Action's params beyond the `relax` union.
- **Positive:** Exceptions are visible in the types and in the result (`waived`), so the developer can log who booked outside hours.
- **Negative:** A Policy is race-free only for the Resource whose lock it runs under. A limit across Resources (sessions per pack) can be overfilled by concurrent bookings on different Resources. Its guarantee has to come from an atomic write that can veto the Action, not from a Policy.
- **Negative:** The grid starts at local midnight, not at each rule's start. A rule starting at 09:10 needs an `interval` that reaches 09:10 (for example 10 minutes), or its first slot moves.
- **Negative:** `policies: []` allows past starts. The developer has to opt into `notice`.

## Amendment (2026-11-15): Policies and `relax` are staged into checkpoint 7

`0.1.0` (checkpoint 4) ships the Invariants and the `availability` Policy only. `createScheduler` takes no `policies`, the Actions take no `relax`, `notice` isn't exported, and `Slot.waived` is always empty. `availability` is checked as decided above, after the overlap Invariant, and reported as `PolicyViolation`, so the result shapes don't change when the rest arrives. `definePolicy`, `policies`, `relax`, `notice` and `now` from `Clock` arrive together in checkpoint 7. Until then past starts are bookable.

## Amendment (2026-11-16): the overlap Invariant covers Blocks

From checkpoint 5 (`0.2`), the overlap Invariant is "no overlap with a blocking Booking or a Block on the same Resource" (ADR 016). There are still four Invariants. A Block can't be relaxed, so `findSlots` never returns a slot that overlaps one, whatever the caller relaxes.

## Amendment (2026-11-18): Policies as built in checkpoint 7

Checkpoint 7 (`0.4`) ships `definePolicy`, `policies`, `relax`, `waived` and `notice` as decided above, and the staging amendment of 2026-11-15 no longer applies. `availability` is now a Policy value always present on `book` and `reschedule`, run by the same pass as the developer's. Building it settled these details:

- **Candidates.** `check` gets one candidate per call, discriminated on `action` and narrowed to the Policy's `appliesTo`:

  | Target | Candidate |
  |---|---|
  | `"book"` | `{ action, resourceId, start, end, now }` |
  | `"reschedule"` | `{ action, resourceId, start, end, previous, now }`: `resourceId` is the destination, `previous` the stored Booking |
  | `"cancel"` | `{ action, booking, now }`: the stored Booking |
  | `{ to }` / `{ from, to }` | `{ action: "transition", booking, from, to, now }`: the stored Booking, still in `from` |

  Edges into `cancelled` belong to `"cancel"`. `{ to }` covers every declared edge into `to`, and needs at least one.
- **`load`'s context** is `{ resourceId, from, to, now, reads }`. `from` and `to` are the candidate's range on `book` and `reschedule`, the stored Booking's on `cancel` and edges, and `[from, to + duration)` of the search in `findSlots`. `reads` are fasti's reads as Promises (`getBooking`, `listBookings`, `listBlocks`, `getRules`), on the unit of work, locked inside writes. There is no `tx`, so a check on the developer's own data belongs in `also` with a Veto (ADR 015), and doesn't show in `findSlots`. A failing read is an `AdapterError`; any other throw from `load` or `check` is a defect that rolls the unit back.
- **`findSlots` with `excludeBookingId`** judges each slot with the `reschedule` Policies, with `previous` set to that Booking, and `relax` narrows to their names. Without it, the `book` Policies run. An id that names no Booking is `BookingNotFound`, which joins `FindSlotsError`. A non-blocking Booking is still searched for, so `StatusMismatch` stays out of `findSlots`.
- **`notice`'s units and name.** `minimum` is whole minutes, at least 0; a negative, fractional or non-finite value throws. `name` defaults to `"notice"`, and renaming it registers more than one (`bookingNotice`, `cancelNotice`). The start compared is the candidate's on `book` and `reschedule`, the stored Booking's on `cancel` and edges.
- **`waived` is reserved.** A Booking Developer Field named `waived` is a type error and throws in `defineSchema`, as `also` does. The value carries `waived` only when the call passed `relax` (`[]` when nothing relaxed broke), and on `cancel` only on the `alreadyCancelled: false` branch: a repeat `cancel` runs no Policy.
- **`relax` is checked before any Adapter call.** An unknown or non-applicable name is `InvalidParams` at `["relax", i]`. `CancelError` gains `InvalidParams` for it.
- **The types carry the Policies.** `PolicyViolation<V>` is generic, and is in an Action's error type only when an unrelaxed Policy applies to it, so `BookError` and `RescheduleError` no longer list it. The plain `Scheduler<S, Tx, P>` takes the Policies tuple, and the Effect form's `Scheduler<Self, S, Tx, P>` takes it as a required fourth type parameter, with no default, as `Tx`: `readonly []` for none.
- **Names.** `availability` is fasti's own, and two Policies with one name are a type error and throw in `createScheduler`. A Policy from another schema is refused by the types only.

## Amendment (2026-11-19): `policies` is optional

From checkpoint 9a (`0.6`), `policies` can be left out of `createScheduler` and `Scheduler.layer`, and the Effect form's `P` defaults to `readonly []`. Requiring `[]` didn't make leaving out `notice` a conscious choice: a developer who doesn't know about `notice` types `[]` to silence the compiler. The docs carry that warning instead. `policies` and the new optional `hooks` (ADR 017) are treated alike. Past starts are still bookable unless `notice` is registered.

## Amendment (2026-11-23): Plugins feed the overlap Invariant and bring Policies

From checkpoint 9b (`0.7`), with Plugins (ADR 018):

- **The overlap Invariant** is "no overlap with a blocking Booking or busy time on the same Resource". Busy time is what installed Plugins report through `busy` (Blocks among them), tagged in `SlotConflict` by `kind`. There are still four Invariants, and Plugins can't add any. Busy time may overlap busy time. The 2026-11-16 amendment's Block wording is this rule's first case.
- **`availability` is no longer always present.** It's the Policy of the `availability()` Plugin, and applies only when that Plugin is installed. Without it, every time outside Bookings and busy time is bookable, and `relax: ["availability"]` is a type error. Nothing is on by default any more.
- **Plugin Policies** join the same pass. They run before the app's, in Plugin order, so `availability` still comes first when installed first. They're typed into `relax`, `waived` and `PolicyViolation` like the app's. They target `book`, `reschedule` and `cancel` only, never Transition edges, and their `load` reads the Plugin's own tables through `records`.
- **Names** are unique across the app's Policies and every installed Plugin's: a clash is a type error and throws in `createScheduler`. `definePolicy` no longer reserves `availability`.
- **`load`'s `reads`** lose `getRules` and `listBlocks`, leaving `getBooking` and `listBookings`. An app Policy can't read Plugin tables yet.

## Amendment (2026-11-29): the prebuilt `buffer`

fasti ships a second prebuilt Policy, `buffer(schema, { minimum, appliesTo, name? })`. It breaks when a blocking Booking on the same Resource is closer than `minimum` minutes to the candidate, on either side. It is built on `definePolicy` alone, so the Policy pass, `findSlots` and the Adapters don't change.

- **One symmetric `minimum`, no `before`/`after`.** A Policy has one config for every Booking, so it can't tell which neighbour wants time before it and which wants time after. A Policy can't read Blocks either, so it can't pad them. One gap on both sides is the only rule it can enforce truthfully.
- **Blocking Bookings only, and never the Booking itself.** The Booking being moved never counts: `previous` on `reschedule`, the stored Booking on an edge, and `excludeBookingId` in `findSlots`. The candidate always counts as blocking, because `book`'s candidate has no Status.
- **Never on `cancel`.** Cancelling frees time. `appliesTo` excludes it in the types and throws at runtime. Edges between two blocking Statuses aren't refused, but the guide advises naming only edges out of a non-blocking Status.
- **Units.** `minimum` is whole minutes, from 0 to `MAX_DURATION_MINUTES`, and anything else throws. `name` defaults to `"buffer"`. `detail` is `{ conflicts }`, the near Bookings, non-empty and sorted by start, then id. An overlap stays `SlotConflict` alone.

## Amendment (2026-12-22): `definePolicy`'s new shape and Effect-native `load` (#274)

- **Call shape.** `definePolicy(schema, { name, appliesTo }, check)`, or `definePolicy(schema, { name, appliesTo }, load, check)`: the definition first, then the functions in the order they run. `check` is always last. Without a loader, `check` takes only the candidate; with one, its data is inferred from `load` alone. Positional arguments give TypeScript the loader first, so `check`'s data infers without annotations. A plain `load` that returns an Effect, or a `check` that returns a Promise or an Effect, is a type error; nothing is checked at runtime. The returned Policy value is unchanged, `load: null` included.
- **An Effect-native `load`.** `definePolicy` from `@fastijs/scheduler/effect` takes a `load` returning an Effect, or an Effect that obtains stable services and returns it. `Scheduler.layer` runs that outer Effect once per build; `load` runs once per applicable Policy per Action attempt, on the call's fiber, with only `getBooking` and `listBookings`, as Effects. `check` stays synchronous in both forms.
- **Refusal and operational failure.** Only `check` refuses, and only a refusal can be relaxed. A read's failure stays `AdapterError`. Any other typed failure of a native `load` fails the Action as `PolicyLoadError<Name, E>`, with the Policy's name, even when that Policy is relaxed, since a waived check still needs its data. It is typed on the Actions and `findSlots` searches the Policy applies to, and a failed search fails rather than reporting no slots. A defect stays a defect. Plain Policies and Plugin Policies keep their behaviour.

## Amendment (2026-12-28): Policies can require Developer Fields (#321)

A Policy on `book` couldn't tell which customer or service it was judging, so such a rule had to be a Veto in `also`, and `findSlots` offered slots that `book` then refused. A Policy can now name the Booking Developer Fields it needs: `requiresFields: ["customerId"]`, in both forms of `definePolicy`.

- **What it gets.** `load`'s context and `check`'s candidate gain `fields`: a read-only object of the named fields only, holding the values the write would store. A nullable field is `T | null`, never missing. A Policy without `requiresFields`, and every Plugin Policy, is given exactly what it was before.
- **Where the values come from.** `book`: its `fields`, normalized once for the Policies and the stored record. `reschedule`: the locked row with the patch over it, recomputed on each retry; `previous` stays as stored. A search with `excludeBookingId`: that Booking, with an optional `fields` patch over it, never stored. Any other search: its own `fields`.
- **This changes a consequence above.** "Adding a Policy never changes an Action's params beyond the `relax` union" no longer holds for a Policy with `requiresFields` on `book`: it adds a compile-time requirement to `findSlots` and `findFirstSlot`. They take the union of the fields `book`'s Policies require, and nothing else. We accept that: a search that can't say who it's for can't agree with the write, and a missing value must be an error, not a guess. Policies without `requiresFields` still change nothing, and neither do the writes' params.
- **Relaxed Policies count.** They still run to report `waived`, so they still need their fields.
- **`book` and `reschedule` only.** `cancel` and Transitions already get the stored Booking. A Policy with any other target can't take `requiresFields`: a type error, and `definePolicy` throws, as it does on a name that isn't a Booking Developer Field.
- **Checked before any Adapter call.** A required value that is missing or of the wrong type is `InvalidParams` at `["fields", name]`, and its message never contains the value.
- **What it isn't.** Who is making the call is still the backend's business, through `relax`. Inputs that aren't stored on the Booking are out of scope (#334). A Policy is still race-free only for the Resource whose lock it runs under.
- **Direct writes bypass it.** ADR 015 says Developer Fields don't affect scheduling, so the developer edits them with their ORM. A field some Policy requires now does affect it: such an edit runs no Policy, and the Policy sees the new value only on the Booking's next `reschedule`.
