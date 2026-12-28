import { Clock, Effect } from "effect";

import type { FieldValues, ResourceIdOf } from "../adapter/records.js";
import { checkBookings } from "../core/checks.js";
import { freeRanges, searchCandidates } from "../core/find-free-slots.js";
import { checked } from "../core/result.js";
import type { InvalidParams } from "../core/result.js";
import type { BookingId, SlotDuration } from "../core/types.js";
import type { AnySchema, Fields } from "../schema/define-schema.js";
import { fieldPatch, floorMs } from "./booking.js";
import type { FieldsPatch, FieldValue } from "./booking.js";
import { AdapterError } from "./errors.js";
import type { BookingNotFound, PolicyLoadError } from "./errors.js";
import type { Form, Run } from "./forms.js";
import { occupants } from "./occupancy.js";
import {
  applicable,
  checkRequiredFields,
  judge,
  loadPolicies,
  parseRelax,
} from "./policy-pass.js";
import type { UnparsedRelax } from "./policy-pass.js";
import type { RelaxedNames, Violation } from "./policy.js";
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

/** `findSlots`'s params when the Policies on its Action report `W`. */
type SearchParams<S extends AnySchema, X> = Omit<
  FindSlotsParams<S>,
  "excludeBookingId"
> & {
  /** Skip these Policies: slots that break only these are listed, tagged in `waived`. */
  readonly relax?: X;
};

/** The values of the Developer Fields `K` of `S`. */
type ValuesOf<S extends AnySchema, K> = Readonly<
  Pick<FieldValues<S["booking"]["fields"]>, K & keyof S["booking"]["fields"]>
>;

/** What a search for a new Booking adds when `book`'s Policies require the Developer Fields `K`: all of them. Optional when `K` is `string`, for Policies whose own are no longer known. */
export type NewSearchFields<S extends AnySchema, K> = [K] extends [never]
  ? unknown
  : string extends K
    ? MoveSearchFields<S, keyof S["booking"]["fields"]>
    : {
        /** The new Booking's values of the Developer Fields the Policies on `book` require; the same for every slot. */
        readonly fields: ValuesOf<S, K>;
      };

/** What a search with `excludeBookingId` adds when `reschedule`'s Policies require the Developer Fields `K`: a patch of them. */
export type MoveSearchFields<S extends AnySchema, K> = [K] extends [never]
  ? unknown
  : {
      /** Proposed values of the Developer Fields the Policies on `reschedule` require; the ones left out are the Booking's own. Never stored. */
      readonly fields?: Partial<
        ValuesOf<S, string extends K ? keyof S["booking"]["fields"] : K>
      >;
    };

/** `fields` as a search receives it: typed for callers by the Action, unparsed here, since plain-JS callers get past the types. */
export interface UnparsedFields {
  readonly fields?: unknown;
}

/** The slots a search relaxing `X` returns, over Violations `W`. */
type Slots<S extends AnySchema, W, X> = readonly Slot<
  S,
  Extract<W, { readonly policy: RelaxedNames<X> }>
>[];

/** `findSlots` in form `F`: `book`'s Policies (`B`, failing to load with `LB`) without `excludeBookingId`, `reschedule`'s (`Rs`, `LRs`) with it, so `relax`, `waived` and the load failures narrow by it, as does `fields`: `book`'s Policies require `BF`, `reschedule`'s `RsF`. */
export interface FindSlotsAction<
  F extends Form,
  S extends AnySchema,
  B extends Violation<string, unknown>,
  Rs extends Violation<string, unknown>,
  LB = never,
  LRs = never,
  BF = never,
  RsF = never,
> {
  <const X extends readonly B["policy"][] | undefined = undefined>(
    params: SearchParams<S, X> &
      NewSearchFields<S, BF> & { readonly excludeBookingId?: undefined }
  ): Run<F, Slots<S, B, X>, FindSlotsError | LB, never>;
  <const X extends readonly Rs["policy"][] | undefined = undefined>(
    params: SearchParams<S, X> &
      MoveSearchFields<S, RsF> & { readonly excludeBookingId: BookingId }
  ): Run<F, Slots<S, Rs, X>, FindSlotsError | LRs, never>;
}

/**
 * The Developer Field values in a search's `fields`, normalized as a write stores them; `undefined` ones dropped.
 *
 * @returns The values given, keyed by field name.
 */
export function searchFields(
  schema: AnySchema,
  { fields }: UnparsedFields
): Record<string, FieldValue> {
  // SAFETY: fieldPatch reads only the declared names, and checkRequiredFields checks the values a Policy will see.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- plain-JS callers get past the types.
  return fieldPatch(schema.booking.fields, { fields } as FieldsPatch<Fields>);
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
  params: FindSlotsParams<S> & UnparsedRelax & UnparsedFields
): Effect.Effect<
  readonly Slot<S, Violation<string, unknown>>[],
  FindSlotsError | PolicyLoadError
> {
  const { adapter } = ctx;
  const { duration, excludeBookingId, interval, resourceId, timezone } = params;

  return Effect.gen(function* findSlotsRun() {
    const from = floorMs(params.from);
    const to = floorMs(params.to);

    const target = excludeBookingId === undefined ? "book" : "reschedule";
    const policies = applicable(ctx, target);
    const relaxed = parseRelax(policies, target, params);

    const values = searchFields(ctx.schema, params);

    const fieldIssues = checkRequiredFields(
      ctx.schema,
      policies,
      values,
      target
    );

    const candidates = searchCandidates({
      duration,
      from,
      interval,
      timezone,
      to,
    });

    // Checked before any Adapter call (Invariant 5), and inside the Effect, so a throw in `duration` is a defect in both forms.
    if (!candidates.ok) {
      return yield* Effect.fail<InvalidParams>({
        _tag: "InvalidParams",
        issues: [
          ...candidates.error.issues,
          ...(relaxed.ok ? [] : relaxed.error.issues),
          ...fieldIssues,
        ],
      });
    }

    if (!relaxed.ok) {
      return yield* Effect.fail<InvalidParams>({
        _tag: "InvalidParams",
        issues: [...relaxed.error.issues, ...fieldIssues],
      });
    }

    const checkedFields = checked(fieldIssues, () => null);

    if (!checkedFields.ok) {
      return yield* Effect.fail(checkedFields.error);
    }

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
          { ...previous, ...values }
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
        relaxed.value ?? []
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
