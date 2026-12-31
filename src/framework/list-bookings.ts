import { Effect } from "effect";

import type { ResourceIdOf } from "../adapter/records.js";
import type { InvalidParams } from "../core/result.js";
import type { AnySchema } from "../schema/define-schema.js";
import type { Booking } from "./booking.js";
import type { AdapterError } from "./errors.js";
import { parseOverlapping } from "./overlapping.js";
import type { ActionContext } from "./scheduler-service.js";

/** Params of `listBookings`: the Bookings of one Resource overlapping `[from, to)`. */
export interface ListBookingsParams<S extends AnySchema> {
  /** The Resource whose Bookings to list. */
  readonly resourceId: ResourceIdOf<S>;
  /** Inclusive start of the range; floored to the millisecond. */
  readonly from: Temporal.Instant;
  /** Exclusive end of the range; floored to the millisecond. */
  readonly to: Temporal.Instant;
}

/** Every way `listBookings` can fail. */
export type ListBookingsError = InvalidParams | AdapterError;

/**
 * The Resource's Bookings overlapping the range, in every Status, sorted by start, then id. One unlocked read; no Policies or Hooks.
 *
 * @returns An Effect of the Bookings, empty when none overlap; it fails with `InvalidParams` before any Adapter call, or `AdapterError`.
 */
export function listBookings<S extends AnySchema, Tx>(
  { adapter }: ActionContext<S, Tx>,
  params: ListBookingsParams<S>
): Effect.Effect<readonly Booking<S>[], ListBookingsError> {
  const overlapping = parseOverlapping(params);

  return overlapping.ok
    ? adapter.listBookings({
        overlapping: overlapping.value,
        resourceId: params.resourceId,
      })
    : Effect.fail(overlapping.error);
}
