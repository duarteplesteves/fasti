import { Effect } from "effect";

import type { ResourceIdOf } from "../adapter/records.js";
import { MAX_GRID_TIMES } from "../core/checks.js";
import type { CheckIssue } from "../core/checks.js";
import {
  checkSearch,
  countGridStarts,
  gridTimeCount,
} from "../core/find-free-slots.js";
import type { GridSearch } from "../core/find-free-slots.js";
import { checked } from "../core/result.js";
import type { BookingId } from "../core/types.js";
import type { AnySchema } from "../schema/define-schema.js";
import { floorMs } from "./booking.js";
import type { PolicyLoadError } from "./errors.js";
import { findSlots, searchFields } from "./find-slots.js";
import type {
  FindSlotsError,
  FindSlotsParams,
  MoveSearchFields,
  NewSearchFields,
  Slot,
  UnparsedFields,
} from "./find-slots.js";
import type { Form, Run } from "./forms.js";
import { parsePolicyFields } from "./policy-fields.js";
import { applicable, parseRelax } from "./policy-pass.js";
import type { UnparsedRelax } from "./policy-pass.js";
import type { RelaxedNames, Violation } from "./policy.js";
import type { ActionContext } from "./scheduler-service.js";

/** Per call, so the load on a connection pool doesn't grow with the number of Resources. Not a cap on queries: each Resource's own reads still run at once. */
const MAX_CONCURRENT_RESOURCES = 8;

/** Params of `findFirstSlot`: `findSlots`' search, over several Resources. */
export interface FindFirstSlotParams<S extends AnySchema> extends Omit<
  FindSlotsParams<S>,
  "resourceId"
> {
  /** The Resources to search. A tie on start goes to the earlier one. Empty: `null`. */
  readonly resourceIds: readonly ResourceIdOf<S>[];
}

/** `findFirstSlot`'s params when the Policies on its Action report `W`. */
type FirstSearchParams<S extends AnySchema, X> = Omit<
  FindFirstSlotParams<S>,
  "excludeBookingId"
> & {
  /** Skip these Policies: slots that break only these count, tagged in `waived`. */
  readonly relax?: X;
};

/** The slot a search relaxing `X` returns, over Violations `W`; `null` when no Resource is free. */
type FirstSlot<S extends AnySchema, W, X> = Slot<
  S,
  Extract<W, { readonly policy: RelaxedNames<X> }>
> | null;

/** `findFirstSlot` in form `F`: `relax`, `waived`, the load failures (`LB`, `LRs`) and `fields` (`BF`, `RsF`) narrow by `excludeBookingId`, as `findSlots`' do. */
export interface FindFirstSlotAction<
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
    params: FirstSearchParams<S, X> &
      NewSearchFields<S, BF> & { readonly excludeBookingId?: undefined }
  ): Run<F, FirstSlot<S, B, X>, FindSlotsError | LB, never>;
  <const X extends readonly Rs["policy"][] | undefined = undefined>(
    params: FirstSearchParams<S, X> &
      MoveSearchFields<S, RsF> & { readonly excludeBookingId: BookingId }
  ): Run<F, FirstSlot<S, Rs, X>, FindSlotsError | LRs, never>;
}

/**
 * ADR 019's budget over all Resources, for a search `checkSearch` passed: first by its span, then by the Grid times there really are.
 *
 * @returns One issue at `["resourceIds"]` when it's over, else none.
 */
function checkSharedBudget(
  resources: number,
  search: Omit<GridSearch, "duration">
): CheckIssue[] {
  function over(perResource: number, bound: "" | "at least "): CheckIssue[] {
    const gridTimes = resources * perResource;

    return gridTimes > MAX_GRID_TIMES
      ? [
          {
            message: `Search covers ${resources.toLocaleString("en-US")} Resources × ${bound}${perResource.toLocaleString("en-US")} Grid times = ${bound}${gridTimes.toLocaleString("en-US")}; the limit is ${MAX_GRID_TIMES.toLocaleString("en-US")}. Split it into smaller ranges or fewer Resources.`,
            path: ["resourceIds"],
          },
        ]
      : [];
  }

  const estimated = over(gridTimeCount(search), "");

  // One Resource shares nothing: `findSlots` checks its Grid as it walks it.
  if (estimated.length > 0 || resources === 1) {
    return estimated;
  }

  // The fewest Grid times each that go over.
  const tooMany = Math.floor(MAX_GRID_TIMES / resources) + 1;

  return over(countGridStarts(search, tooMany), "at least ");
}

/**
 * The earliest free slot across Resources: `findSlots` on each, the soonest start wins, a tie to the Resource listed first.
 * The ADR 019 budget is summed across Resources. A `duration` function runs for each Resource, before that Resource's reads. Unlocked reads, no Hooks.
 *
 * @returns An Effect of the Slot, or `null` when none is free; it fails as `findSlots` does, and with `InvalidParams` before any Adapter call.
 */
export function findFirstSlot<S extends AnySchema, Tx>(
  ctx: ActionContext<S, Tx>,
  params: FindFirstSlotParams<S> & UnparsedRelax & UnparsedFields
): Effect.Effect<
  Slot<S, Violation<string, unknown>> | null,
  FindSlotsError | PolicyLoadError
> {
  const { resourceIds, ...search } = params;

  if (resourceIds.length === 0) {
    return Effect.succeed(null);
  }

  const from = floorMs(search.from);
  const to = floorMs(search.to);
  const target = search.excludeBookingId === undefined ? "book" : "reschedule";
  const policies = applicable(ctx, target);
  const relaxed = parseRelax(policies, target, params);
  // Read once, so every Resource is searched with the same values.
  const fields = searchFields(ctx.schema, params);
  const parsed = parsePolicyFields(ctx.schema, policies, fields, target);
  const searchIssues = checkSearch({ ...search, from, to });

  // Every issue, the summed budget's too, before any Adapter call (Invariant 5); each findSlots then rechecks its own, as it walks the Grid, and what a `duration` function returns.
  const valid = checked(
    [
      ...searchIssues,
      ...(relaxed.ok ? [] : relaxed.error.issues),
      ...(parsed.ok ? [] : parsed.error.issues),
      ...(searchIssues.length === 0
        ? checkSharedBudget(resourceIds.length, { ...search, from, to })
        : []),
    ],
    () => null
  );

  if (!valid.ok) {
    return Effect.fail(valid.error);
  }

  const runs = resourceIds.map((resourceId) =>
    findSlots(ctx, { ...params, fields, resourceId })
  );

  return Effect.all(runs, { concurrency: MAX_CONCURRENT_RESOURCES }).pipe(
    // Each list is in start order, and toSorted is stable: a tie keeps the Resource listed first.
    Effect.map(
      (lists) =>
        lists
          .flatMap((slots) => slots.slice(0, 1))
          .toSorted((x, y) =>
            Temporal.ZonedDateTime.compare(x.start, y.start)
          )[0] ?? null
    )
  );
}
