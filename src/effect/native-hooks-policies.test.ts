// oxlint-disable max-classes-per-file -- one service class per schema under test.
import {
  Cause,
  Context,
  Effect,
  Exit,
  Fiber,
  Layer,
  Logger,
  References,
} from "effect";
import type { Scope } from "effect";
import { TestClock } from "effect/testing";
import { assert, describe, expect, expectTypeOf, it } from "vitest";

import { defineAdapter } from "../adapter/contract.js";
import type { Adapter } from "../adapter/contract.js";
import { mintBookingId } from "../framework/booking-id.js";
import {
  column,
  createScheduler,
  defineHook as definePlainHook,
  definePolicy as definePlainPolicy,
  defineSchema,
} from "../index.js";
import type {
  AdapterError,
  Booking,
  Diagnostic,
  PolicyViolation,
} from "../index.js";
import { memoryAdapter } from "../memory/index.js";
import { uuidIdResources } from "../test-utils/conformance-schemas.js";
import { Scheduler, defineHook, definePlugin, definePolicy } from "./index.js";
import type { PolicyLoadError, TxOf } from "./index.js";

const schema = defineSchema({
  booking: {},
  resource: { idType: column.uuid() },
});

const [room] = uuidIdResources;

type Tx = TxOf<ReturnType<typeof memoryAdapter>>;

/** `hours` from 09:00 Monday 3 June 2030 UTC, as Instants. */
function at(hours: number): Temporal.Instant {
  return Temporal.Instant.from("2030-06-03T09:00:00Z").add({ hours });
}

const slot = { end: at(1), resourceId: room, start: at(0) };

interface MailerError {
  readonly _tag: "MailerError";
}

/** A developer service a Hook needs. */
const Mailer = Context.Service<{
  readonly send: (id: string) => Effect.Effect<void, MailerError>;
}>("test/Mailer");

interface CreditsUnavailable {
  readonly _tag: "CreditsUnavailable";
}

/** A developer service a Policy needs. */
const Credits = Context.Service<{
  readonly remaining: (
    resourceId: string
  ) => Effect.Effect<number, CreditsUnavailable>;
}>("test/Credits");

/** A Mailer that records each id it sends, and how often it was built. */
function mailerLayer(sent: string[], built: { count: number }) {
  return Layer.effect(
    Mailer,
    Effect.sync(() => {
      built.count += 1;

      return {
        send: (id: string) =>
          Effect.sync(() => {
            sent.push(id);
          }),
      };
    })
  );
}

/** Credits that answer `left`, or fail when `left` is `null`. */
function creditsLayer(left: number | null) {
  return Layer.succeed(Credits, {
    remaining: () =>
      left === null
        ? Effect.fail<CreditsUnavailable>({ _tag: "CreditsUnavailable" })
        : Effect.succeed(left),
  });
}

const adapter = memoryAdapter();

/** Wrap `inner` so a locked `getBooking` rejects with `thrown`. */
function failingGetBooking(
  inner: Adapter<undefined, "records">,
  thrown: Error
): Adapter<undefined, "records"> {
  return (s) => {
    const bound = inner(s);

    return {
      ...bound,
      withResourceLock: async (resourceId, work) =>
        await bound.withResourceLock(
          resourceId,
          async (locked) =>
            await work({
              ...locked,
              getBooking: async () => await Promise.reject(thrown),
            })
        ),
    };
  };
}

const creditLimit = definePolicy(
  schema,
  { appliesTo: ["book"], name: "creditLimit" },
  Effect.gen(function* makeCreditLimit() {
    const credits = yield* Credits;

    return ({ resourceId }) => credits.remaining(resourceId);
  }),
  (_candidate, left) => (left > 0 ? null : { left })
);

const confirm = defineHook(
  schema,
  adapter,
  { appliesTo: ["book"], when: "afterCommit" },
  Effect.gen(function* makeConfirm() {
    const mailer = yield* Mailer;

    return ({ booking }) => mailer.send(booking.id);
  })
);

const policies = [creditLimit] as const;

class AppScheduler extends Scheduler<
  AppScheduler,
  typeof schema,
  Tx,
  typeof policies
>()("test/NativeAppScheduler") {}

interface LogEntry {
  readonly failure: unknown;
  readonly logLevel: string;
  readonly cause: Cause.Cause<unknown>;
}

/** A Logger layer, in place of the default one, that records each entry into `into`. */
function capturing(into: LogEntry[]) {
  return Logger.layer([
    Logger.make(({ cause, fiber, logLevel }) => {
      into.push({
        cause,
        failure: fiber.getRef(References.CurrentLogAnnotations)[
          "fasti.failure"
        ],
        logLevel,
      });
    }),
  ]);
}

/** Run `use` against AppScheduler over a fresh Adapter, with Credits `left` and a recording Mailer, to its Exit. */
async function run<A, E>(
  use: (s: AppScheduler["Service"]) => Effect.Effect<A, E>,
  options: {
    readonly left?: number | null;
    readonly hooks?: readonly (typeof confirm)[];
  } = {}
) {
  const sent: string[] = [];
  const built = { count: 0 };
  const fresh = memoryAdapter();

  const exit = await Effect.runPromiseExit(
    Effect.gen(function* useScheduler() {
      return yield* use(yield* AppScheduler);
    }).pipe(
      Effect.provide(
        AppScheduler.layer({
          adapter: fresh,
          hooks: options.hooks ?? [confirm],
          policies,
          schema,
        }).pipe(
          Layer.provide(
            Layer.merge(
              mailerLayer(sent, built),
              creditsLayer(options.left === undefined ? 3 : options.left)
            )
          )
        )
      )
    )
  );

  return { adapter: fresh, built, exit, sent };
}

describe("Effect-native Hooks and Policies", () => {
  it("use the app's services with no nested runtime: the Layer needs them, and builds each once", async () => {
    const live = AppScheduler.layer({
      adapter,
      hooks: [confirm],
      policies,
      schema,
    });

    expectTypeOf(live).toEqualTypeOf<
      Layer.Layer<
        AppScheduler,
        never,
        | Context.Service.Identifier<typeof Credits>
        | Context.Service.Identifier<typeof Mailer>
      >
    >();

    const replaced: string[] = [];

    const { built, exit, sent } = await run((s) =>
      Effect.all([
        s.book(slot),
        // The caller's own Mailer can't replace the one the Hook captured.
        s.book({ ...slot, end: at(3), start: at(2) }).pipe(
          Effect.provideService(Mailer, {
            send: (id) =>
              Effect.sync(() => {
                replaced.push(id);
              }),
          })
        ),
      ])
    );

    assert(Exit.isSuccess(exit), "expected both bookings");

    expect(sent).toStrictEqual(exit.value.map((b) => b.id));
    expect(replaced).toStrictEqual([]);
    expect(built.count).toBe(1);
  });

  it("infer the same Policy from `Effect.map` as from `Effect.gen`", () => {
    const viaMap = definePolicy(
      schema,
      { appliesTo: ["book"], name: "creditLimit" },
      Effect.map(
        Effect.service(Credits),
        (credits) =>
          ({ resourceId }) =>
            credits.remaining(resourceId)
      ),
      (_candidate, left) => (left > 0 ? null : { left })
    );

    expectTypeOf(viaMap).toEqualTypeOf(creditLimit);
  });

  it("refuse through `check` on a service's data, and report the waived detail under `relax`", async () => {
    const { exit } = await run(
      (s) =>
        Effect.all([
          Effect.flip(s.book(slot)),
          s.book({ ...slot, relax: ["creditLimit"] }),
        ]),
      { left: 0 }
    );

    assert(Exit.isSuccess(exit), "expected the refusal, then the waiver");
    const [refusal, waived] = exit.value;

    expect(refusal).toStrictEqual({
      _tag: "PolicyViolation",
      violations: [{ detail: { left: 0 }, policy: "creditLimit" }],
    });
    expect(waived.waived).toStrictEqual([
      { detail: { left: 0 }, policy: "creditLimit" },
    ]);

    expectTypeOf(waived.waived).toEqualTypeOf<
      readonly {
        readonly policy: "creditLimit";
        readonly detail: { left: number };
      }[]
    >();
  });

  it("fail a write as a named PolicyLoadError on a load failure, even relaxed, and store nothing", async () => {
    const {
      adapter: used,
      exit,
      sent,
    } = await run(
      (s) =>
        Effect.all([
          Effect.flip(s.book(slot)),
          Effect.flip(s.book({ ...slot, relax: ["creditLimit"] })),
        ]),
      { left: null }
    );

    const failed: PolicyLoadError<"creditLimit", CreditsUnavailable> = {
      _tag: "PolicyLoadError",
      error: { _tag: "CreditsUnavailable" },
      policy: "creditLimit",
    };

    expect(exit).toStrictEqual(Exit.succeed([failed, failed]));
    expect(sent).toStrictEqual([]);
    await expect(
      used(schema).listBookings({
        overlapping: { from: at(-24), to: at(24) },
        resourceId: room,
      })
    ).resolves.toStrictEqual([]);
  });

  it("type the load failure on the Actions its Policy applies to, and only those", () => {
    type Service = AppScheduler["Service"];

    type BookFailure = Effect.Error<ReturnType<Service["book"]>>;

    type CancelFailure = Effect.Error<ReturnType<Service["cancel"]>>;

    expectTypeOf<
      Extract<BookFailure, { readonly _tag: "PolicyLoadError" }>
    >().toEqualTypeOf<PolicyLoadError<"creditLimit", CreditsUnavailable>>();
    expectTypeOf<
      Extract<CancelFailure, { readonly _tag: "PolicyLoadError" }>
    >().toBeNever();
    // The last overload, with `excludeBookingId`, searches as `reschedule`, which `creditLimit` doesn't apply to.
    expectTypeOf<
      Extract<
        Effect.Error<ReturnType<Service["findSlots"]>>,
        { readonly _tag: "PolicyLoadError" }
      >
    >().toBeNever();

    function searchAsBook(s: Service) {
      return s.findSlots({
        duration: 60,
        from: at(0),
        interval: 60,
        resourceId: room,
        timezone: "UTC",
        to: at(1),
      });
    }

    expectTypeOf<
      Extract<
        Effect.Error<ReturnType<typeof searchAsBook>>,
        { readonly _tag: "PolicyLoadError" }
      >
    >().toEqualTypeOf<PolicyLoadError<"creditLimit", CreditsUnavailable>>();
  });

  it("distinguish a foreign AdapterError from a Policy error with the same tag", async () => {
    // oxlint-disable-next-line typescript/no-unsafe-class-instance-assignment -- a lookalike the constructor didn't make is what this test is about.
    const foreign = Object.assign(new Error("The Adapter failed."), {
      _tag: "AdapterError",
      cause: new Error("db down"),
      name: "AdapterError",
      reason: "ResourceLockTimeout",
    } as const) satisfies AdapterError;

    const custom = { _tag: "AdapterError", offline: true } as const;

    const inner = memoryAdapter();
    const reasons: unknown[] = [];

    const recording = defineAdapter<Tx, "records">((s) => {
      const bound = inner(s);

      return {
        ...bound,
        async withResourceLock(resourceId, work) {
          try {
            return await bound.withResourceLock(resourceId, work);
          } catch (error) {
            reasons.push(error);
            throw error;
          }
        },
      };
    });

    function bookWith<E>(failure: E) {
      const policy = definePolicy(
        schema,
        { appliesTo: ["book"], name: "remote" },
        () => Effect.fail(failure),
        () => null
      );

      class Remote extends Scheduler<
        Remote,
        typeof schema,
        Tx,
        readonly [typeof policy]
      >()("test/Remote") {}

      return Remote.use((scheduler) => scheduler.book(slot)).pipe(
        Effect.flip,
        Effect.provide(
          Remote.layer({ adapter: recording, policies: [policy], schema })
        )
      );
    }

    const failed = bookWith(foreign);

    expectTypeOf<
      Extract<Effect.Success<typeof failed>, { _tag: "PolicyLoadError" }>
    >().toBeNever();

    await expect(Effect.runPromise(failed)).resolves.toBe(foreign);
    expect(reasons).toStrictEqual([foreign.cause]);

    await expect(Effect.runPromise(bookWith(custom))).resolves.toStrictEqual({
      _tag: "PolicyLoadError",
      error: custom,
      policy: "remote",
    });
  });

  it("turn an AdapterError from a version without `reason` into one of reason Unknown", async () => {
    const legacy = Object.assign(new Error("The Adapter failed."), {
      _tag: "AdapterError",
      cause: new Error("db down"),
      name: "AdapterError",
    } as const);

    const legacyPolicies = [
      definePolicy(
        schema,
        { appliesTo: ["book"], name: "remote" },
        () => Effect.fail(legacy),
        () => null
      ),
    ] as const;

    class Older extends Scheduler<
      Older,
      typeof schema,
      Tx,
      typeof legacyPolicies
    >()("test/Older") {}

    const failed = Older.use((scheduler) => scheduler.book(slot)).pipe(
      Effect.flip,
      Effect.provide(
        Older.layer({
          adapter: memoryAdapter(),
          policies: legacyPolicies,
          schema,
        })
      )
    );

    expectTypeOf<
      Extract<Effect.Success<typeof failed>, { _tag: "PolicyLoadError" }>
    >().toBeNever();

    await expect(Effect.runPromise(failed)).resolves.toMatchObject({
      _tag: "AdapterError",
      cause: legacy.cause,
      reason: "Unknown",
    });
  });

  it("keep a read's failure an AdapterError, and give `load` only the two public reads", async () => {
    const thrown = new Error("db down");
    const keys: string[][] = [];

    const reading = definePolicy(
      schema,
      { appliesTo: ["book"], name: "reading" },
      ({ from, reads, resourceId, to }) => {
        keys.push(Object.keys(reads));

        return Effect.andThen(
          reads.listBookings({ overlapping: { from, to }, resourceId }),
          reads.getBooking(mintBookingId())
        );
      },
      (_candidate, found) => (found === null ? null : { found: true })
    );

    const readingPolicies = [reading] as const;

    class Reading extends Scheduler<
      Reading,
      typeof schema,
      Tx,
      typeof readingPolicies
    >()("test/Reading") {}

    const exit = await Effect.runPromiseExit(
      Effect.gen(function* bookReading() {
        return yield* Effect.flip((yield* Reading).book(slot));
      }).pipe(
        Effect.provide(
          Reading.layer({
            adapter: failingGetBooking(memoryAdapter(), thrown),
            policies: readingPolicies,
            schema,
          })
        )
      )
    );

    assert(Exit.isSuccess(exit), "expected the booking to fail");

    expect(exit.value).toMatchObject({ _tag: "AdapterError", cause: thrown });
    expect(keys).toStrictEqual([["getBooking", "listBookings"]]);

    expectTypeOf<
      Extract<
        Effect.Error<ReturnType<Reading["Service"]["book"]>>,
        { readonly _tag: "PolicyLoadError" }
      >
    >().toBeNever();
  });

  it("load once per search, filter `findSlots` by `check`, and fail the search on a load failure", async () => {
    let loads = 0;

    const evenHours = definePolicy(
      schema,
      { appliesTo: ["book"], name: "evenHours" },
      () =>
        Effect.sync(() => {
          loads += 1;

          return 2;
        }),
      ({ start }, every) =>
        start.toZonedDateTimeISO("UTC").hour % every === 0
          ? null
          : { odd: true }
    );

    const searchPolicies = [evenHours, creditLimit] as const;

    class Search extends Scheduler<
      Search,
      typeof schema,
      Tx,
      typeof searchPolicies
    >()("test/Search") {}

    const search = {
      duration: 60,
      from: at(0),
      interval: 60,
      resourceId: room,
      timezone: "UTC",
      to: at(4),
    };

    function layerWith(left: number | null) {
      return Search.layer({
        adapter: memoryAdapter(),
        policies: searchPolicies,
        schema,
      }).pipe(Layer.provide(creditsLayer(left)));
    }

    const found = await Effect.runPromiseExit(
      Search.use((s) => s.findSlots(search)).pipe(Effect.provide(layerWith(3)))
    );

    assert(Exit.isSuccess(found), "expected slots");

    expect(found.value.map((s) => s.start.hour)).toStrictEqual([10, 12]);
    expect(loads).toBe(1);

    const failed = await Effect.runPromiseExit(
      Search.use((s) =>
        Effect.flip(s.findSlots({ ...search, relax: ["creditLimit"] }))
      ).pipe(Effect.provide(layerWith(null)))
    );

    expect(failed).toStrictEqual(
      Exit.succeed({
        _tag: "PolicyLoadError",
        error: { _tag: "CreditsUnavailable" },
        policy: "creditLimit",
      })
    );
  });

  it("get the Developer Fields they require, in every loader form, and make a search pass them", async () => {
    const fielded = defineSchema({
      booking: {
        fields: {
          customerId: { required: true, type: column.text() },
          notes: { required: false, type: column.text() },
          paymentReference: { required: true, type: column.text() },
        },
      },
      resource: { idType: column.uuid() },
    });

    const seen: unknown[] = [];

    const noLoader = definePolicy(
      fielded,
      { appliesTo: ["book"], name: "noLoader", requiresFields: ["notes"] },
      ({ fields }) => {
        seen.push(fields);

        return null;
      }
    );

    const direct = definePolicy(
      fielded,
      {
        appliesTo: ["book", "reschedule"],
        name: "direct",
        requiresFields: ["customerId"],
      },
      ({ fields }) =>
        fields.customerId === "broken"
          ? Effect.fail<CreditsUnavailable>({ _tag: "CreditsUnavailable" })
          : Effect.succeed(fields.customerId),
      ({ fields }, loaded) => {
        seen.push(fields);

        return loaded === "A" ? { refused: fields.customerId } : null;
      }
    );

    const built = definePolicy(
      fielded,
      { appliesTo: ["book"], name: "built", requiresFields: ["customerId"] },
      Effect.gen(function* makeBuilt() {
        const credits = yield* Credits;

        return ({ fields }) => credits.remaining(fields.customerId);
      }),
      (_candidate, left) => (left > 0 ? null : { left })
    );

    const fieldPolicies = [noLoader, direct, built] as const;

    class Fielded extends Scheduler<
      Fielded,
      typeof fielded,
      Tx,
      typeof fieldPolicies
    >()("test/Fielded") {}

    const search = {
      duration: 60,
      from: at(0),
      interval: 60,
      resourceId: room,
      timezone: "UTC",
      to: at(1),
    };

    const first = { ...search, resourceIds: [room] };

    const move = { ...search, excludeBookingId: mintBookingId() };

    /** Never called: only the types are checked. */
    function untypable(s: Fielded["Service"]) {
      return [
        // @ts-expect-error -- notes is missing.
        s.findSlots({ ...search, fields: { customerId: "A" } }),
        // @ts-expect-error -- fields is missing.
        s.findFirstSlot(first),
        // @ts-expect-error -- relaxed Policies still need theirs.
        s.findSlots({ ...search, relax: ["direct", "noLoader", "built"] }),
        // @ts-expect-error -- a wrong value.
        s.findSlots({ ...search, fields: { customerId: 1, notes: null } }),
        // @ts-expect-error -- reschedule's Policies don't need notes.
        s.findSlots({ ...move, fields: { notes: null } }),
      ];
    }

    expectTypeOf(untypable).toBeFunction();

    // "B" last: its Booking takes the slot.
    const customers = ["A", "broken", "B"] as const;

    const exit = await Effect.runPromiseExit(
      Fielded.use((s) =>
        Effect.forEach(customers, (customerId) =>
          Effect.all({
            first: Effect.exit(
              s.findFirstSlot({ ...first, fields: { customerId, notes: null } })
            ),
            found: Effect.exit(
              s.findSlots({ ...search, fields: { customerId, notes: null } })
            ),
            written: Effect.exit(
              s.book({
                ...slot,
                fields: { customerId, paymentReference: "secret" },
              })
            ),
          })
        )
      ).pipe(
        Effect.provide(
          Fielded.layer({
            adapter: memoryAdapter(),
            policies: fieldPolicies,
            schema: fielded,
          }).pipe(Layer.provide(creditsLayer(3)))
        )
      )
    );

    assert(Exit.isSuccess(exit), "expected each call's own Exit");
    const [a, broken, b] = exit.value;

    const failed = Exit.fail({
      _tag: "PolicyLoadError",
      error: { _tag: "CreditsUnavailable" },
      policy: "direct",
    });

    expect(a).toStrictEqual({
      first: Exit.succeed(null),
      found: Exit.succeed([]),
      written: Exit.fail({
        _tag: "PolicyViolation",
        violations: [{ detail: { refused: "A" }, policy: "direct" }],
      }),
    });
    expect(b).toMatchObject({
      first: { value: { resourceId: room } },
      found: { value: [{ resourceId: room }] },
      written: { value: { customerId: "B" } },
    });
    expect(broken).toStrictEqual({
      first: failed,
      found: failed,
      written: failed,
    });
    expect(new Set(seen.map((f) => JSON.stringify(f)))).toStrictEqual(
      new Set(['{"notes":null}', '{"customerId":"A"}', '{"customerId":"B"}'])
    );
  });

  it("run an inline handler on `tx` in the transaction, and roll back on its defect or throw", async () => {
    const seen: unknown[] = [];
    const thrown = new Error("no");

    const typed = defineHook(
      schema,
      adapter,
      { appliesTo: ["book"], when: "inTransaction" },
      ({ booking, tx }) =>
        Effect.sync(() => {
          expectTypeOf(tx).toEqualTypeOf<Tx>();
          expectTypeOf(booking).toEqualTypeOf<Booking<typeof schema>>();

          seen.push(booking.id);
        })
    );

    const dying = defineHook(
      schema,
      adapter,
      { appliesTo: ["book"], when: "inTransaction" },
      () => Effect.die(thrown)
    );

    const throwing = defineHook(
      schema,
      adapter,
      { appliesTo: ["book"], when: "inTransaction" },
      () => {
        throw thrown;
      }
    );

    class Plain extends Scheduler<Plain, typeof schema, Tx>()("test/Plain") {}

    async function book(hooks: readonly (typeof typed)[]) {
      const fresh = memoryAdapter();

      const exit = await Effect.runPromiseExit(
        Plain.use((s) => s.book(slot)).pipe(
          Effect.provide(Plain.layer({ adapter: fresh, hooks, schema }))
        )
      );

      const stored = await fresh(schema).listBookings({
        overlapping: { from: at(-1), to: at(2) },
        resourceId: room,
      });

      return { exit, stored };
    }

    const ok = await book([typed]);

    assert(Exit.isSuccess(ok.exit), "expected the booking");

    expect(seen).toStrictEqual([ok.exit.value.id]);

    for (const hook of [dying, throwing]) {
      const failed = await book([hook]);

      assert(Exit.isFailure(failed.exit), "expected a defect");

      expect(Cause.squash(failed.exit.cause)).toBe(thrown);
      expect(failed.stored).toStrictEqual([]);
    }
  });

  it("log an after-commit typed failure, defect or self-interrupt, run the next Hook, and keep the Booking", async () => {
    const after: string[] = [];
    const logs: LogEntry[] = [];

    const failing = [
      Effect.fail<MailerError>({ _tag: "MailerError" }),
      Effect.die(new Error("boom")),
      Effect.interrupt,
    ].map((outcome) =>
      defineHook(
        schema,
        adapter,
        { appliesTo: ["book"], when: "afterCommit" },
        () => outcome
      )
    );

    const next = defineHook(
      schema,
      adapter,
      { appliesTo: ["book"], when: "afterCommit" },
      ({ booking }) =>
        Effect.sync(() => {
          after.push(booking.id);
        })
    );

    class Plain extends Scheduler<Plain, typeof schema, Tx>()("test/After") {}

    const exit = await Effect.runPromiseExit(
      Plain.use((s) => s.book(slot)).pipe(
        Effect.provide(
          Layer.merge(
            Plain.layer({
              adapter: memoryAdapter(),
              hooks: [...failing, next],
              schema,
            }),
            capturing(logs)
          )
        )
      )
    );

    assert(Exit.isSuccess(exit), "expected the booking to succeed");

    expect(after).toStrictEqual([exit.value.id]);
    expect(logs.map((l) => l.logLevel)).toStrictEqual([
      "Error",
      "Error",
      "Error",
    ]);
    // Only the kind of failure is logged, never the error.
    expect(logs.map((l) => l.failure)).toStrictEqual([
      "failure",
      "defect",
      "interrupt",
    ]);
    expect(logs.every((l) => l.cause.reasons.length === 0)).toBeTruthy();
  });

  it("pass the caller's Clock and log annotations to `load` and both Hook phases, but keep the Layer's services", async () => {
    const frozen = Temporal.Instant.from("2031-01-01T00:00:00Z");
    const seen: unknown[] = [];

    function watch(label: string) {
      return Effect.gen(function* watchContext() {
        const annotations = yield* References.CurrentLogAnnotations;
        const mailer = yield* Effect.serviceOption(Mailer);
        const span = yield* Effect.option(Effect.currentSpan);

        seen.push([
          label,
          span._tag === "Some" ? span.value.name : null,
          (yield* Effect.clockWith((c) => c.currentTimeMillis)) ===
            frozen.epochMilliseconds,
          annotations["request"],
          mailer._tag,
        ]);
      });
    }

    const watched = definePolicy(
      schema,
      { appliesTo: ["book"], name: "watched" },
      () => watch("load"),
      () => null
    );

    const ctxPolicies = [watched] as const;

    class Ctx extends Scheduler<Ctx, typeof schema, Tx, typeof ctxPolicies>()(
      "test/Ctx"
    ) {}

    const hooks = [
      defineHook(
        schema,
        adapter,
        { appliesTo: ["book"], when: "inTransaction" },
        () => Effect.orDie(watch("inTransaction"))
      ),
      defineHook(
        schema,
        adapter,
        { appliesTo: ["book"], when: "afterCommit" },
        () => watch("afterCommit")
      ),
    ];

    const exit = await Effect.runPromiseExit(
      Effect.gen(function* bookAnnotated() {
        yield* TestClock.setTime(frozen.epochMilliseconds);

        return yield* Ctx.use((s) => s.book(slot)).pipe(
          Effect.annotateLogs({ request: "r1" }),
          Effect.withSpan("request")
        );
      }).pipe(
        Effect.provide(
          Layer.merge(
            Ctx.layer({
              adapter: memoryAdapter(),
              hooks,
              policies: ctxPolicies,
              schema,
            }),
            TestClock.layer()
          )
        )
      )
    );

    assert(Exit.isSuccess(exit), "expected the booking");

    // No handler can reach a service it didn't capture at build time.
    expect(seen).toStrictEqual([
      ["load", "request", true, "r1", "None"],
      ["inTransaction", "request", true, "r1", "None"],
      ["afterCommit", "request", true, "r1", "None"],
    ]);
  });

  it("fail the Layer build with a typed setup failure, and release a scoped setup with the Layer", async () => {
    interface SetupFailed {
      readonly _tag: "SetupFailed";
    }

    const failingSetup = defineHook(
      schema,
      adapter,
      { appliesTo: ["book"], when: "afterCommit" },
      Effect.fail<SetupFailed>({ _tag: "SetupFailed" }).pipe(
        Effect.as(() => Effect.void)
      )
    );

    const log: string[] = [];

    const scoped = defineHook(
      schema,
      adapter,
      { appliesTo: ["book"], when: "afterCommit" },
      Effect.acquireRelease(
        Effect.sync(() => log.push("acquired")),
        () => Effect.sync(() => log.push("released"))
      ).pipe(Effect.as(() => Effect.void))
    );

    class Plain extends Scheduler<Plain, typeof schema, Tx>()("test/Setup") {}

    const failingLayer = Plain.layer({
      adapter: memoryAdapter(),
      hooks: [failingSetup],
      schema,
    });

    const scopedLayer = Plain.layer({
      adapter: memoryAdapter(),
      hooks: [scoped],
      schema,
    });

    expectTypeOf(failingLayer).toEqualTypeOf<Layer.Layer<Plain, SetupFailed>>();
    expectTypeOf(scopedLayer).toEqualTypeOf<Layer.Layer<Plain>>();
    expectTypeOf<
      Layer.Services<typeof scopedLayer>
    >().not.toEqualTypeOf<Scope.Scope>();

    const failed = await Effect.runPromiseExit(
      Effect.provide(
        Plain.use(() => Effect.void),
        failingLayer
      )
    );

    expect(failed).toStrictEqual(Exit.fail({ _tag: "SetupFailed" }));

    const exit = await Effect.runPromiseExit(
      Plain.use((s) => s.book(slot)).pipe(Effect.provide(scopedLayer))
    );

    assert(Exit.isSuccess(exit), "expected the booking");

    expect(log).toStrictEqual(["acquired", "released"]);
  });

  it("stop a native `load` at once when `findSlots` is interrupted", async () => {
    const started = Promise.withResolvers<undefined>();
    let interrupted = false;

    const hanging = definePolicy(
      schema,
      { appliesTo: ["book"], name: "hanging" },
      () =>
        Effect.sync(() => {
          started.resolve(undefined);
        }).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              interrupted = true;
            })
          )
        ),
      () => null
    );

    const hangingPolicies = [hanging] as const;

    class Hang extends Scheduler<
      Hang,
      typeof schema,
      Tx,
      typeof hangingPolicies
    >()("test/Hang") {}

    const exit = await Effect.runPromiseExit(
      Effect.gen(function* searchThenInterrupt() {
        const s = yield* Hang;

        const fiber = yield* Effect.forkChild(
          s.findSlots({
            duration: 60,
            from: at(0),
            interval: 60,
            resourceId: room,
            timezone: "UTC",
            to: at(2),
          })
        );

        yield* Effect.promise(async () => {
          await started.promise;
        });
        yield* Fiber.interrupt(fiber);
      }).pipe(
        Effect.provide(
          Hang.layer({
            adapter: memoryAdapter(),
            policies: hangingPolicies,
            schema,
          })
        )
      )
    );

    expect(Exit.isSuccess(exit)).toBeTruthy();
    expect(interrupted).toBeTruthy();
  });

  it("commit and run the Hooks when a waiting `book` caller is interrupted", async () => {
    const holding = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const after: string[] = [];
    const fresh = memoryAdapter();

    const hooks = [
      defineHook(
        schema,
        adapter,
        { appliesTo: ["book"], when: "inTransaction" },
        () =>
          Effect.promise(async () => {
            holding.resolve(undefined);
            await release.promise;
          })
      ),
      defineHook(
        schema,
        adapter,
        { appliesTo: ["book"], when: "afterCommit" },
        ({ booking }) =>
          Effect.sync(() => {
            after.push(booking.id);
          })
      ),
    ];

    class Waiting extends Scheduler<Waiting, typeof schema, Tx>()(
      "test/Waiting"
    ) {}

    const exit = await Effect.runPromiseExit(
      Effect.gen(function* bookThenInterrupt() {
        const fiber = yield* Effect.forkChild(Waiting.use((s) => s.book(slot)));

        yield* Effect.promise(async () => {
          await holding.promise;
        });
        yield* Fiber.interrupt(fiber);
        release.resolve(undefined);
      }).pipe(Effect.provide(Waiting.layer({ adapter: fresh, hooks, schema })))
    );

    expect(Exit.isSuccess(exit)).toBeTruthy();
    await expect.poll(() => after).toHaveLength(1);
    await expect(
      fresh(schema).listBookings({
        overlapping: { from: slot.start, to: slot.end },
        resourceId: room,
      })
    ).resolves.toMatchObject([{ id: after[0] }]);
  });

  it("mix plain and native definitions in registration order", async () => {
    const order: string[] = [];

    const hooks = [
      definePlainHook(
        schema,
        adapter,
        { appliesTo: ["book"], when: "afterCommit" },
        () => {
          order.push("plain");
        }
      ),
      defineHook(
        schema,
        adapter,
        { appliesTo: ["book"], when: "afterCommit" },
        () => Effect.sync(() => order.push("native")).pipe(Effect.asVoid)
      ),
    ];

    const closed = definePlainPolicy(
      schema,
      { appliesTo: ["book"], name: "closed" },
      () => ({ closed: true })
    );

    const mixed = [closed, creditLimit] as const;

    class Mixed extends Scheduler<Mixed, typeof schema, Tx, typeof mixed>()(
      "test/Mixed"
    ) {}

    const exit = await Effect.runPromiseExit(
      Mixed.use((s) =>
        Effect.all([
          Effect.flip(s.book(slot)),
          Effect.flip(s.book({ ...slot, relax: ["closed"] })),
        ])
      ).pipe(
        Effect.provide(
          Mixed.layer({
            adapter: memoryAdapter(),
            hooks,
            policies: mixed,
            schema,
          }).pipe(Layer.provide(creditsLayer(0)))
        )
      )
    );

    assert(Exit.isSuccess(exit), "expected two refusals");

    expect(exit.value[1]).toStrictEqual({
      _tag: "PolicyViolation",
      violations: [{ detail: { left: 0 }, policy: "creditLimit" }],
    });
    expect(exit.value[0]).toStrictEqual({
      _tag: "PolicyViolation",
      violations: [
        { detail: { closed: true }, policy: "closed" },
        { detail: { left: 0 }, policy: "creditLimit" },
      ],
    });

    expectTypeOf(exit.value[0]).toEqualTypeOf<
      | PolicyViolation<
          | { readonly policy: "closed"; readonly detail: { closed: boolean } }
          | {
              readonly policy: "creditLimit";
              readonly detail: { left: number };
            }
        >
      | Effect.Error<ReturnType<Mixed["Service"]["book"]>>
    >();
  });
});

describe(createScheduler, () => {
  it("refuses Effect-native definitions, by type and at registration", () => {
    expect(() =>
      createScheduler({
        adapter,
        // @ts-expect-error -- an Effect-native Policy needs a Scheduler class's layer.
        policies: [creditLimit],
        schema,
      })
    ).toThrow(/createScheduler takes plain Hooks and Policies/u);

    expect(() =>
      createScheduler({
        adapter,
        // @ts-expect-error -- an Effect-native Hook needs a Scheduler class's layer.
        hooks: [confirm],
        schema,
      })
    ).toThrow(/createScheduler takes plain Hooks and Policies/u);
  });
});

describe("after-commit self-interrupt", () => {
  it("logs a native Plugin Hook interrupting itself, runs the next Hook, and keeps the Booking", async () => {
    const after: string[] = [];
    const logs: LogEntry[] = [];

    const interrupting = definePlugin({
      actions: {},
      hooks: [
        {
          appliesTo: ["book"],
          run: () => Effect.interrupt,
          when: "afterCommit",
        },
      ],
      name: "interrupting",
    });

    const withPlugin = defineSchema({
      booking: {},
      plugins: [interrupting],
      resource: { idType: column.uuid() },
    });

    const fresh = memoryAdapter();

    const scheduler = createScheduler({
      adapter: fresh,
      hooks: [
        definePlainHook(
          withPlugin,
          fresh,
          { appliesTo: ["book"], when: "afterCommit" },
          ({ booking }) => {
            after.push(booking.id);
          }
        ),
      ],
      schema: withPlugin,
    });

    const booked = await Effect.runPromise(
      Effect.promise(async () => await scheduler.book(slot)).pipe(
        Effect.provide(capturing(logs))
      )
    );

    assert(booked.ok, "expected the booking to succeed");

    expect(after).toStrictEqual([booked.value.id]);
  });
});

describe("after-commit synchronous throw", () => {
  it("reports a native Plugin Hook that throws before returning an Effect, runs the next Hook, and keeps the Booking", async () => {
    const after: string[] = [];
    const events: Diagnostic[] = [];
    const secret = "synthetic provider data";

    const throwing = definePlugin({
      actions: {},
      hooks: [
        {
          appliesTo: ["book"],
          run: () => {
            throw new Error(secret);
          },
          when: "afterCommit",
        },
      ],
      name: "throwing",
    });

    const withPlugin = defineSchema({
      booking: {},
      plugins: [throwing],
      resource: { idType: column.uuid() },
    });

    const fresh = memoryAdapter();

    const scheduler = createScheduler({
      adapter: fresh,
      hooks: [
        definePlainHook(
          withPlugin,
          fresh,
          { appliesTo: ["book"], when: "afterCommit" },
          ({ booking }) => {
            after.push(booking.id);
          }
        ),
      ],
      onDiagnostic: (event) => {
        events.push(event);
      },
      schema: withPlugin,
    });

    const booked = await scheduler.book(slot);

    assert(booked.ok, "expected the booking to succeed");

    const { id } = booked.value;

    await expect(fresh(withPlugin).getBooking(id)).resolves.toMatchObject({
      id,
    });
    expect(after).toStrictEqual([id]);
    expect(events.filter(({ phase }) => phase === "transaction")).toMatchObject(
      [{ outcome: "committed" }]
    );
    // Exact: an extra field could hold the thrown error, which JSON would hide.
    expect(events.filter(({ phase }) => phase === "afterCommit")).toStrictEqual(
      [
        {
          action: "book",
          callbackAttempt: 1,
          failure: "defect",
          outcome: "failed",
          phase: "afterCommit",
        },
      ]
    );
    expect(JSON.stringify(events)).not.toContain(secret);
  });
});

/** Type-only: what the constructors refuse. Never called. */
export function refused(): void {
  definePlainHook(
    schema,
    adapter,
    { appliesTo: ["book"], when: "afterCommit" },
    // @ts-expect-error -- a plain Hook can't return an Effect: import defineHook from @fastijs/scheduler/effect.
    () => Effect.void
  );

  definePlainHook(
    schema,
    adapter,
    { appliesTo: ["book"], when: "afterCommit" },
    // @ts-expect-error -- a plain Hook cannot return a Promise of an Effect.
    async () => await Promise.resolve(Effect.void)
  );

  definePlainHook(
    schema,
    adapter,
    { appliesTo: ["book"], when: "inTransaction" },
    // @ts-expect-error -- observers return void, not a decision.
    () => false
  );

  definePlainPolicy(
    schema,
    { appliesTo: ["book"], name: "asyncCheck" },
    // @ts-expect-error -- `check` is synchronous.
    async () => await Promise.resolve(null)
  );

  definePlainPolicy(
    schema,
    { appliesTo: ["book"], name: "effectLoad" },
    // @ts-expect-error -- a plain `load` can't return an Effect, even awaited.
    async () => await Promise.resolve(Effect.succeed(1)),
    () => null
  );

  definePlainPolicy(
    schema,
    { appliesTo: ["book"], name: "unionCheck" },
    (): Promise<null> | null =>
      // @ts-expect-error -- no union branch of `check` may be a Promise.
      Math.random() > 0.5 ? null : Promise.resolve(null)
  );

  definePlainPolicy(
    schema,
    { appliesTo: ["book"], name: "unionLoad" },
    // @ts-expect-error -- no union branch of a plain `load` may be an Effect.
    () => (Math.random() > 0.5 ? 1 : Effect.succeed(1)),
    () => null
  );

  definePlainPolicy(
    schema,
    { appliesTo: ["book"], name: "annotated" },
    () => 1,
    // @ts-expect-error -- `check`'s data comes from `load`, not its annotation.
    (_candidate, data: string) => (data === "" ? null : { data })
  );

  // Nested Effects are ordinary data.
  definePlainPolicy(
    schema,
    { appliesTo: ["book"], name: "nested" },
    () => ({ later: Effect.succeed(1) }),
    () => null
  );

  definePolicy(
    schema,
    { appliesTo: ["book"], name: "promiseLoad" },
    // @ts-expect-error -- a native `load` returns an Effect, not a Promise.
    async () => await Promise.resolve(1),
    () => null
  );

  definePolicy(
    schema,
    { appliesTo: ["book"], name: "effectCheck" },
    () => Effect.succeed(1),
    // @ts-expect-error -- `check` is synchronous, in both forms.
    () => Effect.succeed(null)
  );

  definePlainPolicy(
    schema,
    { appliesTo: ["book"], name: "noData" },
    // @ts-expect-error -- with no loader, `check` gets no data.
    (_candidate, data: number) => (data > 0 ? null : { data })
  );

  defineHook(
    schema,
    adapter,
    { appliesTo: ["book"], when: "afterCommit" },
    // @ts-expect-error -- no `tx` after the commit.
    (event) => Effect.log(event.tx)
  );

  defineHook(
    schema,
    adapter,
    { appliesTo: ["book"], when: "inTransaction" },
    // @ts-expect-error -- an in-transaction handler must handle its failures.
    // @effect-diagnostics-next-line missingEffectError:off
    () => Effect.fail<MailerError>({ _tag: "MailerError" })
  );

  defineHook(
    schema,
    adapter,
    { appliesTo: ["book"], when: "afterCommit" },
    // @ts-expect-error -- a handler can't leave a service unprovided: obtain it in the building Effect.
    // @effect-diagnostics-next-line missingEffectContext:off
    () => Effect.asVoid(Effect.service(Mailer))
  );

  defineHook(
    schema,
    adapter,
    // @ts-expect-error -- not a write Action.
    { appliesTo: ["findSlots"], when: "afterCommit" },
    () => Effect.void
  );

  void Effect.runPromise(
    // @ts-expect-error -- the Layer needs Credits and Mailer.
    // @effect-diagnostics-next-line missingEffectContext:off
    Effect.provide(
      AppScheduler.use(() => Effect.void),
      AppScheduler.layer({ adapter, hooks: [confirm], policies, schema })
    )
  );
}
