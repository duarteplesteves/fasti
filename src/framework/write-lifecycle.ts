import { Effect, Fiber } from "effect";
import type { Scope } from "effect";

/** Admits the current fiber as a write unit, or dies once the scheduler that owns it is closing. The plain form's is `Effect.void`: it has no Layer to release. */
export type AdmitWrite = Effect.Effect<void>;

/**
 * Track the write units of one Scheduler Layer build, and make closing its Scope wait for them (ADR 017).
 * The wait is for every admitted fiber to exit, its after-commit Hooks included, whatever its outcome; it never interrupts one.
 * Each run makes its own registry, and gives the {@link AdmitWrite} each unit runs first, on its own fiber.
 */
export const makeWriteAdmission: Effect.Effect<AdmitWrite, never, Scope.Scope> =
  Effect.flatMap(Effect.scope, (scope) => {
    const pending = new Set<Fiber.Fiber<unknown, unknown>>();

    // One synchronous step: a unit is registered before the Scope closes, or refused.
    const admitWrite: AdmitWrite = Effect.withFiber((fiber) => {
      if (scope.state._tag === "Closed") {
        return Effect.die(
          new Error(
            "fasti: a write started after its Scheduler Layer began to close"
          )
        );
      }

      pending.add(fiber);
      fiber.addObserver(() => {
        pending.delete(fiber);
      });

      return Effect.void;
    });

    return Effect.as(
      Effect.addFinalizer(() => Fiber.awaitAll(pending)),
      admitWrite
    );
  });
