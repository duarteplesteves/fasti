import { AsyncLocalStorage } from "node:async_hooks";
import { setImmediate } from "node:timers/promises";

import { afterEach, describe, expect, it, vi } from "vitest";

import { defineAdapter } from "../adapter/contract.js";
import type { Adapter } from "../adapter/contract.js";
import {
  blocks,
  column,
  createScheduler,
  defineHook,
  defineSchema,
} from "../index.js";
import type { Diagnostic, DiagnosticHandler } from "../index.js";
import { memoryAdapter } from "../memory/index.js";
import { uuidIdResources } from "../test-utils/conformance-schemas.js";
import { promiseNotes } from "../test-utils/promise-notes-plugin.js";
import { unwrap } from "../test-utils/results.js";
import type { AnyHookOf } from "./hook.js";

const schema = defineSchema({
  booking: {
    fields: { note: { required: false, type: column.text() } },
    statuses: { noShow: { blocking: false } },
    transitions: { booked: ["noShow"] },
  },
  plugins: [blocks({ fields: {} }), promiseNotes({ max: 1 })],
  resource: { idType: column.uuid() },
});

const [room, other] = uuidIdResources;

/** Any time: only a test Clock fixes one. */
const anyMs: unknown = expect.any(Number);

type Raw = Adapter<undefined, "records">;

/** `hours` from 09:00 Monday 3 June 2030 UTC, as Instants. */
function at(hours: number): Temporal.Instant {
  return Temporal.Instant.from("2030-06-03T09:00:00Z").add({ hours });
}

const slot = { end: at(1), resourceId: room, start: at(0) };

/** Types `defineHook`'s `tx` only; each test's scheduler gets a fresh one. */
const typing = memoryAdapter();

/** A Hook on every write. */
function hook(
  when: "inTransaction" | "afterCommit",
  run: () => void | Promise<void>
) {
  return defineHook(schema, typing, { appliesTo: "*", when }, run);
}

/** A handler that keeps every event. */
function recorder() {
  const events: Diagnostic[] = [];

  return {
    events,
    onDiagnostic: (event: Diagnostic) => {
      events.push(event);
    },
  };
}

function schedulerOver(
  adapter: Raw,
  onDiagnostic: DiagnosticHandler,
  hooks: readonly AnyHookOf<typeof schema, undefined>[] = []
) {
  return createScheduler({ adapter, hooks, onDiagnostic, schema });
}

/** `events` without their times, which only a test Clock can fix. */
function untimed(events: readonly Diagnostic[]) {
  return events.map((event) =>
    Object.fromEntries(
      Object.entries(event).filter(([name]) => !name.endsWith("Ms"))
    )
  );
}

/** The outcome of each event, in order. */
function outcomes(events: readonly Diagnostic[]) {
  return events.map(({ outcome }) => outcome);
}

type LockCall = <T>(run: () => Promise<T>, count: number) => Promise<T>;

/** Wrap `inner` so `around` decides how each Resource Lock, numbered from 1, runs. */
function locking(inner: Raw, around: LockCall): Raw {
  return defineAdapter<undefined, "records">((s) => {
    const bound = inner(s);
    let count = 0;

    return {
      ...bound,
      withResourceLock: async (id, work) => {
        count += 1;

        return await around(
          async () => await bound.withResourceLock(id, work),
          count
        );
      },
    };
  });
}

/** Wrap `inner` so the first unit of each lock rolls back after its work succeeds, then `next` decides: rerun, or reject. */
function failingCommit(inner: Raw, next: "rerun" | "reject", reason: Error) {
  return defineAdapter<undefined, "records">((s) => {
    const bound = inner(s);

    return {
      ...bound,
      withResourceLock: async (id, work) => {
        try {
          return await bound.withResourceLock(id, async (locked) => {
            await work(locked);

            // Memory rolls back what the work wrote.
            throw reason;
          });
        } catch (error) {
          if (error !== reason || next === "reject") {
            throw error;
          }

          return await bound.withResourceLock(id, work);
        }
      },
    };
  });
}

/** An Adapter over which each of the first `times` locks after a seeded write first moves the row away and back. */
async function churned(target: "booking" | "block", times: number) {
  const inner = memoryAdapter();
  const outside = createScheduler({ adapter: inner, schema });

  const { id: bookingId } = unwrap(await outside.book(slot));

  const { id: blockId } = unwrap(
    await outside.blocks.create({
      end: at(5),
      resourceId: room,
      start: at(4),
    })
  );

  const adapter = locking(inner, async (run, count) => {
    if (target === "booking" && count <= times) {
      unwrap(
        await outside.reschedule({
          ...slot,
          id: bookingId,
          resourceId: count % 2 === 1 ? other : room,
        })
      );
    }

    return await run();
  });

  // A Block keeps its Resource, so its compare-and-set is what reports the change.
  const stale = defineAdapter<undefined, "records">((s) => {
    const bound = adapter(s);
    let updates = 0;

    return {
      ...bound,
      withResourceLock: async (id, work) =>
        await bound.withResourceLock(
          id,
          async (locked) =>
            await work({
              ...locked,
              updateRecord: async (table, params) => {
                updates += 1;

                return target === "block" && updates <= times
                  ? { ok: false, reason: "changed" }
                  : await locked.updateRecord(table, params);
              },
            })
        ),
    };
  });

  return { adapter: stale, blockId, bookingId };
}

/** `[rowAttempt, callback number, outcome]` of each event. */
function attempts(events: readonly Diagnostic[]) {
  return events.map((e) => [
    e.rowAttempt,
    e.phase === "transaction" ? e.callbackCount : e.callbackAttempt,
    e.outcome,
  ]);
}

describe("a scheduler's onDiagnostic", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("gets a write's entry and committed summary, for built-in and Plugin Actions", async () => {
    const { events, onDiagnostic } = recorder();
    const scheduler = schedulerOver(memoryAdapter(), onDiagnostic);

    unwrap(await scheduler.book(slot));
    unwrap(await scheduler.notes.add({ resourceId: room, text: "hi" }));

    expect(events).toStrictEqual(
      ["book", "notes.add"].flatMap((action) => [
        {
          action,
          callbackAttempt: 1,
          elapsedMs: anyMs,
          outcome: "entered",
          phase: "transactionEntry",
        },
        {
          action,
          callbackCount: 1,
          durationMs: anyMs,
          firstEntryMs: anyMs,
          outcome: "committed",
          phase: "transaction",
        },
      ])
    );
  });

  it("left out, keeps a write silent", async () => {
    const logged = vi.spyOn(console, "log").mockImplementation(() => {});
    const scheduler = createScheduler({ adapter: memoryAdapter(), schema });

    unwrap(await scheduler.book(slot));

    expect(logged).not.toHaveBeenCalled();
  });

  it("gets nothing from a read, or a write refused before its transaction", async () => {
    const { events, onDiagnostic } = recorder();
    const scheduler = schedulerOver(memoryAdapter(), onDiagnostic);

    unwrap(await scheduler.notes.list({ resourceId: room }));
    const invalid = await scheduler.book({ ...slot, end: at(-1) });

    const missing = await scheduler.blocks.delete({
      // SAFETY: a well-formed id that no Block has.
      id: "0190a000-0000-7000-8000-000000000000" as never,
    });

    expect([invalid.ok, missing.ok]).toStrictEqual([false, false]);
    expect(events).toStrictEqual([]);
  });
});

describe("a call's onDiagnostic", () => {
  it("replaces the scheduler's for that call only, while calls overlap", async () => {
    const shared = recorder();
    const first = recorder();
    const second = recorder();
    const all = Promise.withResolvers<undefined>();
    let entered = 0;

    // Every after-commit Hook waits until all three calls have reached theirs.
    const gate = hook("afterCommit", async () => {
      entered += 1;

      if (entered === 3) {
        all.resolve(undefined);
      }

      await all.promise;
      throw new Error("mail server down");
    });

    const scheduler = schedulerOver(memoryAdapter(), shared.onDiagnostic, [
      gate,
    ]);

    const results = await Promise.all([
      scheduler.book(slot, { onDiagnostic: first.onDiagnostic }),
      scheduler.notes.add(
        { resourceId: other, text: "hi" },
        { onDiagnostic: second.onDiagnostic }
      ),
      scheduler.blocks.create(
        { end: at(5), resourceId: room, start: at(4) },
        {}
      ),
    ]);

    expect(results.every(({ ok }) => ok)).toBeTruthy();

    for (const [{ events }, action] of [
      [first, "book"],
      [second, "notes.add"],
      [shared, "blocks.create"],
    ] as const) {
      expect(events.map((e) => [e.action, e.outcome])).toStrictEqual([
        [action, "entered"],
        [action, "committed"],
        [action, "failed"],
      ]);
    }
  });

  it("works next to `also`, on every built-in write", async () => {
    const shared = recorder();
    const { events, onDiagnostic } = recorder();
    const scheduler = schedulerOver(memoryAdapter(), shared.onDiagnostic);
    const options = { onDiagnostic };

    const booked = unwrap(
      await scheduler.book(
        { ...slot, also: () => ({ ok: true, value: "paid" }) },
        options
      )
    );

    unwrap(
      await scheduler.reschedule(
        { end: at(3), id: booked.id, start: at(2) },
        options
      )
    );
    unwrap(
      await scheduler.transition(
        { from: "booked", id: booked.id, to: "noShow" },
        options
      )
    );
    const { id } = unwrap(await scheduler.book(slot, options));
    unwrap(await scheduler.cancel({ id }, options));

    expect(booked.also).toBe("paid");
    expect(
      events.filter((e) => e.phase === "transaction").map((e) => e.action)
    ).toStrictEqual(["book", "reschedule", "transition", "book", "cancel"]);
    expect(shared.events).toStrictEqual([]);
  });

  it("isn't shared by an ambient request logger read in one scheduler-wide handler", async () => {
    const request = new AsyncLocalStorage<Diagnostic[]>();

    const scheduler = schedulerOver(
      memoryAdapter(),
      (event) => {
        request.getStore()?.push(event);
      },
      [
        hook("afterCommit", () => {
          throw new Error("mail server down");
        }),
      ]
    );

    const seen = await Promise.all(
      Array.from({ length: 12 }, async (_, i) => {
        const events: Diagnostic[] = [];

        await request.run(events, async () => {
          unwrap(
            await scheduler.book({
              ...slot,
              end: at(2 * i + 1),
              start: at(2 * i),
            })
          );
        });

        return outcomes(events);
      })
    );

    expect(seen).toStrictEqual(
      Array.from({ length: 12 }, () => ["entered", "committed", "failed"])
    );
  });
});

describe("a transaction summary", () => {
  it("counts no entry when the Adapter fails before the work, and keeps its error", async () => {
    const { events, onDiagnostic } = recorder();
    const down = new Error("pool exhausted");

    const scheduler = schedulerOver(
      locking(memoryAdapter(), async () => await Promise.reject(down)),
      onDiagnostic
    );

    const result = await scheduler.book(slot);

    expect(result).toMatchObject({ error: { cause: down }, ok: false });
    expect(events).toStrictEqual([
      {
        action: "book",
        callbackCount: 0,
        durationMs: anyMs,
        outcome: "failed",
        phase: "transaction",
      },
    ]);
  });

  it("is failed when the commit is, though the work succeeded, and runs no after-commit Hook", async () => {
    const { events, onDiagnostic } = recorder();
    const after = vi.fn<() => void>();
    const inner = memoryAdapter();
    const lost = new Error("connection lost at commit");

    const scheduler = schedulerOver(
      failingCommit(inner, "reject", lost),
      onDiagnostic,
      [hook("afterCommit", after)]
    );

    const result = await scheduler.book(slot);

    expect(result).toMatchObject({ error: { cause: lost }, ok: false });
    expect(outcomes(events)).toStrictEqual(["entered", "failed"]);
    expect(after).not.toHaveBeenCalled();
    // The slot is still free.
    await expect(
      createScheduler({ adapter: inner, schema }).book(slot)
    ).resolves.toMatchObject({ ok: true });
  });

  it("is failed on a conflict, a veto and an in-transaction throw, each reaching the caller as before", async () => {
    const { events, onDiagnostic } = recorder();
    const boom = new Error("boom");
    const inner = memoryAdapter();
    const scheduler = schedulerOver(inner, onDiagnostic);

    const throwing = schedulerOver(inner, onDiagnostic, [
      hook("inTransaction", () => {
        throw boom;
      }),
    ]);

    const free = { ...slot, end: at(3), start: at(2) };

    unwrap(await scheduler.book(slot));
    events.length = 0;

    await expect(scheduler.book(slot)).resolves.toMatchObject({
      error: { _tag: "SlotConflict" },
      ok: false,
    });
    await expect(
      scheduler.book({
        ...free,
        also: () => ({ error: "no credits", ok: false }),
      })
    ).resolves.toStrictEqual({
      error: { _tag: "Vetoed", reason: "no credits" },
      ok: false,
    });
    await expect(throwing.book(free)).rejects.toBe(boom);

    expect(outcomes(events)).toStrictEqual([
      "entered",
      "failed",
      "entered",
      "failed",
      "entered",
      "failed",
    ]);
    await expect(scheduler.book(free)).resolves.toMatchObject({ ok: true });
  });

  it("is noOp on a repeat cancel, which runs no `also` and no Hook", async () => {
    const { events, onDiagnostic } = recorder();
    const ran = vi.fn<() => void>();
    const inner = memoryAdapter();
    const plain = createScheduler({ adapter: inner, schema });
    const { id } = unwrap(await plain.book(slot));

    unwrap(await plain.cancel({ id }));

    const scheduler = schedulerOver(inner, onDiagnostic, [
      hook("inTransaction", ran),
      hook("afterCommit", ran),
    ]);

    const repeat = await scheduler.cancel({
      also: () => {
        ran();

        return { ok: true, value: null };
      },
      id,
    });

    expect(unwrap(repeat).alreadyCancelled).toBeTruthy();
    expect(ran).not.toHaveBeenCalled();
    expect(untimed(events)).toStrictEqual([
      {
        action: "cancel",
        callbackAttempt: 1,
        outcome: "entered",
        phase: "transactionEntry",
        rowAttempt: 1,
      },
      {
        action: "cancel",
        callbackCount: 1,
        outcome: "noOp",
        phase: "transaction",
        rowAttempt: 1,
      },
    ]);
  });

  it("covers every Adapter rerun, and only the committed one's Hooks run", async () => {
    const { events, onDiagnostic } = recorder();
    let hooks = 0;

    const scheduler = schedulerOver(
      failingCommit(memoryAdapter(), "rerun", new Error("deadlock")),
      onDiagnostic,
      [
        hook("afterCommit", () => {
          hooks += 1;
          throw new Error("mail server down");
        }),
      ]
    );

    unwrap(await scheduler.notes.add({ resourceId: room, text: "hi" }));

    const [first, , summary] = events;

    expect(untimed(events)).toStrictEqual([
      {
        action: "notes.add",
        callbackAttempt: 1,
        outcome: "entered",
        phase: "transactionEntry",
      },
      {
        action: "notes.add",
        callbackAttempt: 2,
        outcome: "entered",
        phase: "transactionEntry",
      },
      {
        action: "notes.add",
        callbackCount: 2,
        outcome: "committed",
        phase: "transaction",
      },
      {
        action: "notes.add",
        callbackAttempt: 2,
        failure: "defect",
        outcome: "failed",
        phase: "afterCommit",
      },
    ]);
    expect(summary).toHaveProperty(
      "firstEntryMs",
      first?.phase === "transactionEntry" ? first.elapsedMs : null
    );
    expect(hooks).toBe(1);
    expect(
      unwrap(await scheduler.notes.list({ resourceId: room }))
    ).toHaveLength(1);
  });
});

describe("a row that an outside write changes", () => {
  const once = [
    [1, 1, "entered"],
    [1, 1, "rowChanged"],
    [2, 1, "entered"],
    [2, 1, "committed"],
    [2, 1, "failed"],
  ];

  const failingHook = hook("afterCommit", () => {
    throw new Error("mail server down");
  });

  it("numbers each attempt on a Booking and a Block, restarting the callback count", async () => {
    for (const target of ["booking", "block"] as const) {
      const { events, onDiagnostic } = recorder();
      const { adapter, blockId, bookingId } = await churned(target, 1);
      const scheduler = schedulerOver(adapter, onDiagnostic, [failingHook]);

      const result = await (target === "booking"
        ? scheduler.cancel({ id: bookingId })
        : scheduler.blocks.update({ end: at(6), id: blockId, start: at(5) }));

      expect(result.ok).toBeTruthy();
      expect(attempts(events)).toStrictEqual(once);
    }
  });

  it("stops after three attempts, with the same AdapterError", async () => {
    const { events, onDiagnostic } = recorder();
    const { adapter, bookingId } = await churned("booking", 99);

    const result = await schedulerOver(adapter, onDiagnostic).cancel({
      id: bookingId,
    });

    expect(result).toMatchObject({
      error: { _tag: "AdapterError" },
      ok: false,
    });
    expect(attempts(events)).toStrictEqual(
      [1, 2, 3].flatMap((n) => [
        [n, 1, "entered"],
        [n, 1, "rowChanged"],
      ])
    );
  });

  it("isn't what an `also` refusing with a lookalike `Retry` means", async () => {
    const { events, onDiagnostic } = recorder();
    const inner = memoryAdapter();
    const scheduler = schedulerOver(inner, onDiagnostic);
    const { id } = unwrap(await scheduler.book(slot));

    events.length = 0;

    const result = await scheduler.cancel({
      also: () => ({ error: { _tag: "Retry" }, ok: false }),
      id,
    });

    expect(result).toStrictEqual({
      error: { _tag: "Vetoed", reason: { _tag: "Retry" } },
      ok: false,
    });
    expect(attempts(events)).toStrictEqual([
      [1, 1, "entered"],
      [1, 1, "failed"],
    ]);
  });
});

describe("a failed after-commit Hook", () => {
  it("is reported once to the handler and not logged; the next Hook runs and the write succeeds", async () => {
    const logged = vi.spyOn(console, "log").mockImplementation(() => {});
    const { events, onDiagnostic } = recorder();
    const next = vi.fn<() => void>();

    const scheduler = schedulerOver(memoryAdapter(), onDiagnostic, [
      hook("afterCommit", () => {
        throw new Error("mail server down");
      }),
      hook("afterCommit", next),
    ]);

    unwrap(await scheduler.book(slot));

    expect(events.at(-1)).toStrictEqual({
      action: "book",
      callbackAttempt: 1,
      failure: "defect",
      outcome: "failed",
      phase: "afterCommit",
    });
    expect(events).toHaveLength(3);
    expect(next).toHaveBeenCalledOnce();
    expect(logged).not.toHaveBeenCalled();
  });
});

describe("privacy", () => {
  it("hands over only the documented fields, never ids, Developer Fields, vetoes or error details", async () => {
    const { events, onDiagnostic } = recorder();
    const secret = "SENTINEL";
    const provider = new Error(secret, { cause: { body: secret } });
    const inner = memoryAdapter();

    const scheduler = schedulerOver(inner, onDiagnostic, [
      hook("afterCommit", async () => {
        await Promise.reject(provider);
      }),
    ]);

    const booked = unwrap(
      await scheduler.book({ ...slot, fields: { note: secret } })
    );

    await scheduler.cancel({
      also: () => ({ error: { _tag: secret, secret }, ok: false }),
      id: booked.id,
    });

    const down = schedulerOver(
      locking(inner, async () => await Promise.reject(provider)),
      onDiagnostic
    );

    await down.cancel({ id: booked.id });

    const allowed = new Set([
      "book",
      "cancel",
      "transactionEntry",
      "transaction",
      "afterCommit",
      "entered",
      "committed",
      "failed",
      "defect",
    ]);

    expect(events).toHaveLength(6);
    expect(
      events
        .flatMap((event): unknown[] => Object.values(event))
        .filter((v) => !Number.isFinite(v) && !allowed.has(String(v)))
    ).toStrictEqual([]);
  });
});

describe("a broken handler", () => {
  const cases: readonly (readonly [string, () => void | Promise<void>])[] = [
    [
      "rejecting",
      async () => {
        await Promise.reject(new Error("sink down"));
      },
    ],
    [
      "throwing",
      () => {
        throw new Error("sink down");
      },
    ],
    // The write must not wait for it.
    [
      "never settling",
      async () => {
        await Promise.withResolvers<undefined>().promise;
      },
    ],
  ];

  it.each(cases)(
    "(%s) changes nothing: one write, every Hook, the same results, and nothing logged",
    async (_name, onDiagnostic) => {
      const logged = vi.spyOn(console, "log").mockImplementation(() => {});
      const unhandled = vi.fn<() => void>();
      const next = vi.fn<() => void>();

      process.on("unhandledRejection", unhandled);

      // oxlint-disable-next-line typescript/strict-void-return, typescript/no-misused-promises -- TypeScript lets an async handler through: the case under test.
      const scheduler = schedulerOver(memoryAdapter(), onDiagnostic, [
        hook("afterCommit", () => {
          throw new Error("mail server down");
        }),
        hook("afterCommit", next),
      ]);

      const first = await scheduler.book(slot);
      const second = await scheduler.book(slot);

      // Node reports unhandled rejections after the microtasks.
      await setImmediate();
      process.off("unhandledRejection", unhandled);

      expect(first.ok).toBeTruthy();
      expect(second).toMatchObject({
        error: { _tag: "SlotConflict" },
        ok: false,
      });
      expect(next).toHaveBeenCalledOnce();
      expect(unhandled).not.toHaveBeenCalled();
      expect(logged).not.toHaveBeenCalled();
    }
  );
});
