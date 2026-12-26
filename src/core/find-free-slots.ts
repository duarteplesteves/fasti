import { availableWindows } from "./availability.js";
import {
  MAX_DURATION_MINUTES,
  MAX_GRID_TIMES,
  checkInstant,
  checkPositiveInteger,
  checkResourceInputs,
  checkTimeZone,
  latestMs,
} from "./checks.js";
import type { CheckIssue } from "./checks.js";
import { ceilToMs, floorToMs } from "./exact-time.js";
import type { MsRange } from "./exact-time.js";
import { checked } from "./result.js";
import type { InvalidParams, Result } from "./result.js";
import { epochDay } from "./rule-dates.js";
import type {
  AvailabilityRule,
  AvailabilityViolation,
  Booking,
  CorePolicy,
  CoreViolations,
  Slot,
  SlotDuration,
} from "./types.js";
import { DAY_MS, zoneClock } from "./zone-clock.js";

/** A search for free Slots on one Resource, starting on the Grid in `[from, to)`. */
export interface FindFreeSlotsParams<
  R extends readonly CorePolicy[] = readonly CorePolicy[],
  Id extends string = string,
> {
  resourceId: string;
  rules: readonly AvailabilityRule[];
  bookings: readonly Booking<Id>[];
  /** Slot length in whole minutes, or a pure function choosing it for each Grid start. A start whose length doesn't fit has no slot. */
  duration: SlotDuration;
  from: Temporal.Instant;
  to: Temporal.Instant;
  /** Leave this Booking out of the overlap check, e.g. the one being rescheduled. */
  excludeBookingId?: NoInfer<Id>;
  /** Grid step in whole minutes, counted from local midnight in `timezone`. */
  interval: number;
  /** IANA timezone whose local midnight anchors the grid; slots are zoned in it. */
  timezone: string;
  /** Policies to relax: a slot breaking only these is returned, tagged in `waived`. */
  relax?: R;
}

/** The params that say which starts a search looks at, and how long each one's slot is. */
export type GridSearch = Pick<
  FindFreeSlotsParams,
  "duration" | "from" | "interval" | "timezone" | "to"
>;

/** What a search looks at, before any Booking, rule or Policy. */
interface Candidates {
  /** One range per Grid time, in start order. Ends may go down as well as up. */
  readonly ranges: readonly MsRange[];
  /** Minutes. Fixed: `duration`, even with no Grid times. Chosen: the longest one, 0 with no Grid times. */
  readonly longest: number;
}

const outsideAvailability: AvailabilityViolation = {
  detail: {},
  policy: "availability",
};

/**
 * The local midnight of `instant`'s date in `timezone`, as if it were UTC.
 *
 * @returns The milliseconds since the epoch.
 */
function localMidnightMs(instant: Temporal.Instant, timezone: string): number {
  return epochDay(instant.toZonedDateTimeISO(timezone).toPlainDate()) * DAY_MS;
}

/**
 * The grid starts in `[from, to)`: local midnight in `timezone` plus whole `interval`s (ADR 014).
 * A time in a DST gap is dropped; a repeated time is its first occurrence (ADR 005).
 *
 * @returns Each grid start in epoch milliseconds, strictly increasing.
 */
function* gridStarts(
  from: Temporal.Instant,
  to: Temporal.Instant,
  interval: number,
  timezone: string
): Generator<number> {
  const fromMs = ceilToMs(from);
  const toMs = ceilToMs(to);
  const firstMidnight = localMidnightMs(from, timezone);
  const lastMidnight = localMidnightMs(to, timezone);
  const clock = zoneClock(timezone);
  let stretch = clock(firstMidnight);

  for (
    let midnight = firstMidnight;
    midnight <= lastMidnight;
    midnight += DAY_MS
  ) {
    for (let minutes = 0; minutes < 24 * 60; minutes += interval) {
      const localMs = midnight + minutes * 60_000;

      // Grid times only go forward, so most are in the last one's stretch.
      if (localMs - stretch.offsetMs >= stretch.endMs) {
        stretch = clock(localMs);
      }

      const startMs = localMs - stretch.offsetMs;

      if (startMs >= stretch.startMs && startMs >= fromMs && startMs < toMs) {
        yield startMs;
      }
    }
  }
}

function byStart(a: MsRange, b: MsRange): number {
  return a.startMs - b.startMs;
}

/**
 * A forward-only overlap check: call the result with ranges whose start never decreases, as the Grid's don't. Ends may go either way.
 * Each Booking is visited once across all calls, not once per call.
 *
 * @returns Whether a range overlaps a blocking Booking other than `excludeBookingId`.
 */
function blockedSweep<Id extends string>(
  bookings: readonly Booking<Id>[],
  excludeBookingId: Id | undefined
): (range: MsRange) => boolean {
  const sorted = bookings
    .flatMap((b) =>
      b.isBlocking && b.id !== excludeBookingId
        ? [{ endMs: ceilToMs(b.end), startMs: floorToMs(b.start) }]
        : []
    )
    .toSorted(byStart);

  let next = 0;
  // The latest end among the Bookings that start at or before the current range starts.
  let reach = Number.NEGATIVE_INFINITY;

  return ({ endMs, startMs }) => {
    let booking = sorted[next];

    while (booking !== undefined && booking.startMs <= startMs) {
      reach = Math.max(reach, booking.endMs);
      next += 1;
      booking = sorted[next];
    }

    // Half-open: an earlier Booking overlaps iff it ends after `startMs`, and a later one iff it starts before `endMs`.
    return (
      startMs < reach || (booking !== undefined && booking.startMs < endMs)
    );
  };
}

/**
 * A forward-only `windowFit`: call the result with ranges whose start never decreases. Ends may go either way.
 * Each window is visited once across all calls.
 *
 * @returns Whether a range fits fully inside one of `windows`.
 */
function fitsSweep(windows: readonly MsRange[]): (range: MsRange) => boolean {
  const sorted = windows.toSorted(byStart);

  let next = 0;
  // The latest end among the windows that start at or before the current range starts.
  let reach = Number.NEGATIVE_INFINITY;

  return ({ endMs, startMs }) => {
    for (; next < sorted.length; next += 1) {
      const window = sorted[next];

      if (window === undefined || window.startMs > startMs) {
        break;
      }

      reach = Math.max(reach, window.endMs);
    }

    return endMs <= reach;
  };
}

/**
 * The ranges no blocking Booking except `excludeBookingId` overlaps: the search before any Policy. Internal; not exported from the Core's entry.
 *
 * @returns The free ranges in order. They aren't zoned yet, as most Grid times never become a Slot.
 */
export function freeRanges<Id extends string>(
  ranges: readonly MsRange[],
  bookings: readonly Booking<Id>[],
  excludeBookingId?: Id
): MsRange[] {
  const blocked = blockedSweep(bookings, excludeBookingId);

  return ranges.filter((range) => !blocked(range));
}

function zoned(ms: number, timezone: string): Temporal.ZonedDateTime {
  return Temporal.Instant.fromEpochMilliseconds(ms).toZonedDateTimeISO(
    timezone
  );
}

function findFreeSlotsUnchecked(
  params: FindFreeSlotsParams,
  ranges: readonly MsRange[]
): Slot<AvailabilityViolation>[] {
  const {
    bookings,
    excludeBookingId,
    from,
    relax,
    resourceId,
    rules,
    timezone,
    to,
  } = params;

  const relaxAvailability = relax?.includes("availability") ?? false;
  const fits = fitsSweep(availableWindows(rules, { end: to, start: from }));

  return freeRanges(ranges, bookings, excludeBookingId).flatMap((range) => {
    const available = fits(range);

    return available || relaxAvailability
      ? [
          {
            end: zoned(range.endMs, timezone),
            resourceId,
            start: zoned(range.startMs, timezone),
            waived: available ? [] : [outsideAvailability],
          },
        ]
      : [];
  });
}

/**
 * Estimates how many Grid times a valid search over `[from, to)` covers, for ADR 019's budget. Internal.
 * The Grid restarts each midnight, so it has whole Grid times a day, at least one. A DST day counts as 24 hours.
 * There can be more, as when a range starts late in a day, so what passes this is checked again against the real Grid.
 *
 * @returns The estimate: the span in days × the Grid times in a day, rounded up.
 */
export function gridTimeCount({
  from,
  interval,
  to,
}: Pick<FindFreeSlotsParams, "from" | "interval" | "to">): number {
  return Math.ceil(
    ((to.epochMilliseconds - from.epochMilliseconds) *
      Math.ceil(1440 / interval)) /
      DAY_MS
  );
}

/**
 * Counts a valid search's Grid times, up to `max`. Internal.
 * Walks the Grid, so only call it once `gridTimeCount` is within the limit.
 *
 * @returns The count, or `max` when there are at least that many.
 */
export function countGridStarts(
  { from, interval, timezone, to }: Omit<GridSearch, "duration">,
  max: number
): number {
  return gridStarts(from, to, interval, timezone).take(max).toArray().length;
}

/**
 * The issue of a search over ADR 019's budget.
 *
 * @returns One issue at `["to"]`, saying it covers `gridTimes`.
 */
function overGridLimit(gridTimes: string): CheckIssue {
  return {
    message: `Search covers ${gridTimes} Grid times; the limit is ${MAX_GRID_TIMES.toLocaleString("en-US")}. Split it into smaller ranges.`,
    path: ["to"],
  };
}

/**
 * Whether the caller chooses each start's duration, rather than fixing one.
 *
 * @returns True for a function, false for a number.
 */
function isChosen(
  duration: SlotDuration
): duration is Exclude<SlotDuration, number> {
  return typeof duration === "function";
}

/**
 * A whole number of minutes from 1 to ADR 019's limit.
 *
 * @returns One issue at `["duration"]` when `minutes` isn't, else none.
 */
function checkDuration(minutes: number): CheckIssue[] {
  const issues = checkPositiveInteger(minutes, ["duration"]);

  return issues.length === 0 && minutes > MAX_DURATION_MINUTES
    ? [
        {
          message: `duration is ${minutes} minutes; the limit is ${MAX_DURATION_MINUTES} (31 days).`,
          path: ["duration"],
        },
      ]
    : issues;
}

/**
 * The search params' issues: whole-minute `duration` and `interval`, an IANA `timezone`, `from < to`,
 * all within ADR 019's limits. The Grid isn't walked and a `duration` function is never called here:
 * `searchCandidates` checks the Grid times there really are, and what the function returns.
 * Internal; the Framework checks these before any Adapter call.
 *
 * @returns The issues, empty when the search is valid.
 */
export function checkSearch({
  duration,
  from,
  interval,
  timezone,
  to,
}: GridSearch): CheckIssue[] {
  const intervalIssues = checkPositiveInteger(interval, ["interval"]);

  const rangeIssues = [
    ...checkInstant(from, ["from"]),
    ...checkInstant(to, ["to"]),
  ];

  if (rangeIssues.length === 0 && Temporal.Instant.compare(from, to) >= 0) {
    rangeIssues.push({
      message: `to (${to.toString()}) must be after from (${from.toString()}).`,
      path: ["to"],
    });
  }

  const gridTimes =
    intervalIssues.length === 0 && rangeIssues.length === 0
      ? gridTimeCount({ from, interval, to })
      : 0;

  return [
    ...(isChosen(duration) ? [] : checkDuration(duration)),
    ...intervalIssues,
    ...checkTimeZone(timezone, ["timezone"]),
    ...rangeIssues,
    ...(gridTimes > MAX_GRID_TIMES
      ? [overGridLimit(gridTimes.toLocaleString("en-US"))]
      : []),
  ];
}

/**
 * Checks a search, then lists its Grid times, each with its duration: every one is chosen here, before any read. Internal.
 *
 * @returns The candidates, or `InvalidParams`: `checkSearch`'s issues, or one for the first start past the limit, given a bad duration or whose slot ends after year 9999.
 */
export function searchCandidates(
  search: GridSearch
): Result<Candidates, InvalidParams> {
  const { duration, from, interval, timezone, to } = search;
  const issues = checkSearch(search);
  const ranges: MsRange[] = [];
  let longest = isChosen(duration) ? 0 : duration;

  if (issues.length === 0) {
    for (const startMs of gridStarts(from, to, interval, timezone)) {
      // `checkSearch` only estimates the count. Stop before choosing a duration past the limit.
      if (ranges.length === MAX_GRID_TIMES) {
        issues.push(
          overGridLimit(
            `at least ${(MAX_GRID_TIMES + 1).toLocaleString("en-US")}`
          )
        );

        break;
      }

      // A fixed duration is every start's.
      let minutes = longest;

      if (isChosen(duration)) {
        const start = zoned(startMs, timezone);
        minutes = duration(start);

        const [issue] = checkDuration(minutes);

        if (issue !== undefined) {
          issues.push({
            message: `At ${start.toString()}: ${issue.message}`,
            path: issue.path,
          });

          break;
        }

        longest = Math.max(longest, minutes);
      }

      const endMs = startMs + minutes * 60_000;

      // `book` would refuse this slot. Fail rather than leave it out: nothing is truncated (ADR 019).
      if (endMs >= latestMs) {
        const end = Temporal.Instant.fromEpochMilliseconds(endMs);

        issues.push({
          message: `At ${zoned(startMs, timezone).toString()}: the slot's end (${end.toString()}) is outside the supported years 0001–9999.`,
          path: ["duration"],
        });

        break;
      }

      ranges.push({ endMs, startMs });
    }
  }

  return checked(issues, () => ({ longest, ranges }));
}

/**
 * The Grid starts whose slot overlaps no blocking Booking and fits availability.
 * With `relax: ["availability"]`, slots outside it are kept and marked `waived`.
 *
 * @returns The free Slots in start order, or `InvalidParams` when a rule, Booking or search param is malformed.
 */
export function findFreeSlots<
  const R extends readonly CorePolicy[] = [],
  Id extends string = string,
>(
  params: FindFreeSlotsParams<R, Id>
): Result<Slot<CoreViolations[R[number]]>[], InvalidParams> {
  const candidates = searchCandidates(params);

  const issues = [
    ...(candidates.ok ? [] : candidates.error.issues),
    ...checkResourceInputs(params),
  ];

  // SAFETY: an availability violation is only added when R contains "availability".
  return checked(
    issues,
    () =>
      findFreeSlotsUnchecked(
        params,
        candidates.ok ? candidates.value.ranges : []
      ) as Slot<CoreViolations[R[number]]>[]
  );
}
