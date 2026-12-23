// oxlint-disable max-classes-per-file -- one service class per schema under test.
import { Cause, Effect, Exit, Fiber, Layer, Logger, References } from "effect";
import type { LogLevel } from "effect";
import { TestClock } from "effect/testing";
import { assert, describe, expect, it } from "vitest";

import { defineAdapter } from "../adapter/contract.js";
import { column, defineSchema } from "../index.js";
import type { PluginResourceId } from "../index.js";
import { memoryAdapter } from "../memory/index.js";
import { uuidIdResources } from "../test-utils/conformance-schemas.js";
import { Scheduler, defineHook, definePlugin } from "./index.js";
import type { TxOf } from "./index.js";

const schema = defineSchema({
  booking: { fields: { note: { required: false, type: column.text() } } },
  resource: { idType: column.uuid() },
});

const [room] = uuidIdResources;

/** Any time: only a test Clock fixes one. */
const anyMs: unknown = expect.any(Number);

type Tx = TxOf<ReturnType<typeof memoryAdapter>>;

/** `hours` from 09:00 Monday 3 June 2030 UTC, as Instants. */
function at(hours: number): Temporal.Instant {
  return Temporal.Instant.from("2030-06-03T09:00:00Z").add({ hours });
}

const slot = { end: at(1), resourceId: room, start: at(0) };

/** Types `defineHook`'s `tx` only; each test's scheduler gets a fresh one. */
const adapter = memoryAdapter();

class AppScheduler extends Scheduler<AppScheduler, typeof schema, Tx>()(
  "test/DiagnosedScheduler"
) {}

/** An after-commit Hook on `action`. */
function afterCommit(
  action: "book" | "cancel",
  handle: () => Effect.Effect<void, unknown>
) {
  return defineHook(
    schema,
    adapter,
    { appliesTo: [action], when: "afterCommit" },
    handle
  );
}

/** A log entry as {@link capturing} records it: everything a Logger sees of it. */
interface LogEntry {
  readonly annotations: typeof References.CurrentLogAnnotations.Service;
  readonly cause: Cause.Cause<unknown>;
  readonly logLevel: LogLevel.LogLevel;
  readonly message: unknown;
}

/** A Logger layer, in place of the default one, that records each entry into `into`. */
function capturing(into: LogEntry[]) {
  return Logger.layer([
    Logger.make(({ cause, fiber, logLevel, message }) => {
      into.push({
        annotations: fiber.getRef(References.CurrentLogAnnotations),
        cause,
        logLevel,
        message,
      });
    }),
  ]);
}

const debug = Layer.succeed(References.MinimumLogLevel, "Debug");

interface RunOptions {
  readonly adapter?: ReturnType<typeof memoryAdapter>;
  readonly hooks?: readonly ReturnType<typeof afterCommit>[];
  readonly env?: Layer.Layer<never>;
}

/** Run `use` against AppScheduler with `options`, logging to `logs`, to its Exit. */
async function run<A, E>(
  logs: LogEntry[],
  use: (s: AppScheduler["Service"]) => Effect.Effect<A, E>,
  { adapter: raw = memoryAdapter(), env = debug, hooks = [] }: RunOptions = {}
) {
  return await Effect.runPromiseExit(
    AppScheduler.use(use).pipe(
      Effect.annotateLogs({ request: "r1" }),
      Effect.withSpan("request"),
      Effect.provide(
        Layer.mergeAll(
          AppScheduler.layer({ adapter: raw, hooks, schema }),
          capturing(logs),
          env
        )
      )
    )
  );
}

describe("Effect form diagnostics", () => {
  it("log entry then the committed summary at debug level, with the caller's annotations and span", async () => {
    const logs: LogEntry[] = [];
    const spans: unknown[] = [];

    const watch = Effect.gen(function* watchSpan() {
      const span = yield* Effect.orDie(Effect.currentSpan);

      spans.push(span.name);
    });

    const exit = await run(
      logs,
      (s) => s.book({ ...slot, also: () => watch }),
      {
        hooks: [afterCommit("book", () => watch)],
      }
    );

    assert(Exit.isSuccess(exit), "expected the booking to succeed");

    expect(spans).toStrictEqual(["request", "request"]);
    expect(logs).toStrictEqual([
      {
        annotations: {
          action: "book",
          "fasti.callbackAttempt": 1,
          "fasti.elapsedMs": anyMs,
          "fasti.outcome": "entered",
          "fasti.phase": "transactionEntry",
          request: "r1",
        },
        cause: Cause.empty,
        logLevel: "Debug",
        message: ["fasti: transaction entered"],
      },
      {
        annotations: {
          action: "book",
          "fasti.callbackCount": 1,
          "fasti.durationMs": anyMs,
          "fasti.firstEntryMs": anyMs,
          "fasti.outcome": "committed",
          "fasti.phase": "transaction",
          request: "r1",
        },
        cause: Cause.empty,
        logLevel: "Debug",
        message: ["fasti: transaction completed"],
      },
    ]);
  });

  it("stay silent at the default log level", async () => {
    const logs: LogEntry[] = [];

    const exit = await run(logs, (s) => s.book(slot), { env: Layer.empty });

    expect(Exit.isSuccess(exit)).toBeTruthy();
    expect(logs).toStrictEqual([]);
  });

  it("time the wait to enter and the whole transaction on the caller's Clock, without the after-commit Hooks", async () => {
    const logs: LogEntry[] = [];
    const inner = memoryAdapter();
    const asked = Promise.withResolvers<undefined>();
    const granted = Promise.withResolvers<undefined>();
    const working = Promise.withResolvers<undefined>();
    const worked = Promise.withResolvers<undefined>();

    const queued = defineAdapter<undefined, "records">((s) => {
      const bound = inner(s);

      return {
        ...bound,
        withResourceLock: async (id, work) => {
          asked.resolve(undefined);
          await granted.promise;

          return await bound.withResourceLock(id, work);
        },
      };
    });

    const exit = await run(
      logs,
      (s) =>
        Effect.gen(function* bookTimed() {
          const fiber = yield* Effect.forkChild(
            s.book({
              ...slot,
              also: () =>
                Effect.promise(async () => {
                  working.resolve(undefined);
                  await worked.promise;
                }),
            })
          );

          yield* Effect.promise(async () => {
            await asked.promise;
          });
          yield* TestClock.adjust(250);
          granted.resolve(undefined);
          yield* Effect.promise(async () => {
            await working.promise;
          });
          yield* TestClock.adjust(20);
          worked.resolve(undefined);

          return yield* Fiber.join(fiber);
        }),
      {
        adapter: queued,
        env: Layer.merge(debug, TestClock.layer()),
        hooks: [
          afterCommit("book", () => TestClock.adjust(5000)),
          afterCommit("book", () => Effect.fail("down")),
        ],
      }
    );

    expect(Exit.isSuccess(exit)).toBeTruthy();
    expect(logs.map((l) => l.annotations)).toMatchObject([
      { "fasti.elapsedMs": 250 },
      { "fasti.durationMs": 270, "fasti.firstEntryMs": 250 },
      { "fasti.phase": "afterCommit" },
    ]);
  });

  it("report an immediate entry as 0 ms, not as absent", async () => {
    const logs: LogEntry[] = [];

    await run(logs, (s) => s.book(slot), {
      env: Layer.merge(debug, TestClock.layer()),
    });

    expect(logs[1]?.annotations).toMatchObject({
      "fasti.durationMs": 0,
      "fasti.firstEntryMs": 0,
    });
  });

  it("log each failed after-commit Hook once at error level, by kind, with no cause and no detail", async () => {
    const logs: LogEntry[] = [];
    const secret = "SENTINEL";
    const provider = new Error(secret, { cause: { body: secret } });

    const exit = await run(
      logs,
      (s) => s.book({ ...slot, fields: { note: secret } }),
      {
        env: Layer.empty,
        hooks: [
          Effect.fail({ _tag: secret, provider }),
          Effect.die(provider),
          Effect.interrupt,
          // Both a typed failure and a defect: the defect wins.
          Effect.fail(secret).pipe(Effect.ensuring(Effect.die(provider))),
        ].map((outcome) => afterCommit("book", () => outcome)),
      }
    );

    expect(Exit.isSuccess(exit)).toBeTruthy();
    expect(logs).toStrictEqual(
      ["failure", "defect", "interrupt", "defect"].map((failure) => ({
        annotations: {
          action: "book",
          "fasti.callbackAttempt": 1,
          "fasti.failure": failure,
          "fasti.outcome": "failed",
          "fasti.phase": "afterCommit",
          request: "r1",
        },
        cause: Cause.empty,
        logLevel: "Error",
        message: ["fasti: an after-commit Hook failed"],
      }))
    );
  });

  it("log a refused or failed write at debug level only, without its error", async () => {
    const logs: LogEntry[] = [];
    const secret = "SENTINEL";

    const exit = await run(logs, (s) =>
      Effect.flip(
        s.book({ ...slot, also: () => Effect.fail({ _tag: secret, secret }) })
      )
    );

    expect(exit).toStrictEqual(
      Exit.succeed({ _tag: "Vetoed", reason: { _tag: secret, secret } })
    );
    expect(logs).toHaveLength(2);
    expect(logs[1]).toStrictEqual({
      annotations: {
        action: "book",
        "fasti.callbackCount": 1,
        "fasti.durationMs": anyMs,
        "fasti.firstEntryMs": anyMs,
        "fasti.outcome": "failed",
        "fasti.phase": "transaction",
        request: "r1",
      },
      cause: Cause.empty,
      logLevel: "Debug",
      message: ["fasti: transaction completed"],
    });
  });

  it("log a database failure without the driver's error, which the caller gets", async () => {
    const logs: LogEntry[] = [];
    const driver = new Error("SENTINEL", { cause: { body: "SENTINEL" } });

    const down = defineAdapter<undefined, "records">((s) => ({
      ...memoryAdapter()(s),
      withResourceLock: async () => await Promise.reject(driver),
    }));

    const exit = await run(logs, (s) => Effect.flip(s.book(slot)), {
      adapter: down,
    });

    expect(exit).toMatchObject({ value: { cause: driver } });
    expect(logs).toStrictEqual([
      {
        annotations: {
          action: "book",
          "fasti.callbackCount": 0,
          "fasti.durationMs": anyMs,
          "fasti.outcome": "failed",
          "fasti.phase": "transaction",
          request: "r1",
        },
        cause: Cause.empty,
        logLevel: "Debug",
        message: ["fasti: transaction completed"],
      },
    ]);
  });

  it("survive a Logger that throws: the write commits and every Hook runs", async () => {
    const after: string[] = [];

    const exit = await Effect.runPromiseExit(
      AppScheduler.use((s) => s.book(slot)).pipe(
        Effect.provide(
          Layer.mergeAll(
            AppScheduler.layer({
              adapter: memoryAdapter(),
              hooks: [
                afterCommit("book", () => Effect.fail("down")),
                afterCommit("book", () =>
                  Effect.sync(() => after.push("next"))
                ),
              ],
              schema,
            }),
            Logger.layer([
              Logger.make(() => {
                throw new Error("sink down");
              }),
            ]),
            debug
          )
        )
      )
    );

    expect(Exit.isSuccess(exit)).toBeTruthy();
    expect(after).toStrictEqual(["next"]);
  });

  it("don't give a write made by a Hook the row attempt of the write it follows", async () => {
    const logs: LogEntry[] = [];
    let scheduler: AppScheduler["Service"] | undefined;

    const rebook = afterCommit("cancel", () =>
      Effect.suspend(() =>
        scheduler === undefined
          ? Effect.die("no scheduler")
          : Effect.asVoid(scheduler.book(slot))
      )
    );

    const exit = await run(
      logs,
      (s) => {
        scheduler = s;

        return Effect.flatMap(s.book(slot), ({ id }) => s.cancel({ id }));
      },
      { hooks: [rebook] }
    );

    expect(Exit.isSuccess(exit)).toBeTruthy();
    expect(
      logs.map(({ annotations }) => [
        annotations["action"],
        annotations["fasti.rowAttempt"],
        annotations["fasti.outcome"],
      ])
    ).toStrictEqual([
      ["book", undefined, "entered"],
      ["book", undefined, "committed"],
      ["cancel", 1, "entered"],
      ["cancel", 1, "committed"],
      ["book", undefined, "entered"],
      ["book", undefined, "committed"],
    ]);
  });

  it("count afresh each time the same Effect runs, even at once", async () => {
    const logs: LogEntry[] = [];

    const exit = await run(logs, (s) =>
      Effect.flatMap(s.book(slot), ({ id }) => {
        const cancel = s.cancel({ id });

        return Effect.all([cancel, cancel], { concurrency: 2 });
      })
    );

    expect(Exit.isSuccess(exit)).toBeTruthy();

    const cancels = logs.filter((l) => l.annotations["action"] === "cancel");

    expect(cancels).toHaveLength(4);

    for (const { annotations } of cancels) {
      expect(annotations["fasti.rowAttempt"]).toBe(1);
      expect(
        annotations["fasti.callbackCount"] ??
          annotations["fasti.callbackAttempt"]
      ).toBe(1);
    }
  });

  it("report the write's own outcome when its caller is interrupted, and the Layer still waits for it", async () => {
    const logs: LogEntry[] = [];
    const started = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();

    const exit = await run(logs, (s) =>
      Effect.gen(function* bookInterrupted() {
        const fiber = yield* Effect.forkChild(
          s.book({
            ...slot,
            also: () =>
              Effect.promise(async () => {
                started.resolve(undefined);
                await release.promise;
              }),
          })
        );

        yield* Effect.promise(async () => {
          await started.promise;
        });
        yield* Fiber.interrupt(fiber);

        expect(logs).toHaveLength(1);

        release.resolve(undefined);
      })
    );

    expect(Exit.isSuccess(exit)).toBeTruthy();
    // `run` resolves once the Layer is released.
    expect(logs.map((l) => l.annotations["fasti.outcome"])).toStrictEqual([
      "entered",
      "committed",
    ]);
  });

  it("report no Hook failure when the caller is interrupted while a Hook runs", async () => {
    const logs: LogEntry[] = [];
    const started = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();

    await run(
      logs,
      (s) =>
        Effect.gen(function* interruptHook() {
          const fiber = yield* Effect.forkChild(s.book(slot));

          yield* Effect.promise(async () => {
            await started.promise;
          });
          yield* Fiber.interrupt(fiber);
          release.resolve(undefined);
        }),
      {
        hooks: [
          afterCommit("book", () =>
            Effect.promise(async () => {
              started.resolve(undefined);
              await release.promise;
            })
          ),
        ],
      }
    );

    expect(logs.map((l) => l.annotations["fasti.outcome"])).toStrictEqual([
      "entered",
      "committed",
    ]);
  });
});

describe("a Plugin's own failure tagged `Retry`", () => {
  it("fails the write once: it isn't fasti's changed row", async () => {
    const logs: LogEntry[] = [];

    const plugin = definePlugin({
      actions: {
        add: {
          kind: "write",
          run: (params: { readonly resourceId: PluginResourceId }, { lock }) =>
            lock(params.resourceId, () => Effect.fail({ _tag: "Retry" })),
        },
      },
      name: "lookalike",
    });

    const withPlugin = defineSchema({
      booking: {},
      plugins: [plugin],
      resource: { idType: column.uuid() },
    });

    class Lookalike extends Scheduler<Lookalike, typeof withPlugin, Tx>()(
      "test/Lookalike"
    ) {}

    const exit = await Effect.runPromiseExit(
      Lookalike.use((s) =>
        Effect.flip(s.lookalike.add({ resourceId: room }))
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            Lookalike.layer({ adapter: memoryAdapter(), schema: withPlugin }),
            capturing(logs),
            debug
          )
        )
      )
    );

    expect(exit).toStrictEqual(Exit.succeed({ _tag: "Retry" }));
    expect(logs.map((l) => l.annotations["fasti.outcome"])).toStrictEqual([
      "entered",
      "failed",
    ]);
  });
});
