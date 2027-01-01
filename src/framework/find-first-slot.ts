import { Effect } from "effect";

import type { ResourceIdOf } from "../adapter/records.js";
import type { AnySchema } from "../schema/define-schema.js";
import type { PolicyLoadError } from "./errors.js";
import { searchResources, zoneSlot } from "./find-slots.js";
import type {
  Accepted,
  FindSlotsError,
  FreeSearch,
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
 * Keep one Resource's first accepted range. When Policies apply, every range is still judged; without any, the first free one is accepted.
 *
 * @returns The range, not zoned yet, or `null` when none is accepted.
 */
function selectFirst({ accept, free, policed }: FreeSearch): Accepted | null {
  let first: Accepted | null = null;

  for (const range of policed ? free : free.slice(0, 1)) {
    const accepted = accept(range);

    first ??= accepted;
  }

  return first;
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
  const heads = searchResources(
    ctx,
    params.resourceIds,
    params,
    "to",
    (search, resourceId) => {
      const accepted = selectFirst(search);

      return accepted === null
        ? null
        : { accepted, resourceId, timezone: search.timezone };
    }
  );

  return Effect.map(heads, (found) => {
    // toSorted is stable: a tie keeps the Resource listed first.
    const [winner] = found
      .filter((head) => head !== null)
      .toSorted((x, y) =>
        Temporal.Instant.compare(x.accepted.start, y.accepted.start)
      );

    return winner === undefined
      ? null
      : zoneSlot<S>(winner.accepted, winner.resourceId, winner.timezone);
  });
}
