import { Context, Effect } from "effect";

import { AdapterError } from "./errors.js";

/** The current callback's live deadline check. Outside a transaction it always passes. */
export const TransactionFailure = Context.Reference<() => Error | null>(
  "fasti/TransactionFailure",
  { defaultValue: () => () => null }
);

/**
 * Check and invoke in one synchronous step: Effect may yield between any two instructions.
 *
 * @returns The stage's Effect, or an AdapterError if the transaction has ended.
 */
export function transactionStage<A, E, R>(
  start: () => Effect.Effect<A, E, R>
): Effect.Effect<A, E | AdapterError, R> {
  return Effect.flatMap(
    TransactionFailure,
    (check): Effect.Effect<A, E | AdapterError, R> => {
      const failure = check();

      return failure === null
        ? start()
        : Effect.fail(new AdapterError(failure));
    }
  );
}

/**
 * A Promise handler starts inside Effect.promise, not when its Effect is constructed.
 *
 * @returns The handler's Effect, rejecting like a refused transaction read on expiry.
 */
export function transactionPromise<A>(
  start: (signal: AbortSignal) => Promise<A>
): Effect.Effect<A> {
  return Effect.flatMap(TransactionFailure, (check) =>
    Effect.promise(async (signal) => {
      const failure = check();

      if (failure !== null) {
        throw new AdapterError(failure);
      }

      return await start(signal);
    })
  );
}
