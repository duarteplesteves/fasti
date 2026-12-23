import type { BookingId } from "../core/types.js";
import type { Violation } from "./policy.js";

/** A blocking Booking that a requested slot overlaps; no Developer Fields, so no customer data. */
export interface ConflictingBooking {
  readonly kind: "booking";
  readonly id: BookingId;
  readonly start: Temporal.Instant;
  readonly end: Temporal.Instant;
}

/** Something a requested slot overlaps: a blocking Booking, or an installed Plugin's busy time, tagged by its `kind`. `ConflictOf<S>` is a schema's exact union. */
export type Conflict =
  | ConflictingBooking
  | {
      readonly kind: string;
      readonly id: string;
      readonly start: Temporal.Instant;
      readonly end: Temporal.Instant;
    };

/** The slot overlaps what occupies the Resource: the overlap Invariant (ADR 014). Sorted by start, then id. `C` is what it can overlap: Bookings, unless Plugins add busy time. */
export interface SlotConflict<
  C extends { readonly kind: string } = ConflictingBooking,
> {
  readonly _tag: "SlotConflict";
  readonly conflicts: readonly C[];
}

/** The write breaks one or more Policies: every broken one, with its `detail` (ADR 014). */
export interface PolicyViolation<
  V extends Violation<string, unknown> = Violation<string, unknown>,
> {
  readonly _tag: "PolicyViolation";
  readonly violations: readonly [V, ...V[]];
}

/** No Booking has this id. */
export interface BookingNotFound {
  readonly _tag: "BookingNotFound";
  readonly id: BookingId;
}

/** The stored Status isn't what the call needed: `from` on `transition`, a non-blocking Booking on `reschedule`. `status` is the stored one. */
export interface StatusMismatch<St extends string = string> {
  readonly _tag: "StatusMismatch";
  readonly id: BookingId;
  readonly status: St;
}

/** The Adapter or its database failed. `cause` is the original rejection. A plain `Error`, so no Effect import is needed. */
export class AdapterError extends Error {
  readonly _tag = "AdapterError" as const;
  override readonly name = "AdapterError";
  override readonly cause: unknown;

  /** Wrap the Adapter's rejection. */
  constructor(cause: unknown) {
    super("The Adapter failed.", { cause });
    this.cause = cause;
  }
}

/**
 * Match the structural AdapterError excluded by LoadErrorOf, including errors from another package instance.
 *
 * @returns Whether a typed failure carries the Adapter's original rejection.
 */
export function isAdapterError(failure: unknown): failure is AdapterError {
  return (
    typeof failure === "object" &&
    failure !== null &&
    "_tag" in failure &&
    failure._tag === "AdapterError" &&
    "name" in failure &&
    failure.name === "AdapterError" &&
    "message" in failure &&
    typeof failure.message === "string" &&
    "cause" in failure &&
    (!("stack" in failure) || typeof failure.stack === "string")
  );
}

/** The developer's `also` refused; everything rolled back. */
export interface Vetoed<E> {
  readonly _tag: "Vetoed";
  readonly reason: E;
}

/** No declared Transition from the stored Status to `to` (reached through `cancel`). */
export interface TransitionNotDeclared<St extends string = string> {
  readonly _tag: "TransitionNotDeclared";
  readonly id: BookingId;
  readonly from: St;
  readonly to: St;
}

declare const erased: unique symbol;

/** A developer's own error where fasti has erased an Action's or an `also`'s types; the public overloads restore it at the call site. */
export interface ErasedError {
  readonly [erased]: true;
}

/** An Effect-native Policy's `load` failed with its own typed error: an operational failure, not a refusal, so `relax` never waives it. An `AdapterError` stays an `AdapterError`. */
export interface PolicyLoadError<N extends string = string, E = unknown> {
  readonly _tag: "PolicyLoadError";
  /** The Policy whose `load` failed. */
  readonly policy: N;
  /** What its `load` failed with. */
  readonly error: E;
}
