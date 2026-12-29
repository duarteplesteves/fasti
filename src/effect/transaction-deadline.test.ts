import { setImmediate as turn } from "node:timers/promises";

import {
  Context,
  Effect,
  Exit,
  Fiber,
  Layer,
  Scheduler as RuntimeScheduler,
  Scope,
} from "effect";
import { afterEach, describe, expect, it } from "vitest";

import { defineAdapter } from "../adapter/contract.js";
import type { Adapter } from "../adapter/contract.js";
import {
  column,
  createScheduler,
  defineHook as definePlainHook,
  definePlugin,
  definePolicy,
  defineSchema,
} from "../index.js";
import { memoryAdapter } from "../memory/index.js";
import { uuidIdResources } from "../test-utils/conformance-schemas.js";
import { Scheduler, defineHook } from "./index.js";

const schema = defineSchema({
  booking: {},
  resource: { idType: column.uuid() },
});

const [room] = uuidIdResources;

type TestAdapter = Adapter<undefined, "records">;

class AppScheduler extends Scheduler<AppScheduler, typeof schema, undefined>()(
  "test/DeadlineScheduler"
) {}

/** `hours` from 09:00 Monday 3 June 2030 UTC, as Instants. */
function at(hours: number): Temporal.Instant {
  return Temporal.Instant.from("2030-06-03T09:00:00Z").add({ hours });
}

const slot = { end: at(1), resourceId: room, start: at(0) };
const timeout = new Error("transaction timed out");

/** Every gate a test made: opened after it, so none keeps a callback alive. */
let gates: (() => void)[] = [];

/** Holds whoever calls `hold` until `release`; `reached` resolves once someone does. */
function gate() {
  const reached = Promise.withResolvers<undefined>();
  const released = Promise.withResolvers<undefined>();

  function release(): void {
    released.resolve(undefined);
  }

  gates.push(release);

  return {
    hold: async () => {
      reached.resolve(undefined);
      await released.promise;
    },
    reached: reached.promise,
    release,
  };
}

/** Does nothing: a stage nobody holds. */
async function pass(): Promise<void> {
  await Promise.resolve();
}

/**
 * The memory Adapter as an ORM whose first transaction has a deadline: `withResourceLock` races `work`, which it can't stop.
 * `invalidate` is the deadline passing, `reject` the ORM rejecting once it has thrown its connection away.
 * `reports` is whether the Adapter says so through `expired`; `entry` runs under the lock before `work`.
 */
function deadlineAdapter({
  entry = pass,
  reports = true,
  onCheck,
}: {
  readonly entry?: () => Promise<void>;
  readonly reports?: boolean;
  readonly onCheck?: () => void;
} = {}) {
  const database = memoryAdapter();
  const deadline = Promise.withResolvers<never>();
  const writes: string[] = [];
  let invalid = false;
  let units = 0;

  deadline.promise.catch(() => null);

  const adapter = defineAdapter<undefined, "records">((s) => {
    const bound = database(s);

    return {
      ...bound,
      withResourceLock: async (resourceId, work) => {
        units += 1;

        if (units > 1) {
          return await bound.withResourceLock(resourceId, work);
        }

        return await Promise.race([
          bound.withResourceLock(resourceId, async (locked) => {
            await entry();

            const value = await work({
              ...locked,
              insertBooking: async (booking) => {
                writes.push("insertBooking");

                return await locked.insertBooking(booking);
              },
              ...(reports && {
                expired: () => {
                  onCheck?.();

                  return invalid;
                },
              }),
            });

            if (invalid) {
              throw timeout;
            }

            return value;
          }),
          deadline.promise,
        ]);
      },
    };
  });

  function invalidate(): void {
    invalid = true;
  }

  function reject(): void {
    deadline.reject(timeout);
  }

  return {
    adapter,
    bookings: async () =>
      await database(schema).listBookings({
        overlapping: { from: at(-24), to: at(24) },
        resourceId: room,
      }),
    expire: () => {
      invalidate();
      reject();
    },
    invalidate,
    reject,
    writes,
  };
}

/** Force one scheduler yield after the chosen expiry check, without depending on Effect's operation budget. */
function yieldAfterCheck(
  when: () => boolean,
  onYield: (fiber: Fiber.Fiber<unknown, unknown>) => void
) {
  let armed = false;
  let yielded = false;

  const scheduler = new RuntimeScheduler.MixedScheduler();
  scheduler.shouldYield = (fiber) => {
    if (!armed || yielded) {
      return false;
    }

    yielded = true;
    onYield(fiber);

    return true;
  };

  return {
    scheduler,
    onCheck: () => {
      armed = when();
    },
  };
}

/** Build a Scheduler Layer over `adapter` whose Hooks own a scoped resource, recording what happens in order. `inHook` runs in the first in-transaction Hook. */
async function host(
  adapter: TestAdapter,
  form: "native" | "plain",
  inHook: () => Promise<void> = pass
) {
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

  return {
    close: async () => {
      await Effect.runPromise(Scope.close(scope, Exit.void));
      events.push("closed");
    },
    events,
    scheduler,
  };
}

describe("a transaction that ends while its callback still runs", () => {
  afterEach(() => {
    for (const open of gates) {
      open();
    }

    gates = [];
  });

  it.each(["native", "plain"] as const)(
    "fails at once, starts no Hook, and holds the Layer open until `also` settles",
    async (form) => {
      const database = deadlineAdapter();
      const { close, events, scheduler } = await host(database.adapter, form);
      const also = gate();

      const failure = Effect.runPromise(
        Effect.flip(
          scheduler.book({
            ...slot,
            also: () =>
              Effect.promise(async () => {
                await also.hold();
                events.push("also ended");
              }),
          })
        )
      );

      await also.reached;
      database.expire();

      // While `also` is still held.
      await expect(failure).resolves.toMatchObject({
        _tag: "AdapterError",
        cause: timeout,
        reason: "Unknown",
      });

      const closed = close();

      await turn();

      expect(events).toStrictEqual([]);

      also.release();
      await closed;

      expect(events).toStrictEqual(["also ended", "released", "closed"]);
      await expect(database.bookings()).resolves.toStrictEqual([]);
    }
  );

  it.each([
    { form: "native", reports: true },
    { form: "plain", reports: true },
    // An Adapter that can't tell: the rejection itself is the only sign.
    { form: "native", reports: false },
    { form: "plain", reports: false },
  ] as const)(
    "keeps a running $form Hook's resources until it settles, and starts no other (expired: $reports)",
    async ({ form, reports }) => {
      const database = deadlineAdapter({ reports });
      const hook = gate();

      const { close, events, scheduler } = await host(
        database.adapter,
        form,
        hook.hold
      );

      const failure = Effect.runPromise(Effect.flip(scheduler.book(slot)));

      await hook.reached;
      database.expire();

      await expect(failure).resolves.toMatchObject({ cause: timeout });

      const closed = close();

      await turn();
      hook.release();
      await closed;

      expect(events).toStrictEqual([
        "first Hook started",
        "first Hook ended",
        "released",
        "closed",
      ]);
    }
  );

  it.each([true, false])(
    "runs nothing when it ended before the work was entered (expired: %s)",
    async (reports) => {
      const entry = gate();
      const database = deadlineAdapter({ entry: entry.hold, reports });

      const { close, events, scheduler } = await host(
        database.adapter,
        "native"
      );

      const failure = Effect.runPromise(
        Effect.flip(
          scheduler.book({
            ...slot,
            also: () =>
              Effect.sync(() => {
                events.push("also");
              }),
          })
        )
      );

      await entry.reached;
      database.expire();

      await expect(failure).resolves.toMatchObject({ cause: timeout });

      // Nothing of fasti's runs, so nothing holds the Layer open.
      await close();
      entry.release();
      await turn();

      expect(events).toStrictEqual(["released", "closed"]);
    }
  );

  it("drains a callback started by an admitted write while the Layer is closing", async () => {
    const entry = gate();
    const hook = gate();
    const database = deadlineAdapter({ entry: entry.hold });

    const { close, events, scheduler } = await host(
      database.adapter,
      "native",
      hook.hold
    );

    const failure = Effect.runPromise(Effect.flip(scheduler.book(slot)));

    await entry.reached;
    const closed = close();
    entry.release();
    await hook.reached;
    database.expire();

    await expect(failure).resolves.toMatchObject({ cause: timeout });

    await turn();

    expect(events).toStrictEqual(["first Hook started"]);

    hook.release();
    await closed;

    expect(events).toStrictEqual([
      "first Hook started",
      "first Hook ended",
      "released",
      "closed",
    ]);
  });

  it("tracks a callback that yields immediately on transaction entry", async () => {
    const pause = yieldAfterCheck(
      () => true,
      (fiber) => {
        fiber.addObserver(() => {
          events.push("callback exited");
        });
        queueMicrotask(database.expire);
      }
    );

    const database = deadlineAdapter({ onCheck: pause.onCheck });
    const { close, events, scheduler } = await host(database.adapter, "native");

    const failure = await Effect.runPromise(
      Effect.flip(scheduler.book(slot)).pipe(
        Effect.provideService(RuntimeScheduler.Scheduler, pause.scheduler)
      )
    );

    expect(failure).toMatchObject({ cause: timeout });

    await close();

    expect(events).toStrictEqual(["callback exited", "released", "closed"]);
  });

  it("cannot yield between checking the transaction and invoking a native Hook", async () => {
    const pause = yieldAfterCheck(
      () => events.includes("first Hook ended"),
      () => {
        queueMicrotask(() => {
          events.push("expired");
          database.expire();
        });
      }
    );

    const database = deadlineAdapter({ onCheck: pause.onCheck });
    const { close, events, scheduler } = await host(database.adapter, "native");

    await Effect.runPromise(
      Effect.flip(scheduler.book(slot)).pipe(
        Effect.provideService(RuntimeScheduler.Scheduler, pause.scheduler)
      )
    );
    await close();

    expect(events).toContain("expired");
    expect(events.slice(events.indexOf("expired"))).toStrictEqual([
      "expired",
      "released",
      "closed",
    ]);
  });

  it("starts no Hook once the transaction has ended, though the ORM has yet to reject", async () => {
    const database = deadlineAdapter();
    const { close, events, scheduler } = await host(database.adapter, "native");
    const also = gate();

    const failure = Effect.runPromise(
      Effect.flip(
        scheduler.book({ ...slot, also: () => Effect.promise(also.hold) })
      )
    );

    await also.reached;
    database.invalidate();
    also.release();
    await turn();
    database.reject();

    await expect(failure).resolves.toMatchObject({ _tag: "AdapterError" });

    await close();

    expect(events).toStrictEqual(["released", "closed"]);
  });

  it("still lets an interrupted caller go, and drains the callback", async () => {
    const database = deadlineAdapter();
    const { close, events, scheduler } = await host(database.adapter, "native");
    const also = gate();

    const caller = Effect.runFork(
      scheduler.book({ ...slot, also: () => Effect.promise(also.hold) })
    );

    await also.reached;
    await Effect.runPromise(Fiber.interrupt(caller));
    database.expire();

    const closed = close();

    await turn();

    expect(events).toStrictEqual([]);

    also.release();
    await closed;

    expect(events).toStrictEqual(["released", "closed"]);
  });

  it("commits and runs every Hook when it ends in time", async () => {
    const database = deadlineAdapter();
    const { close, events, scheduler } = await host(database.adapter, "native");

    await Effect.runPromise(scheduler.book(slot));
    await close();

    expect(events).toStrictEqual([
      "first Hook started",
      "first Hook ended",
      "second Hook",
      "after commit",
      "released",
      "closed",
    ]);
    await expect(database.bookings()).resolves.toHaveLength(1);
  });

  describe("in the plain form", () => {
    it.each([
      { ran: [], reported: [], stage: "entry" },
      { ran: ["also"], reported: ["entered"], stage: "also" },
      { ran: ["also", "Hook"], reported: ["entered"], stage: "Hook" },
    ])(
      "fails once while in $stage, contains its late throw, starts nothing else, and books again",
      async ({ ran, reported, stage }) => {
        const held = gate();
        const events: string[] = [];
        const reports: string[] = [];
        const unhandled: unknown[] = [];
        let first = true;

        /** Hold the first call of the stage under test, which then throws. */
        async function reach(current: string): Promise<void> {
          if (current !== "entry") {
            events.push(current);
          }

          if (current === stage && first) {
            first = false;
            await held.hold();
            throw new Error("late");
          }
        }

        // oxlint-disable-next-line anti-slop/no-unknown-parameters -- a rejection reason is whatever was thrown.
        function onUnhandled(reason: unknown): void {
          unhandled.push(reason);
        }

        const database = deadlineAdapter({
          entry: async () => {
            await reach("entry");
          },
        });

        const scheduler = createScheduler({
          adapter: database.adapter,
          hooks: [
            ...["Hook", "next Hook"].map((name) =>
              definePlainHook(
                schema,
                database.adapter,
                { appliesTo: ["book"], when: "inTransaction" },
                async () => {
                  await reach(name);
                }
              )
            ),
            definePlainHook(
              schema,
              database.adapter,
              { appliesTo: ["book"], when: "afterCommit" },
              () => {
                events.push("after commit");
              }
            ),
          ],
          onDiagnostic: ({ outcome }) => {
            reports.push(outcome);
          },
          schema,
        });

        const params = {
          ...slot,
          also: async () => {
            await reach("also");

            return { ok: true, value: {} } as const;
          },
        };

        process.on("unhandledRejection", onUnhandled);

        try {
          const booking = scheduler.book(params);

          await held.reached;
          database.expire();

          await expect(booking).resolves.toMatchObject({
            error: { _tag: "AdapterError", cause: timeout },
            ok: false,
          });

          held.release();
          await turn();
          await turn();

          expect({ events, reports, unhandled }).toStrictEqual({
            events: ran,
            reports: [...reported, "failed"],
            unhandled: [],
          });

          await expect(scheduler.book(params)).resolves.toMatchObject({
            ok: true,
          });
          expect(events.slice(ran.length)).toStrictEqual([
            "also",
            "Hook",
            "next Hook",
            "after commit",
          ]);
        } finally {
          process.off("unhandledRejection", onUnhandled);
        }
      }
    );

    it("lists no further busy time", async () => {
      const database = deadlineAdapter();
      const list = gate();
      const listed: string[] = [];

      const slow = definePlugin({
        actions: {},
        busy: {
          kind: "slow",
          list: async () => {
            await list.hold();
            listed.push("slow");

            return [];
          },
        },
        name: "slow",
      });

      const next = definePlugin({
        actions: {},
        busy: {
          kind: "next",
          list: async () => {
            listed.push("next");

            return await Promise.resolve([]);
          },
        },
        name: "next",
      });

      const booking = createScheduler({
        adapter: database.adapter,
        schema: defineSchema({
          plugins: [slow, next],
          resource: { idType: column.uuid() },
        }),
      }).book(slot);

      await list.reached;
      database.expire();

      await expect(booking).resolves.toMatchObject({ ok: false });

      list.release();
      await turn();

      expect(listed).toStrictEqual(["slow"]);
    });

    it("starts neither checks nor the write after the last Policy loader times out", async () => {
      const database = deadlineAdapter();
      const load = gate();
      const checked: string[] = [];

      const scheduler = createScheduler({
        adapter: database.adapter,
        policies: [
          definePolicy(
            schema,
            { appliesTo: ["book"], name: "slow" },
            load.hold,
            () => {
              checked.push("slow");

              return null;
            }
          ),
          definePolicy(schema, { appliesTo: ["book"], name: "next" }, () => {
            checked.push("next");

            return null;
          }),
        ],
        schema,
      });

      const booking = scheduler.book(slot);
      await load.reached;
      database.expire();

      await expect(booking).resolves.toMatchObject({
        error: { cause: timeout },
      });

      load.release();
      await turn();

      expect({ checked, writes: database.writes }).toStrictEqual({
        checked: [],
        writes: [],
      });
    });

    it("refuses a late read from an already running Policy", async () => {
      const database = deadlineAdapter();
      const load = gate();
      const read = Promise.withResolvers<undefined>();

      const scheduler = createScheduler({
        adapter: database.adapter,
        policies: [
          definePolicy(
            schema,
            { appliesTo: ["book"], name: "slow" },
            async ({ reads, resourceId, from, to }) => {
              await load.hold();

              try {
                await reads.listBookings({
                  resourceId,
                  overlapping: { from, to },
                });
                read.resolve(undefined);
              } catch (error) {
                read.reject(error);
              }
            },
            () => null
          ),
        ],
        schema,
      });

      const booking = scheduler.book(slot);
      await load.reached;
      database.expire();

      await expect(booking).resolves.toMatchObject({
        error: { cause: timeout },
      });

      load.release();

      await expect(read.promise).rejects.toMatchObject({
        _tag: "AdapterError",
      });
    });

    it("does not call a write verb once the transaction has ended", async () => {
      const database = deadlineAdapter();

      const scheduler = createScheduler({
        adapter: database.adapter,
        policies: [
          definePolicy(schema, { appliesTo: ["book"], name: "last" }, () => {
            database.expire();

            return null;
          }),
        ],
        schema,
      });

      await expect(scheduler.book(slot)).resolves.toMatchObject({
        error: { cause: timeout },
      });

      await turn();

      expect(database.writes).toStrictEqual([]);
    });

    it("loads no further Policy", async () => {
      const database = deadlineAdapter();
      const load = gate();
      const loaded: string[] = [];

      const scheduler = createScheduler({
        adapter: database.adapter,
        policies: [
          definePolicy(
            schema,
            { appliesTo: ["book"], name: "slow" },
            async () => {
              await load.hold();
              loaded.push("slow");
            },
            () => null
          ),
          definePolicy(
            schema,
            { appliesTo: ["book"], name: "next" },
            () => {
              loaded.push("next");
            },
            () => null
          ),
        ],
        schema,
      });

      const booking = scheduler.book(slot);

      await load.reached;
      database.expire();

      await expect(booking).resolves.toMatchObject({ ok: false });

      load.release();
      await turn();

      expect(loaded).toStrictEqual(["slow"]);
    });
  });
});
