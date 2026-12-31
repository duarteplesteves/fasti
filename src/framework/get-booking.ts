import { Effect } from "effect";

import type { BookingId } from "../core/types.js";
import type { AnySchema } from "../schema/define-schema.js";
import type { Booking } from "./booking.js";
import type { AdapterError, BookingNotFound } from "./errors.js";
import type { ActionContext } from "./scheduler-service.js";

/** Params of `getBooking`. */
export interface GetBookingParams {
  /** The Booking to read. */
  readonly id: BookingId;
}

/** Every way `getBooking` can fail. */
export type GetBookingError = BookingNotFound | AdapterError;

/**
 * The Booking with this id, in any Status. One unlocked read; no Policies or Hooks.
 *
 * @returns An Effect of the Booking; it fails with `BookingNotFound` or `AdapterError`.
 */
export function getBooking<S extends AnySchema, Tx>(
  { adapter }: ActionContext<S, Tx>,
  { id }: GetBookingParams
): Effect.Effect<Booking<S>, GetBookingError> {
  return Effect.filterOrFail(
    adapter.getBooking(id),
    (booking): booking is Booking<S> => booking !== null,
    (): BookingNotFound => ({ _tag: "BookingNotFound", id })
  );
}
