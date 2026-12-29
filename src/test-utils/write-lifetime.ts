import { Context, Effect, Exit, Layer, Scope } from "effect";
import { onTestFinished } from "vitest";

import type { Adapter } from "../adapter/contract.js";
import { Scheduler, defineHook } from "../effect/index.js";
import { defineHook as definePlainHook } from "../framework/hook.js";
import type { AnySchema } from "../schema/define-schema.js";
import { uuidIdResources } from "./conformance-schemas.js";

/** `hours` from 09:00 Monday 3 June 2030 UTC, as Instants. */
export function at(hours: number): Temporal.Instant {
  return Temporal.Instant.from("2030-06-03T09:00:00Z").add({ hours });
}

export const slot = {
  end: at(1),
  resourceId: uuidIdResources[0],
  start: at(0),
};

/** Bound a wait independently of Vitest's timeout so the test can unwind its own cleanup. */
export async function bounded<A>(pending: Promise<A>): Promise<A> {
  const timeout = Promise.withResolvers<never>();

  const timer = setTimeout(() => {
    timeout.reject(
      new Error("Timed out waiting for the write or its shutdown")
    );
  }, 5000);

  try {
    return await Promise.race([pending, timeout.promise]);
  } finally {
    clearTimeout(timer);
  }
}

/** Holds whoever calls `hold` until `release`; `reached` resolves once someone does. */
export function barrier() {
  const reached = Promise.withResolvers<undefined>();
  const released = Promise.withResolvers<undefined>();

  function release(): void {
    released.resolve(undefined);
  }

  onTestFinished(release);

  return {
    hold: async () => {
      reached.resolve(undefined);
      await released.promise;
    },
    get reached() {
      return bounded(reached.promise);
    },
    release,
  };
}

/** Does nothing: a stage nobody holds. */
export async function pass(): Promise<void> {
  await Promise.resolve();
}

/** Build a Scheduler Layer over `adapter` whose Hooks own a scoped resource, recording what happens in order. `inHook` runs in the first in-transaction Hook. */
export async function deadlineHost<S extends AnySchema, Tx>(
  schema: S,
  adapter: Adapter<Tx, "records">,
  form: "native" | "plain",
  inHook: () => Promise<void> = pass
) {
  class AppScheduler extends Scheduler<AppScheduler, S, Tx>()(
    "test/DeadlineScheduler"
  ) {}

  const events: string[] = [];
  let released = false;

  const target = { appliesTo: ["book"], when: "inTransaction" } as const;

  async function first(): Promise<void> {
    events.push("first Hook started");
    await inHook();
    events.push(released ? "first Hook lost its resource" : "first Hook ended");
  }

  // Owns the resource, and runs last.
  const owner = defineHook(
    schema,
    adapter,
    target,
    Effect.gen(function* makeOwner() {
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          released = true;
          events.push("released");
        })
      );

      return () => {
        events.push("second Hook");

        return Effect.void;
      };
    })
  );

  const layer = AppScheduler.layer({
    adapter,
    hooks: [
      form === "native"
        ? defineHook(schema, adapter, target, () => Effect.promise(first))
        : definePlainHook(schema, adapter, target, first),
      owner,
      definePlainHook(
        schema,
        adapter,
        { appliesTo: ["book"], when: "afterCommit" },
        () => {
          events.push("after commit");
        }
      ),
    ],
    schema,
  });

  const scope = Scope.makeUnsafe();

  const scheduler = await Effect.runPromise(
    Effect.map(Layer.buildWithScope(layer, scope), (services) =>
      Context.get(services, AppScheduler)
    )
  );

  async function shutdown(): Promise<void> {
    await bounded(Effect.runPromise(Scope.close(scope, Exit.void)));
    events.push("closed");
  }

  let closing: Promise<void> | undefined;

  return {
    close: async () => {
      closing ??= shutdown();
      await closing;
    },
    events,
    scheduler,
  };
}
