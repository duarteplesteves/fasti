import { MAX_DURATION_MINUTES } from "../core/checks.js";
import type { MsRange } from "../core/exact-time.js";
import type { AnySchema } from "../schema/define-schema.js";
import { statusCodec } from "../schema/status-codec.js";
import type { ConflictingBooking } from "./errors.js";
import { definePolicy } from "./policy.js";
import type { Policy } from "./policy.js";
import type { PolicyTarget } from "./target.js";

/** What {@link buffer} can apply to: every Policy target but `cancel`, which frees time. */
export type BufferTarget<S extends AnySchema> = Exclude<
  PolicyTarget<S>,
  "cancel"
>;

/** Params of {@link buffer}. */
export interface BufferParams<
  S extends AnySchema,
  T extends BufferTarget<S>,
  N extends string,
> {
  /** Whole minutes, 0 to `MAX_DURATION_MINUTES`: the least free time between this Booking and any blocking one beside it. */
  readonly minimum: number;
  /** The Actions and declared Transition edges that run it; at least one, never `cancel`. */
  readonly appliesTo: readonly [T, ...T[]];
  /** Defaults to `buffer`; rename it to register more than one. */
  readonly name?: N;
}

/** What a broken {@link buffer} reports: the blocking Bookings closer than `minimum`, sorted by start, then id. */
export interface BufferDetail {
  readonly conflicts: readonly [ConflictingBooking, ...ConflictingBooking[]];
}

/**
 * The prebuilt buffer Policy: breaks when a blocking Booking on the same Resource is closer than `minimum` minutes, on either side.
 * The range is the candidate's on `book` and `reschedule`, the stored Booking's on Transition edges; the Booking itself never counts.
 * Throws when `minimum` isn't whole minutes from 0 to `MAX_DURATION_MINUTES`, or `appliesTo` names `cancel`.
 *
 * @returns The Policy, to pass in `createScheduler`'s `policies`.
 *
 * @example
 * ```ts
 * const cleanup = buffer(schema, { minimum: 15, appliesTo: ["book", "reschedule"] });
 * ```
 */
export function buffer<
  S extends AnySchema,
  const T extends BufferTarget<S>,
  const N extends string = "buffer",
>(
  schema: S,
  params: BufferParams<S, T, N>
): Policy<S, N, T, BufferDetail, readonly (ConflictingBooking & MsRange)[]> {
  const { appliesTo, minimum, name = "buffer" } = params;

  if (
    !Number.isSafeInteger(minimum) ||
    minimum < 0 ||
    minimum > MAX_DURATION_MINUTES
  ) {
    throw new Error(
      `fasti: buffer minimum must be whole minutes, 0 to ${MAX_DURATION_MINUTES} (got ${minimum})`
    );
  }

  // Plain-JS callers can get past BufferTarget.
  const targets: readonly PolicyTarget<S>[] = appliesTo;

  if (targets.includes("cancel")) {
    throw new Error(`fasti: Policy ${name} can't apply to cancel`);
  }

  const { isBlocking } = statusCodec(schema);
  const pad = minimum * 60_000;

  return definePolicy<
    S,
    N,
    T,
    BufferDetail,
    readonly (ConflictingBooking & MsRange)[]
  >(schema, {
    appliesTo,
    check: (candidate, nearby) => {
      const { end, self, start } =
        candidate.action === "transition"
          ? { ...candidate.booking, self: candidate.booking.id }
          : {
              end: candidate.end,
              self:
                candidate.action === "reschedule"
                  ? candidate.previous.id
                  : null,
              start: candidate.start,
            };

      const lo = start.epochMilliseconds - pad;
      const hi = end.epochMilliseconds + pad;

      // shortcut: linear per slot (≤10k slots × nearby); upgrade to a binary search on startMs if the find-slots bench regresses.
      const [first, ...rest] = nearby
        .filter((b) => b.id !== self && b.startMs < hi && b.endMs > lo)
        .map(({ end: e, id, kind, start: s }) => ({
          end: e,
          id,
          kind,
          start: s,
        }));

      return first === undefined ? null : { conflicts: [first, ...rest] };
    },
    load: async ({ from, reads, resourceId, to }) => {
      const bookings = await reads.listBookings({
        overlapping: {
          from: from.subtract({ minutes: minimum }),
          to: to.add({ minutes: minimum }),
        },
        resourceId,
      });

      return bookings
        .filter((b) => isBlocking(b.status))
        .map(({ end, id, start }) => ({
          end,
          endMs: end.epochMilliseconds,
          id,
          kind: "booking" as const,
          start,
          startMs: start.epochMilliseconds,
        }));
    },
    // SAFETY: `name` is N, or "buffer" when N is left at its default.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see above.
    name: name as N,
  });
}
