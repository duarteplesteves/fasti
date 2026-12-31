# ADR 019: Bounded Work and a Supported Date Range

**Status:** Accepted

**Date:** 2026-11-23

## Context

The Core does work in proportion to its input, and the input comes from callers. A one-year search on a 1-minute Grid has 527,040 Grid times and took 43 s. A one-year search on a 15-minute Grid with 3,000 Bookings took 26 s. A thousand rules, or a rule with millions of exceptions, costs as much as its size. And Temporal throws a `RangeError`, not a `Result`, when a date leaves its range (about ±271,821 years), so a `duration` of `Number.MAX_SAFE_INTEGER` or an `expandRules` that ends in year 275,760 escapes the typed errors (ADR 011).

A security review (deepsec) raised these as denial-of-service and overflow findings. ADR 014's spec already bounds the work of `isSlotValid`, `book` and `reschedule` by the slot rather than its span (fasti#215). What's left is the work a caller asks for directly: a search, a direct `expandRules`, and a rule set.

Options considered:

1. **Configurable limits**, on the schema or `createScheduler`, with defaults.
2. **Truncate**: return the first N slots and stop.
3. **Fixed limits that fail the call**, and a supported date range.

## Decision

We choose option 3.

- **The limits** are constants in the Core, exported from `@fastijs/scheduler/core`:
  - **10,000 Grid times per search**, in `findFreeSlots` and the Framework's `findSlots`. A search's Grid-time count is its span in minutes divided by `interval`; a DST day counts as 24 hours.
  - **`duration` at most 44,640 minutes (31 days)**, and a safe integer, like every other minute count.
  - **366 days per `expandRules` call**, inclusive. Only direct calls: `availableWindows` and the per-slot `windowFit` are already bounded.
  - **100 rules per call**, wherever rules are checked, which also caps `availability.set`, since `set` replaces all of a Resource's rules.
  - **1,000 exceptions per rule.**
- **The supported date range is years 0001 to 9999.** Every Instant and PlainDate a caller passes must fall in it: a search's `from` and `to`, a Booking's `start` and `end`, a rule's `effectiveFrom`, `effectiveTo` and exceptions, and `expandRules`' `from` and `to`. The checks in `src/core/checks.ts` enforce it before any Temporal arithmetic, so no input reaches a `RangeError`. We never wrap expansion in a `try`/`catch`.
- **Over a limit, the call fails** with `InvalidParams`. The issue has a path, and its message names the limit and the way out: "Search covers 35,136 Grid times; the limit is 10,000. Split it into smaller ranges." Nothing is truncated: a partial list of slots looks like a full one, and would let an app say "no times left" when there are.
- **Fixed, not configurable.** An app that needs more pages instead. Searches partition: the slots of `[a, b)` and of `[b, c)` together are the slots of `[a, c)`, a property the test suite already checks. A setting would be one more thing to document, test and get wrong, and we know of no use case that paging doesn't cover.
- **Stored data** outside the range is invalid stored data, and fails as `AdapterError` (Invariant 6 of ADR 014's spec), as any other invalid row does.
- **No cap on a Booking's length** in `book` or `reschedule`: fasti#215 bounds that work already.

## Consequences

- **Positive:** Every caller-reachable path has bounded work and returns a `Result`. No Temporal `RangeError` escapes.
- **Positive:** The limits are public constants, so an app can page with them and check them in its own validation.
- **Negative:** A caller that searched a year at a time on a fine Grid must now page. That's a behaviour change in a patch release, which we accept because the old behaviour could take tens of seconds.
- **Negative:** A deployment that really needs more than 100 rules per Resource, or more than 1,000 exceptions per rule, has no setting to raise. If one shows up, we revisit this ADR.

## Amendment (2026-11-24): Grid times are counted by the day

A search's Grid-time count is its span in days times the Grid times in a day (1,440 ÷ `interval`, rounded up), because the Grid restarts at each local midnight. A DST day still counts as 24 hours. Dividing the span by `interval` let a large `interval` past the limit: every day has at least one Grid time, however large the `interval`.

For an `interval` that divides a day, the count is unchanged. One that doesn't reaches the limit slightly sooner.

## Amendment (2026-11-29): the budget is summed across Resources

`findFirstSlot` searches several Resources in one call. Its budget is the number of Resources times one search's Grid-time count, so it is still at most 10,000 Grid times per call. There is no new constant. Over the limit, the issue is at `["resourceIds"]`, and its message names both ways out: smaller ranges or fewer Resources.

## Amendment (2026-12-22): a duration per start, with a derived bound

`duration` may be a pure function from a Grid start to minutes (fasti#273). A search still reads once, over a range that must cover its longest slot, so that length has to be known before any read.

- **Every duration is chosen before any read**, once per Grid time per Resource, so at most 10,000 times per call. The longest one bounds the read. ADR 014's `[from, to + duration)` for `load` in `findSlots` is now `[from, to + the longest duration)`; a fixed `duration` is its own longest, so nothing changes for it.
- **Each chosen duration has a fixed one's limits**: a whole number from 1 to 44,640 minutes. The first bad one ends the search with a single `InvalidParams` issue at `["duration"]`, naming its start, because a wrong function is often wrong at every start.
- **A length that doesn't fit gives no slot.** No shorter one is tried, so there is at most one slot per Grid time.
- **A throw in the function is the caller's defect**, as in a Policy's `check`.

Rejected:

- **A declared maximum, `{ max, at }`.** It repeats what the function already says, and a value over it would surface only after the reads.
- **A list of time steps instead of a function.** Lengths that depend on the weekday or the time of day are awkward to write in it.

## Amendment (2026-12-26): the Grid times there really are count too

The count by the day is an estimate, and the Grid can have slightly more: with an `interval` of 1,439, 23:59–00:01 is estimated at one Grid time and has two. Across many Resources that could double the work (fasti#296).

- **The estimate still refuses first**, so a huge range is never walked. A search it passes is refused too when its real Grid times, summed across Resources, go over 10,000.
- **Counting stops at the first Grid time over the limit**, so the message says "at least". No `duration` is chosen past the limit, and `findFirstSlot` counts one shared Grid before it chooses any for several Resources.

## Amendment (2026-12-30): `findSlots` over several Resources shares the budget

`findSlots` also takes `resourceIds` (fasti#330), with the same summed budget as `findFirstSlot`. Each id counts, so one listed twice counts twice.

- **Over the limit is `["resourceIds"]`** in this form whenever there is a Resource, before any `duration` is chosen, even for one Resource or a range that is over by itself. `findSlots` with `resourceId`, and `findFirstSlot`, keep `["to"]` for those.
- **No Resources**: the range must still be within the limit for one, as in `findFirstSlot`, and is reported at `["to"]`.

## Amendment (2026-12-31): lists are bounded by the caller's range

`listBookings` (fasti#331) and `blocks.list` return every record overlapping `[from, to)`, with no row limit. The consequence above, that every caller-reachable path has bounded work, therefore doesn't cover them: the work is one indexed query, in proportion to the records in the range.

- **The dates are still checked**: both ends in years 0001 to 9999, and `to` after `from`, before any read.
- **No row limit and no truncation.** A partial list looks like a full one, as with slots. The Grid-time budget doesn't apply, since a list has no Grid.
- **The caller chooses a sensible range**, such as a calendar month. An app that takes the range from its users should limit it.

Pagination is a separate decision, if a measured problem needs it.
