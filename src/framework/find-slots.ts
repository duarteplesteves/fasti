import { Clock, Effect } from "effect";

import type { ResourceIdOf } from "../adapter/records.js";
import { MAX_GRID_TIMES, checkBookings, checkInstant } from "../core/checks.js";
import type { CheckIssue } from "../core/checks.js";
import type { MsRange } from "../core/exact-time.js";
import {
  checkSearch,
  countGridStarts,
  freeRanges,
  gridTimeCount,
  searchCandidates,
} from "../core/find-free-slots.js";
import type { GridSearch } from "../core/find-free-slots.js";
import { checked } from "../core/result.js";
import type { InvalidParams, Issue, Result } from "../core/result.js";
import type { BookingId, SlotDuration } from "../core/types.js";
import type { AnySchema, Fields } from "../schema/define-schema.js";
import { fieldPatch, floorMs } from "./booking.js";
import type { FieldsPatch } from "./booking.js";
import type { EffectReads } from "./effect-adapter.js";
import { AdapterError } from "./errors.js";
import type { BookingNotFound, PolicyLoadError } from "./errors.js";
import { getBooking } from "./get-booking.js";
import { occupants } from "./occupancy.js";
import { fieldKinds, parsePolicyFields } from "./policy-fields.js";
import type { ResolveFields } from "./policy-fields.js";
import { applicable, judge, loadPolicies, parseRelax } from "./policy-pass.js";
import type { RunnablePolicy, UnparsedRelax } from "./policy-pass.js";
import type { Violation } from "./policy.js";
import type { ActionContext } from "./scheduler-service.js";

/** Per call, so the load on a connection pool doesn't grow with the number of Resources. Not a cap on queries: each Resource's own reads still run at once. */
const MAX_CONCURRENT_RESOURCES = 8;

/** What every search takes, whichever Resources it looks at: free slots starting in `[from, to)`. */
export interface SearchInput {
  /** Inclusive start of the range slots may start in. */
  readonly from: Temporal.Instant;
  /** Exclusive end of the range slots may start in; a slot's end may pass it. */
  readonly to: Temporal.Instant;
  /**
   * Slot length in whole minutes, or a function choosing it for each Grid start, zoned in `timezone`.
   * It must be pure: it runs before any read. A start whose length doesn't fit has no slot; no shorter one is tried.
   */
  readonly duration: SlotDuration;
  /** Grid step in whole minutes, counted from local midnight in `timezone`. */
  readonly interval: number;
  /** IANA timezone that anchors the grid; slots are zoned in it. */
  readonly timezone: string;
  /** The slots this Booking could be rescheduled to: it leaves the conflict check, and the `reschedule` Policies run instead of `book`'s. */
  readonly excludeBookingId?: BookingId;
}

/** Exactly one of `resourceId` and `resourceIds`. */
export type ResourceSelection<S extends AnySchema> =
  | {
      /** The Resource to search, typed by the schema's `idType`. */
      readonly resourceId: ResourceIdOf<S>;
      readonly resourceIds?: never;
    }
  | {
      /** The Resources to search. A tie on start goes to the earlier one; one listed twice is searched, and its slots listed, twice. Empty: no slots. */
      readonly resourceIds: readonly ResourceIdOf<S>[];
      readonly resourceId?: never;
    };

/** Params of `findSlots`: free slots on one Resource, or on each of several, starting in `[from, to)`. */
export type FindSlotsParams<S extends AnySchema> = SearchInput &
  ResourceSelection<S>;

/** A free slot from `findSlots`, with the caller's typed Resource id; `W` is the Violations of the Policies `relax` named. */
export interface Slot<S extends AnySchema, W = never> {
  readonly start: Temporal.ZonedDateTime;
  readonly end: Temporal.ZonedDateTime;
  readonly resourceId: ResourceIdOf<S>;
  /** The relaxed Policies this slot breaks; empty without `relax`. */
  readonly waived: readonly W[];
}

/** Every way `findSlots` can fail. `BookingNotFound`: `excludeBookingId` names no Booking. */
export type FindSlotsError = InvalidParams | BookingNotFound | AdapterError;

/** The same field patch as a move, with required keys enforced by the installed Policies. */
export type SearchOptions = UnparsedRelax & FieldsPatch<Fields>;

/** A free range that breaks no unrelaxed Policy: a `Slot` not zoned yet, without its Resource. */
export interface Accepted {
  readonly start: Temporal.Instant;
  readonly end: Temporal.Instant;
  readonly waived: readonly Violation<string, unknown>[];
}

/** One Resource's free ranges in start order, for a selector to judge. */
export interface FreeSearch {
  readonly free: readonly MsRange[];
  /** Whether any Policy applies. Then a selector must judge every range: a Policy's `check` runs for each candidate, and a throw in it is a defect. */
  readonly policed: boolean;
  /** The validated timezone to zone Slots in. */
  readonly timezone: string;
  /** Check every Policy on a range; `null` when it breaks an unrelaxed one. */
  readonly accept: (range: MsRange) => Accepted | null;
}

interface PreparedSearch<S extends AnySchema> {
  readonly grid: GridSearch;
  readonly policyInputs: Result<SearchPolicies<S>, InvalidParams>;
  readonly excludeBookingId: BookingId | undefined;
}

interface SearchPolicies<S extends AnySchema> {
  readonly policies: readonly RunnablePolicy<S>[];
  readonly relax: readonly string[];
  readonly resolveFields: ResolveFields;
}

function parseSearchPolicies<S extends AnySchema, Tx>(
  ctx: ActionContext<S, Tx>,
  target: "book" | "reschedule",
  params: SearchOptions
): Result<SearchPolicies<S>, InvalidParams> {
  const policies = applicable(ctx, target);
  const relaxed = parseRelax(policies, target, params);

  const values = fieldPatch(ctx.schema.booking.fields, params);

  const fields = parsePolicyFields(ctx.schema, policies, values, target);

  if (!relaxed.ok) {
    return {
      ok: false,
      error: {
        _tag: "InvalidParams",
        issues: [
          ...relaxed.error.issues,
          ...(fields.ok ? [] : fields.error.issues),
        ],
      },
    };
  }

  if (!fields.ok) {
    return fields;
  }

  return {
    ok: true,
    value: {
      policies,
      relax: relaxed.value ?? [],
      resolveFields: fields.value,
    },
  };
}

/**
 * Snapshot common inputs once; only Grid walking, reads and Policy execution depend on the Resource.
 *
 * @returns The Grid and Policy inputs shared by all Resources in this search.
 */
function prepareSearch<S extends AnySchema, Tx>(
  ctx: ActionContext<S, Tx>,
  params: SearchInput & SearchOptions
): PreparedSearch<S> {
  const { duration, excludeBookingId, interval, timezone } = params;
  const target = excludeBookingId === undefined ? "book" : "reschedule";

  return {
    excludeBookingId,
    grid: {
      duration,
      from: floorMs(params.from),
      interval,
      timezone,
      to: floorMs(params.to),
    },
    policyInputs: parseSearchPolicies(ctx, target, params),
  };
}

/**
 * Zone an accepted range.
 *
 * @returns The Slot, in the search's timezone.
 */
export function zoneSlot<S extends AnySchema>(
  { end, start, waived }: Accepted,
  resourceId: ResourceIdOf<S>,
  timezone: string
): Slot<S, Violation<string, unknown>> {
  return {
    end: end.toZonedDateTimeISO(timezone),
    resourceId,
    start: start.toZonedDateTimeISO(timezone),
    waived,
  };
}

/** Run one Resource's duration selector before any reads, inside the Effect so a throw is a defect. `select` judges its free ranges and picks what to return. */
function searchResource<S extends AnySchema, Tx, Selected>(
  ctx: ActionContext<S, Tx>,
  reads: EffectReads<S>,
  resourceId: ResourceIdOf<S>,
  { grid, policyInputs, excludeBookingId }: PreparedSearch<S>,
  select: (search: FreeSearch, resourceId: ResourceIdOf<S>) => Selected
): Effect.Effect<Selected, FindSlotsError | PolicyLoadError> {
  const { from, to } = grid;

  return Effect.gen(function* findSlotsRun() {
    const candidates = searchCandidates(grid);

    if (!candidates.ok) {
      return yield* Effect.fail<InvalidParams>({
        _tag: "InvalidParams",
        issues: [
          ...candidates.error.issues,
          ...(policyInputs.ok ? [] : policyInputs.error.issues),
        ],
      });
    }

    if (!policyInputs.ok) {
      return yield* Effect.fail(policyInputs.error);
    }

    const { policies, relax, resolveFields } = policyInputs.value;
    const { longest, ranges } = candidates.value;

    const previous =
      excludeBookingId === undefined
        ? null
        : yield* getBooking(ctx, { id: excludeBookingId });

    const now = Temporal.Instant.fromEpochMilliseconds(
      yield* Clock.currentTimeMillis
    );

    // A slot starting before `to` can run to `to + longest`. `to` is before year 10000 and `longest` at most 31 days (ADR 019), so this can't throw.
    const range = { from, to: to.add({ minutes: longest }) };

    // Unlocked, so the reads needn't share a connection: they run at once, each Policy's `load` still in turn.
    const [{ bookings }, loaded] = yield* Effect.all(
      [
        occupants(
          ctx,
          reads,
          "booking",
          resourceId,
          range,
          excludeBookingId ?? null,
          "unbounded"
        ),
        loadPolicies(
          reads,
          policies,
          { ...range, now, resourceId },
          resolveFields,
          previous
        ),
      ],
      { concurrency: "unbounded" }
    );

    // Stored data the Core finds invalid is the Adapter's (Invariant 6).
    const free = checked(checkBookings(bookings, String(resourceId)), () =>
      freeRanges(ranges, bookings)
    );

    if (!free.ok) {
      return yield* Effect.fail(new AdapterError(free.error));
    }

    return select(
      {
        accept: ({ endMs, startMs }) => {
          const start = Temporal.Instant.fromEpochMilliseconds(startMs);
          const end = Temporal.Instant.fromEpochMilliseconds(endMs);
          const span = { end, resourceId, start };

          const { violations, waived } = judge(
            loaded,
            previous === null
              ? { ...span, action: "book", now }
              : { ...span, action: "reschedule", now, previous },
            relax
          );

          return violations.length > 0 ? null : { end, start, waived };
        },
        free: free.value,
        policed: policies.length > 0,
        timezone: grid.timezone,
      },
      resourceId
    );
  });
}

/** Where a range over the budget on its own is reported: `findFirstSlot` keeps Core's `to`. */
type OverRangePath = "to" | "resourceIds";

/**
 * ADR 019's budget over all Resources, for a range and interval `checkSearch` passed: first by its span, then by the Grid times there really are.
 *
 * @returns One issue at `["resourceIds"]` when it's over, else none.
 */
function checkSharedBudget(
  resources: number,
  search: Omit<GridSearch, "duration">,
  overRangePath: OverRangePath
): CheckIssue[] {
  function over(perResource: number, bound: "" | "at least "): CheckIssue[] {
    const gridTimes = resources * perResource;

    return gridTimes > MAX_GRID_TIMES
      ? [
          {
            message: `Search covers ${resources.toLocaleString("en-US")} ${resources === 1 ? "Resource" : "Resources"} × ${bound}${perResource.toLocaleString("en-US")} Grid times = ${bound}${gridTimes.toLocaleString("en-US")}; the limit is ${MAX_GRID_TIMES.toLocaleString("en-US")}. Split it into smaller ranges${perResource > MAX_GRID_TIMES ? "" : " or fewer Resources"}.`,
            path: ["resourceIds"],
          },
        ]
      : [];
  }

  const estimated = over(gridTimeCount(search), "");

  // One Resource shares nothing: with `to`, `searchCandidates` checks its Grid as it walks it.
  if (
    estimated.length > 0 ||
    resources === 0 ||
    (resources === 1 && overRangePath === "to")
  ) {
    return estimated;
  }

  // The fewest Grid times each that go over.
  const tooMany = Math.floor(MAX_GRID_TIMES / resources) + 1;

  return over(countGridStarts(search, tooMany), "at least ");
}

/**
 * Everything wrong with a search over several Resources, before any duration or read; the budget's issue comes last.
 *
 * @returns The issues, empty when the search is valid.
 */
function checkPreflight<S extends AnySchema>(
  resources: number,
  { grid, policyInputs }: PreparedSearch<S>,
  overRangePath: OverRangePath
): Issue[] {
  const issues = checkSearch(grid);

  // Core estimates only a valid range and interval, so then its one issue at `to` is the budget's.
  const rangeIsOver =
    gridTimeCount(grid) > MAX_GRID_TIMES &&
    checkInstant(grid.to, ["to"]).length === 0 &&
    issues.every(({ path }) => path[0] !== "from" && path[0] !== "interval");

  const relabel =
    rangeIsOver && overRangePath === "resourceIds" && resources > 0;

  return [
    ...(relabel ? issues.filter(({ path }) => path[0] !== "to") : issues),
    ...(policyInputs.ok ? [] : policyInputs.error.issues),
    ...(relabel || issues.length === 0
      ? checkSharedBudget(resources, grid, overRangePath)
      : []),
  ];
}

/**
 * Search several Resources, at most `MAX_CONCURRENT_RESOURCES` at a time, once their summed budget is checked.
 *
 * @typeParam Selected - What `select` returns for one Resource. The type of `select` is inline, not an alias shared with `searchResource`: an alias exceeds the type-check budget.
 * @returns An Effect of what `select` returned for each Resource, in the order of `resourceIds`; it fails with the first Resource's failure, and with `InvalidParams` before any Adapter call.
 */
export function searchResources<S extends AnySchema, Tx, Selected>(
  ctx: ActionContext<S, Tx>,
  requestedIds: readonly ResourceIdOf<S>[],
  params: SearchInput & SearchOptions,
  overRangePath: OverRangePath,
  select: (search: FreeSearch, resourceId: ResourceIdOf<S>) => Selected
): Effect.Effect<readonly Selected[], FindSlotsError | PolicyLoadError> {
  // The caller can change its array between preflight and running the Effect.
  const resourceIds = [...requestedIds];
  const search = prepareSearch(ctx, params);

  const valid = checked(
    checkPreflight(resourceIds.length, search, overRangePath),
    () => null
  );

  if (!valid.ok) {
    return Effect.fail(valid.error);
  }

  // Suspended, so each run of the search has reads of its own. One Resource has nothing to group.
  return Effect.suspend(() => {
    const reads =
      resourceIds.length > 1 ? ctx.adapter.searchReads() : ctx.adapter;

    return Effect.forEach(
      resourceIds,
      (resourceId) => searchResource(ctx, reads, resourceId, search, select),
      { concurrency: MAX_CONCURRENT_RESOURCES }
    );
  });
}

/**
 * Exactly one of the two keys, holding ids of the schema's `idType`. Told by which key is there, so an untyped caller's empty value isn't taken for the other form.
 *
 * @returns The issues, one per bad id; empty when the selection is valid.
 */
function checkSelection<S extends AnySchema>(
  schema: S,
  params: ResourceSelection<S>
): CheckIssue[] {
  const several = "resourceIds" in params;

  if (several === "resourceId" in params) {
    return [
      {
        message: `Pass exactly one of resourceId and resourceIds, got ${several ? "both" : "neither"}.`,
        path: ["resourceIds"],
      },
    ];
  }

  const ids: readonly ResourceIdOf<S>[] = params.resourceIds ?? [
    params.resourceId,
  ];

  if (several && !Array.isArray(params.resourceIds)) {
    return [
      { message: "resourceIds must be an array.", path: ["resourceIds"] },
    ];
  }

  const kind = fieldKinds[schema.resource.idType.kind];

  // The spread fills an untyped caller's holes, which `flatMap` would skip.
  return [...ids].flatMap((id, i) =>
    kind.is(id)
      ? []
      : [
          {
            message: `A Resource id must be ${kind.name}.`,
            path: several ? ["resourceIds", i] : ["resourceId"],
          },
        ]
  );
}

/**
 * Judge every free range of one Resource. `keep` maps each accepted one and its start.
 *
 * @returns What `keep` made of them, in start order.
 */
function listAccepted<Kept>(
  { accept, free }: FreeSearch,
  keep: (accepted: Accepted, startMs: number) => Kept
): readonly Kept[] {
  return free.flatMap((range) => {
    const accepted = accept(range);

    return accepted === null ? [] : [keep(accepted, range.startMs)];
  });
}

/**
 * Free slots on a Resource, or on each of `resourceIds`: the Grid slots no blocking Booking or Block overlaps, judged by the same Policies as `book`, or `reschedule` with `excludeBookingId` (Invariant 5 of ADR 014's spec).
 * A slot breaking an unrelaxed Policy is hidden. Unlocked reads; each `load` runs once, over `[from, to + duration)`, with the longest `duration` chosen.
 * Every `duration` is chosen before that Resource's reads; a throw in the function is a defect.
 * With `resourceIds`, the ADR 019 budget is summed across them, and one Resource's failure fails the search.
 *
 * @returns An Effect of the visible Slots in start order, a tie to the Resource listed first, each with its waived Violations; it fails with `InvalidParams`, `BookingNotFound` (for an unknown `excludeBookingId`) or `AdapterError`.
 */
export function findSlots<S extends AnySchema, Tx>(
  ctx: ActionContext<S, Tx>,
  params: FindSlotsParams<S> & SearchOptions
): Effect.Effect<
  readonly Slot<S, Violation<string, unknown>>[],
  FindSlotsError | PolicyLoadError
> {
  return Effect.suspend(() => {
    const [bad, ...others] = checkSelection(ctx.schema, params);

    if (bad !== undefined) {
      // How many Resources was meant is unknown, so the rest is checked as for one.
      const rest = checkPreflight(
        1,
        prepareSearch(ctx, params),
        "resourceIds" in params ? "resourceIds" : "to"
      );

      return Effect.fail<InvalidParams>({
        _tag: "InvalidParams",
        issues: [bad, ...others, ...rest],
      });
    }

    if (params.resourceIds === undefined) {
      // Not `searchResources`: this reports a bad chosen duration together with the Policy inputs' issues.
      return searchResource(
        ctx,
        ctx.adapter,
        params.resourceId,
        prepareSearch(ctx, params),
        (search, resourceId) =>
          listAccepted(search, (accepted) =>
            zoneSlot<S>(accepted, resourceId, search.timezone)
          )
      );
    }

    return searchResources(
      ctx,
      params.resourceIds,
      params,
      "resourceIds",
      // Comparing these numbers is far cheaper than comparing ZonedDateTimes.
      (search, resourceId) =>
        listAccepted(search, (accepted, startMs) => ({
          slot: zoneSlot<S>(accepted, resourceId, search.timezone),
          startMs,
        }))
    ).pipe(
      // `flat` keeps the Resources' order and the sort is stable: a tie keeps the Resource listed first.
      Effect.map((lists) =>
        lists
          .flat()
          .toSorted((x, y) => x.startMs - y.startMs)
          .map(({ slot }) => slot)
      )
    );
  });
}
