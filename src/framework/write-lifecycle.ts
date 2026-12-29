import { Effect, Fiber } from "effect";
import type { Scope } from "effect";

/** Register the Adapter's callback on the same admission as its write, even if shutdown has begun. */
export type CallbackOptions = Pick<Effect.RunOptions, "onFiberStart">;

/** Admit a write and return its callback registration, or die once the Scheduler is closing. */
export type AdmitWrite = Effect.Effect<CallbackOptions>;

/**
 * Track the write units of one Scheduler Layer build, and make closing its Scope wait for them (ADR 017).
 * The wait is for every admitted fiber to exit, its after-commit Hooks included, whatever its outcome; it never interrupts one.
 * Each run makes its own registry, and gives the {@link AdmitWrite} each unit runs first, on its own fiber.
 */
export const makeWriteAdmission: Effect.Effect<AdmitWrite, never, Scope.Scope> =
  Effect.flatMap(Effect.scope, (scope) => {
    const pending = new Set<Fiber.Fiber<unknown, unknown>>();

    function track(fiber: Fiber.Fiber<unknown, unknown>): void {
      pending.add(fiber);
      fiber.addObserver(() => {
        pending.delete(fiber);
      });
    }

    const admitted = Effect.succeed({ onFiberStart: track });

    // One synchronous step: a unit is registered before the Scope closes, or refused.
    const admitWrite: AdmitWrite = Effect.withFiber((fiber) => {
      if (scope.state._tag === "Closed") {
        return Effect.die(
          new Error(
            "fasti: a write started after its Scheduler Layer began to close"
          )
        );
      }

      track(fiber);

      return admitted;
    });

    return Effect.as(
      Effect.addFinalizer(() =>
        Effect.gen(function* drain() {
          // A write waiting for the lock may start its callback after awaitAll took its snapshot.
          while (pending.size > 0) {
            yield* Fiber.awaitAll(pending);
          }
        })
      ),
      admitWrite
    );
  });
