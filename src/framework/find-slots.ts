import { Clock, Effect } from "effect";

import type { ResourceIdOf } from "../adapter/records.js";
import { checkBookings } from "../core/checks.js";
import { freeRanges, searchCandidates } from "../core/find-free-slots.js";
import type { GridSearch } from "../core/find-free-slots.js";
import { checked } from "../core/result.js";
import type { InvalidParams, Result } from "../core/result.js";
import type { BookingId, SlotDuration } from "../core/types.js";
import type { AnySchema, Fields } from "../schema/define-schema.js";
import { fieldPatch, floorMs } from "./booking.js";
import type { FieldsPatch } from "./booking.js";
import { AdapterError } from "./errors.js";
import type { BookingNotFound, PolicyLoadError } from "./errors.js";
import { occupants } from "./occupancy.js";
import { parsePolicyFields } from "./policy-fields.js";
import type { ResolveFields } from "./policy-fields.js";
import { applicable, judge, loadPolicies, parseRelax } from "./policy-pass.js";
import type { RunnablePolicy, UnparsedRelax } from "./policy-pass.js";
import type { Violation } from "./policy.js";
import type { ActionContext } from "./scheduler-service.js";

/** Params of `findSlots`: free slots on one Resource, starting in `[from, to)`. */
export interface FindSlotsParams<S extends AnySchema> {
  /** The Resource to search, typed by the schema's `idType`. */
  readonly resourceId: ResourceIdOf<S>;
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
export function prepareSearch<S extends AnySchema, Tx>(
  ctx: ActionContext<S, Tx>,
  params: Omit<FindSlotsParams<S>, "resourceId"> & SearchOptions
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

/** Run one Resource's duration selector before any reads, inside the Effect so a throw is a defect. */
export function searchResource<S extends AnySchema, Tx>(
  ctx: ActionContext<S, Tx>,
  resourceId: ResourceIdOf<S>,
  { grid, policyInputs, excludeBookingId }: PreparedSearch<S>
): Effect.Effect<
  readonly Slot<S, Violation<string, unknown>>[],
  FindSlotsError | PolicyLoadError
> {
  const { adapter } = ctx;
  const { from, to, timezone } = grid;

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
        : yield* adapter.getBooking(excludeBookingId);

    if (excludeBookingId !== undefined && previous === null) {
      return yield* Effect.fail<BookingNotFound>({
        _tag: "BookingNotFound",
        id: excludeBookingId,
      });
    }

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
          adapter,
          "booking",
          resourceId,
          range,
          excludeBookingId ?? null,
          "unbounded"
        ),
        loadPolicies(
          adapter,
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

    return free.value.flatMap(({ endMs, startMs }) => {
      const start = Temporal.Instant.fromEpochMilliseconds(startMs);
      const end = Temporal.Instant.fromEpochMilliseconds(endMs);

      const span = {
        end,
        resourceId,
        start,
      };

      const { violations, waived } = judge(
        loaded,
        previous === null
          ? { ...span, action: "book", now }
          : { ...span, action: "reschedule", now, previous },
        relax
      );

      return violations.length > 0
        ? []
        : [
            {
              end: end.toZonedDateTimeISO(timezone),
              resourceId,
              start: start.toZonedDateTimeISO(timezone),
              waived,
            },
          ];
    });
  });
}

/**
 * Free slots on a Resource: the Grid slots no blocking Booking or Block overlaps, judged by the same Policies as `book`, or `reschedule` with `excludeBookingId` (Invariant 5 of ADR 014's spec).
 * A slot breaking an unrelaxed Policy is hidden. Unlocked reads; each `load` runs once, over `[from, to + duration)`, with the longest `duration` chosen.
 * Every `duration` is chosen before any read; a throw in the function is a defect.
 *
 * @returns An Effect of the visible Slots in start order, each with its waived Violations; it fails with `InvalidParams`, `BookingNotFound` (for an unknown `excludeBookingId`) or `AdapterError`.
 */
export function findSlots<S extends AnySchema, Tx>(
  ctx: ActionContext<S, Tx>,
  params: FindSlotsParams<S> & SearchOptions
): Effect.Effect<
  readonly Slot<S, Violation<string, unknown>>[],
  FindSlotsError | PolicyLoadError
> {
  return Effect.suspend(() =>
    searchResource(ctx, params.resourceId, prepareSearch(ctx, params))
  );
}
