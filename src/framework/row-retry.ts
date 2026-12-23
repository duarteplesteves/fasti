import { Context, Effect } from "effect";

import { AdapterError } from "./errors.js";

/** An outside write moved or changed the row between read and write: start over. Never leaves `retryChanged`. */
export interface Retry {
  readonly _tag: "Retry";
}

/** The one `Retry` value: fail with it from the locked work. */
export const retry: Retry = { _tag: "Retry" };

/**
 * Whether a failure is `retry`.
 *
 * @returns `true` for `retry`.
 */
export function isRetry(failure: unknown): failure is Retry {
  return failure === retry;
}

/** Attempts at a row that an outside writer keeps moving or changing, the first included. */
const MAX_ATTEMPTS = 3;

/** The attempt `retryChanged` is on, from 1; `null` outside it. Diagnostics only. */
export const RowAttempt = Context.Reference<number | null>("fasti/RowAttempt", {
  defaultValue: () => null,
});

/**
 * Rerun `once` while it fails with `retry`, up to {@link MAX_ATTEMPTS} times, so a churned row can't keep an Action looping. Each run sees its number as {@link RowAttempt}.
 *
 * @returns An Effect of `once`'s value; once the attempts run out it fails with `AdapterError`, as an exhausted transient retry does (ADR 008).
 */
export function retryChanged<A, E, R>(
  once: Effect.Effect<A, E | Retry, R>
): Effect.Effect<A, Exclude<E, Retry> | AdapterError, R> {
  // Suspended, so each execution of the same Effect counts its own attempts.
  const attempts = Effect.suspend(() => {
    let attempt = 0;

    const numbered = Effect.suspend(() => {
      attempt += 1;

      return Effect.provideService(once, RowAttempt, attempt);
    });

    return Effect.retry(numbered, { times: MAX_ATTEMPTS - 1, while: isRetry });
  });

  // Explicit, as `E` is generic here: inference can't pick the refinement overload.
  return Effect.catchIf<A, E | Retry, R, Retry, never, AdapterError, never>(
    attempts,
    isRetry,
    () =>
      Effect.fail(
        new AdapterError(
          new Error(
            `The row changed under its Resource Lock on each of ${MAX_ATTEMPTS} attempts.`
          )
        )
      )
  );
}
