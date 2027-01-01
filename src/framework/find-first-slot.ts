import { Effect } from "effect";

import type { ResourceIdOf } from "../adapter/records.js";
import type { AnySchema } from "../schema/define-schema.js";
import type { PolicyLoadError } from "./errors.js";
import { searchResources } from "./find-slots.js";
import type {
  FindSlotsError,
  SearchInput,
  SearchOptions,
  Slot,
} from "./find-slots.js";
import type { Violation } from "./policy.js";
import type { ActionContext } from "./scheduler-service.js";

/** Params of `findFirstSlot`: `findSlots`' search, over several Resources. */
export interface FindFirstSlotParams<S extends AnySchema> extends SearchInput {
  /** The Resources to search. A tie on start goes to the earlier one. Empty: `null`. */
  readonly resourceIds: readonly ResourceIdOf<S>[];
}

/**
 * The earliest free slot across Resources: `findSlots` on each, the soonest start wins, a tie to the Resource listed first.
 * The ADR 019 budget is summed across Resources. A `duration` function runs for each Resource, before that Resource's reads. Unlocked reads, no Hooks.
 *
 * @returns An Effect of the Slot, or `null` when none is free; it fails as `findSlots` does, and with `InvalidParams` before any Adapter call.
 */
export function findFirstSlot<S extends AnySchema, Tx>(
  ctx: ActionContext<S, Tx>,
  params: FindFirstSlotParams<S> & SearchOptions
): Effect.Effect<
  Slot<S, Violation<string, unknown>> | null,
  FindSlotsError | PolicyLoadError
> {
  return searchResources(
    ctx,
    params.resourceIds,
    params,
    "to",
    (slot) => slot
  ).pipe(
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
