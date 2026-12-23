// oxlint-disable max-classes-per-file -- the scheduler and the services it needs.
import { setImmediate as turn } from "node:timers/promises";

import {
  Context,
  Effect,
  Exit,
  Fiber,
  Layer,
  ManagedRuntime,
  Scope,
} from "effect";
import { describe, expect, it } from "vitest";

import type { Adapter } from "../adapter/contract.js";
import { retryTransient } from "../adapter/retry.js";
import { blocks, column, defineSchema } from "../index.js";
import { memoryAdapter } from "../memory/index.js";
import { uuidIdResources } from "../test-utils/conformance-schemas.js";
import { promiseNotes } from "../test-utils/promise-notes-plugin.js";
import { Scheduler, defineHook } from "./index.js";
import type { TxOf } from "./index.js";

const schema = defineSchema({
  plugins: [blocks({ fields: {} }), promiseNotes({ max: 2 })],
  resource: { idType: column.uuid() },
});

const [room] = uuidIdResources;

type TestAdapter = Adapter<TxOf<ReturnType<typeof memoryAdapter>>, "records">;

class AppScheduler extends Scheduler<
  AppScheduler,
  typeof schema,
  TxOf<TestAdapter>
>()("test/ShutdownScheduler") {}

/** A scoped service a Hook needs: unusable once its Layer is released. */
class Mailer extends Context.Service<
  Mailer,
  { readonly send: (id: string) => Effect.Effect<void> }
>()("test/ShutdownMailer") {}

/** `hours` from 09:00 Monday 3 June 2030 UTC, as Instants. */
function at(hours: number): Temporal.Instant {
  return Temporal.Instant.from("2030-06-03T09:00:00Z").add({ hours });
}

const slot = { end: at(1), resourceId: room, start: at(0) };

/** The defect a write dies with once shutdown has begun. */
const closing = /after its Scheduler Layer began to close/u;

const later = { end: at(3), resourceId: room, start: at(2) };

/** Holds whoever calls `hold` until `release`; `reached` resolves once someone does. */
function barrier() {
  const reached = Promise.withResolvers<undefined>();
  const released = Promise.withResolvers<undefined>();

  return {
    hold: async () => {
      reached.resolve(undefined);
      await released.promise;
    },
    reached: reached.promise,
    release: () => {
      released.resolve(undefined);
    },
  };
}

/** `params` with an `also` that holds at `gate`, the Booking already written, then Vetoes. */
function vetoing(params: typeof slot, gate: ReturnType<typeof barrier>) {
  return {
    ...params,
    also: () =>
      Effect.andThen(Effect.promise(gate.hold), Effect.fail("no" as const)),
  };
}

/** Does nothing: a unit or Hook nobody holds. */
async function pass(): Promise<void> {
  await Promise.resolve();
}

/** Wrap `inner` so each unit records its start and end into `events`, and runs `inUnit` once it has the lock. */
function recording(
  inner: TestAdapter,
  events: string[],
  inUnit: () => Promise<void>
): TestAdapter {
  return (s) => {
    const bound = inner(s);

    return {
      ...bound,
      withResourceLock: async (resourceId, work) => {
        events.push("unit started");

        try {
          const value = await bound.withResourceLock(
            resourceId,
            async (locked) => {
              await inUnit();

              return await work(locked);
            }
          );

          events.push("committed");

          return value;
        } catch (error) {
          events.push("rolled back");
          throw error;
        }
      },
    };
  };
}

/**
 * A scheduler Layer whose after-commit Hook has a scoped setup and sends through a scoped Mailer, over a fresh database, recording what happens in order.
 * `inUnit` runs under the Resource Lock before the work, `inHook` in the Mailer before the send; `wrap` goes around the Adapter.
 */
function app({
  inHook = pass,
  inUnit = pass,
  wrap = (inner) => inner,
}: {
  readonly inHook?: () => Promise<void>;
  readonly inUnit?: () => Promise<void>;
  readonly wrap?: (inner: TestAdapter) => TestAdapter;
} = {}) {
  const events: string[] = [];
  const database = memoryAdapter();

  const adapter = recording(wrap(database), events, inUnit);

  const confirm = defineHook(
    schema,
    adapter,
    { appliesTo: ["book", "blocks.create", "notes.add"], when: "afterCommit" },
    Effect.gen(function* makeConfirm() {
      const mailer = yield* Mailer;

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          events.push("hook released");
        })
      );

      return ({ action }) => mailer.send(action);
    })
  );

  const mailer = Layer.effect(
    Mailer,
    Effect.gen(function* makeMailer() {
      let open = true;

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          open = false;
          events.push("mailer released");
        })
      );

      return {
        send: (id: string) =>
          Effect.promise(async () => {
            await inHook();
            events.push(open ? `sent ${id}` : `lost ${id}`);
          }),
      };
    })
  );

  return {
    bookings: async () =>
      await database(schema).listBookings({
        overlapping: { from: at(-24), to: at(24) },
        resourceId: room,
      }),
    events,
    layer: AppScheduler.layer({ adapter, hooks: [confirm], schema }).pipe(
      Layer.provide(mailer)
    ),
  };
}

type App = ReturnType<typeof app>;

/** Build `layer` in a Scope the test closes, as a host would. */
async function build({ events, layer }: App) {
  const scope = Scope.makeUnsafe();

  const scheduler = await Effect.runPromise(
    Effect.map(Layer.buildWithScope(layer, scope), (services) =>
      Context.get(services, AppScheduler)
    )
  );

  return {
    /** Begin closing; the Promise resolves once every finalizer ran. */
    close: async () => {
      events.push("shutdown started");
      await Effect.runPromise(Scope.close(scope, Exit.void));
      events.push("shutdown finished");
    },
    scheduler,
  };
}

/** Start `action`, then interrupt its caller once `reached`. */
async function abandon<A, E>(
  { events }: App,
  action: Effect.Effect<A, E>,
  reached: Promise<undefined>
) {
  const caller = Effect.runFork(action);

  await reached;
  await Effect.runPromise(Fiber.interrupt(caller));
  events.push("caller interrupted");
}

describe("releasing the Scheduler Layer", () => {
  it("keeps dependencies alive until an admitted transaction commits and its Hooks finish", async () => {
    const unit = barrier();
    const host = app({ inUnit: unit.hold });
    const { close, scheduler } = await build(host);

    await abandon(host, scheduler.book(slot), unit.reached);
    const closed = close();

    await turn();
    unit.release();
    await closed;

    expect(host.events).toStrictEqual([
      "unit started",
      "caller interrupted",
      "shutdown started",
      "committed",
      "sent book",
      "hook released",
      "mailer released",
      "shutdown finished",
    ]);
    await expect(host.bookings()).resolves.toHaveLength(1);
  });

  it("keeps the Mailer alive while an after-commit Hook is pending, however long it takes", async () => {
    const send = barrier();
    const host = app({ inHook: send.hold });
    const { close, scheduler } = await build(host);

    await abandon(host, scheduler.book(slot), send.reached);
    const closed = close();

    await turn();

    // Stalled: neither released nor interrupted.
    expect(host.events).toStrictEqual([
      "unit started",
      "committed",
      "caller interrupted",
      "shutdown started",
    ]);

    send.release();
    await closed;

    expect(host.events.slice(4)).toStrictEqual([
      "sent book",
      "hook released",
      "mailer released",
      "shutdown finished",
    ]);
  });

  it("waits for rollback without running after-commit Hooks or failing shutdown", async () => {
    const unit = barrier();
    const host = app();
    const { close, scheduler } = await build(host);

    await abandon(host, scheduler.book(vetoing(slot, unit)), unit.reached);
    const closed = close();

    await turn();
    unit.release();
    await closed;

    expect(host.events).toStrictEqual([
      "unit started",
      "caller interrupted",
      "shutdown started",
      "rolled back",
      "hook released",
      "mailer released",
      "shutdown finished",
    ]);
    await expect(host.bookings()).resolves.toStrictEqual([]);
  });

  it("waits for every admitted unit even when another unit fails or finishes", async () => {
    const [first, last, failing] = [barrier(), barrier(), barrier()];
    const sends = [first, last];

    const host = app({
      inHook: async () => {
        await sends.shift()?.hold();
      },
    });

    const { close, scheduler } = await build(host);

    await abandon(host, scheduler.book(slot), first.reached);
    await abandon(host, scheduler.book(later), last.reached);
    await abandon(
      host,
      scheduler.book(vetoing({ ...slot, end: at(5), start: at(4) }, failing)),
      failing.reached
    );

    const closed = close();

    failing.release();
    await turn();
    first.release();
    await turn();

    // One failed and one finished: the last still holds shutdown.
    expect(host.events.slice(-3)).toStrictEqual([
      "shutdown started",
      "rolled back",
      "sent book",
    ]);

    last.release();
    await closed;

    expect(host.events.slice(-4)).toStrictEqual([
      "sent book",
      "hook released",
      "mailer released",
      "shutdown finished",
    ]);
  });

  it("does not start another Resource Lock once shutdown has begun", async () => {
    const send = barrier();
    const host = app({ inHook: send.hold });
    const { close, scheduler } = await build(host);
    const built = scheduler.book(later);

    await abandon(host, scheduler.book(slot), send.reached);
    const closed = close();

    // Built before shutdown or after, and a Plugin's: none is admitted.
    await Promise.all(
      [built, scheduler.book(later), scheduler.blocks.create(later)].map(
        async (write) => {
          await expect(
            Effect.runPromise<unknown, unknown>(write)
          ).rejects.toThrow(closing);
        }
      )
    );

    send.release();
    await closed;

    await expect(Effect.runPromise(scheduler.book(later))).rejects.toThrow(
      closing
    );

    expect(host.events).toStrictEqual([
      "unit started",
      "committed",
      "caller interrupted",
      "shutdown started",
      "sent book",
      "hook released",
      "mailer released",
      "shutdown finished",
    ]);
    await expect(host.bookings()).resolves.toHaveLength(1);
  });

  it("refuses the next attempt of a write whose Booking changed Resource", async () => {
    const unit = barrier();
    let moved = false;

    const host = app({
      wrap: (inner) => (s) => {
        const bound = inner(s);

        return {
          ...bound,
          withResourceLock: async (resourceId, work) =>
            await bound.withResourceLock(resourceId, async (locked) => {
              if (!moved) {
                return await work(locked);
              }

              await unit.hold();

              // As if another process had moved the Booking since the unlocked read.
              return await work({
                ...locked,
                getBooking: async (id) => {
                  const stored = await locked.getBooking(id);

                  return stored === null
                    ? null
                    : { ...stored, resourceId: uuidIdResources[1] };
                },
              });
            }),
        };
      },
    });

    const { close, scheduler } = await build(host);
    const { id } = await Effect.runPromise(scheduler.book(slot));

    moved = true;
    const cancelled = Effect.runPromise(scheduler.cancel({ id }));

    await unit.reached;
    const closed = close();

    unit.release();

    await expect(cancelled).rejects.toThrow(closing);

    await closed;

    expect(host.events).toStrictEqual([
      "unit started",
      "committed",
      "sent book",
      "unit started",
      "shutdown started",
      "rolled back",
      "hook released",
      "mailer released",
      "shutdown finished",
    ]);
  });

  it("waits for a Plugin's write", async () => {
    const unit = barrier();
    const host = app({ inUnit: unit.hold });
    const { close, scheduler } = await build(host);

    await abandon(host, scheduler.blocks.create(slot), unit.reached);
    const closed = close();

    await turn();
    unit.release();
    await closed;

    expect(host.events.slice(2)).toStrictEqual([
      "shutdown started",
      "committed",
      "sent blocks.create",
      "hook released",
      "mailer released",
      "shutdown finished",
    ]);
  });

  it("waits for an interrupted Promise-style Plugin's unit, which rolls back", async () => {
    const unit = barrier();
    const host = app({ inUnit: unit.hold });
    const { close, scheduler } = await build(host);

    await abandon(
      host,
      scheduler.notes.add({ resourceId: room, text: "hello" }),
      unit.reached
    );
    const closed = close();

    await turn();
    unit.release();
    await closed;

    expect(host.events.slice(2)).toStrictEqual([
      "shutdown started",
      "rolled back",
      "hook released",
      "mailer released",
      "shutdown finished",
    ]);
  });

  it("waits for the Adapter's retries, and runs after-commit Hooks once", async () => {
    const unit = barrier();
    const transient = new Error("serialization failure");
    let attempts = 0;

    const host = app({
      wrap: (inner) => (s) => {
        const bound = inner(s);

        return {
          ...bound,
          withResourceLock: async (resourceId, work) =>
            await retryTransient(
              async () =>
                await bound.withResourceLock(resourceId, async (locked) => {
                  const value = await work(locked);

                  attempts += 1;

                  if (attempts === 1) {
                    await unit.hold();
                    throw transient;
                  }

                  return value;
                }),
              (error) => error === transient
            ),
        };
      },
    });

    const { close, scheduler } = await build(host);

    await abandon(host, scheduler.book(slot), unit.reached);
    const closed = close();

    await turn();
    unit.release();
    await closed;

    expect(attempts).toBe(2);
    expect(host.events.slice(2)).toStrictEqual([
      "shutdown started",
      "committed",
      "sent book",
      "hook released",
      "mailer released",
      "shutdown finished",
    ]);
    await expect(host.bookings()).resolves.toHaveLength(1);
  });

  it("does not wait for outstanding writes belonging to another build of the same Layer", async () => {
    const unit = barrier();
    const host = app({ inUnit: unit.hold });
    const busy = await build(host);
    const idle = await build(host);

    await abandon(host, busy.scheduler.book(slot), unit.reached);
    await idle.close();

    expect(host.events).toStrictEqual([
      "unit started",
      "caller interrupted",
      "shutdown started",
      "hook released",
      "mailer released",
      "shutdown finished",
    ]);

    unit.release();
    await busy.close();

    expect(host.events.slice(6)).toStrictEqual([
      "shutdown started",
      "committed",
      "sent book",
      "hook released",
      "mailer released",
      "shutdown finished",
    ]);
  });

  it("drains detached writes when ManagedRuntime.dispose interrupts active callers", async () => {
    const unit = barrier();
    const host = app({ inUnit: unit.hold });
    const runtime = ManagedRuntime.make(host.layer);

    const caller = runtime.runPromiseExit(
      AppScheduler.use((scheduler) => scheduler.book(slot))
    );

    await unit.reached;
    const disposed = runtime.dispose();
    const exit = await caller;

    // The caller is let go while the unit is still held.
    expect(Exit.hasInterrupts(exit)).toBeTruthy();
    expect(host.events).toStrictEqual(["unit started"]);

    unit.release();
    await disposed;
    host.events.push("database disconnected");

    expect(host.events).toStrictEqual([
      "unit started",
      "committed",
      "sent book",
      "hook released",
      "mailer released",
      "database disconnected",
    ]);
  });

  it("finishes Layer cleanup before a one-shot command disconnects its database", async () => {
    const unit = barrier();
    const host = app({ inUnit: unit.hold });
    const interrupted = Promise.withResolvers<undefined>();

    async function command() {
      try {
        await Effect.runPromise(
          Effect.gen(function* bookAbandoned() {
            const caller = yield* Effect.forkChild(
              (yield* AppScheduler).book(slot)
            );

            yield* Effect.promise(async () => {
              await unit.reached;
            });
            yield* Fiber.interrupt(caller);
            host.events.push("caller interrupted");
            interrupted.resolve(undefined);
          }).pipe(Effect.provide(host.layer))
        );
      } finally {
        host.events.push("database disconnected");
      }
    }

    const done = command();

    await interrupted.promise;
    await turn();
    unit.release();
    await done;

    expect(host.events).toStrictEqual([
      "unit started",
      "caller interrupted",
      "committed",
      "sent book",
      "hook released",
      "mailer released",
      "database disconnected",
    ]);
  });
});
