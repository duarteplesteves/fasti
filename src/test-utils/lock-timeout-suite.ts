import { Effect } from "effect";
import { Client, Pool } from "pg";
import {
  afterEach,
  assert,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import type { Adapter } from "../adapter/contract.js";
import { LOCK_NAMESPACE, hasSqlState } from "../adapter/postgres-lock.js";
import type { PostgresAdapterOptions } from "../adapter/postgres-lock.js";
import { Scheduler } from "../effect/index.js";
import { createScheduler, defineHook, definePolicy } from "../index.js";
import type { AdapterError, Diagnostic } from "../index.js";
import {
  textIdResources,
  textIdSchema,
  uuidIdResources,
  uuidIdSchema,
} from "./conformance-schemas.js";
import { unwrap } from "./results.js";

const schema = uuidIdSchema;
const [room] = uuidIdResources;
const bookings = schema.names.tables.booking;
const relax = ["availability"] as const;

const slot = {
  end: Temporal.Instant.from("2030-06-03T10:00:00Z"),
  resourceId: room,
  start: Temporal.Instant.from("2030-06-03T09:00:00Z"),
};

/** Longer than any wait in these tests: whatever ends one sooner is what the test is about. */
const LONG_MS = 600_000;

/** What {@link lockTimeoutSuite} needs of the Adapter under test. */
export interface LockTimeoutParams<Tx> {
  /** The migrated database's URL. */
  readonly url: () => string;
  readonly makeAdapter: (
    pool: Pool,
    options?: PostgresAdapterOptions
  ) => Adapter<Tx, "records">;
  /** An Adapter that must share the Resource Lock with the one under test. */
  readonly makeOther: (pool: Pool) => Adapter<unknown, "records">;
  /** `lock_timeout` as `tx` sees it. */
  readonly lockTimeoutIn: (tx: Tx) => Promise<string>;
  /** Raise `code` from the database through `tx`. */
  readonly raise: (tx: Tx, code: "40001" | "55P03") => Promise<void>;
}

const coordination = { interval: 5, timeout: 5000 };

/** Fail promptly if the competing Action never reaches the advisory lock. */
export async function untilWaiting(pool: Pool): Promise<void> {
  await vi.waitFor(async () => {
    const { rowCount } = await pool.query(
      `select 1 from pg_locks where locktype = 'advisory' and not granted
       and database = (select oid from pg_database where datname = current_database())`
    );

    expect(rowCount, "expected an advisory lock waiter").toBeGreaterThan(0);
  }, coordination);
}

/** Take the Resource Lock of `id` on a connection of its own. Returns its release. */
export async function holdLock(
  url: string,
  id: string
): Promise<() => Promise<void>> {
  const holder = new Client({ connectionString: url });

  await holder.connect();
  await holder.query("begin");
  await holder.query(
    "select pg_advisory_xact_lock($1::int4, hashtext($2::text))",
    [LOCK_NAMESPACE, id]
  );

  return async () => {
    await holder.end();
  };
}

/** The session's own `lock_timeout`, outside any unit. */
async function lockTimeoutOf(pool: Pool): Promise<string | undefined> {
  const { rows } = await pool.query<{ lock_timeout: string }>(
    "show lock_timeout"
  );

  return rows[0]?.lock_timeout;
}

/** `book`'s AdapterError on `adapter`. */
async function bookError<Tx>(
  adapter: Adapter<Tx, "records">
): Promise<AdapterError> {
  const result = await createScheduler({ adapter, schema }).book({
    ...slot,
    relax,
  });

  assert(
    !result.ok && result.error._tag === "AdapterError",
    "expected an AdapterError"
  );

  return result.error;
}

/** Classification and bounded waits of one Postgres Adapter (#325). */
export function lockTimeoutSuite<Tx>({
  lockTimeoutIn,
  makeAdapter,
  makeOther,
  raise,
  url,
}: LockTimeoutParams<Tx>): void {
  describe("Resource Lock timeouts", () => {
    let cleanups: (() => Promise<void>)[] = [];
    let admin: Pool;

    beforeEach(async () => {
      admin = new Pool({ connectionString: url(), max: 4 });
      await admin.query(
        `truncate "${bookings}", "${schema.names.tables.block}"`
      );
    });

    afterEach(async () => {
      for (const cleanup of cleanups) {
        // oxlint-disable-next-line no-await-in-loop -- holders are released before their pools end.
        await cleanup();
      }

      cleanups = [];
      await admin.end();
    });

    /** Hold `id`'s lock until the returned release, or the test's end. */
    async function hold(id: string = room): Promise<() => Promise<void>> {
      const release = await holdLock(url(), id);
      let released = false;

      async function once(): Promise<void> {
        if (!released) {
          released = true;
          await release();
        }
      }

      cleanups.unshift(once);

      return once;
    }

    /**
     * A one-connection pool, so every unit reuses the same session, started with these server settings.
     * `sent` lists its statements; `rewrite` changes one before it is sent, to inject a database failure.
     */
    function session(
      settings: Readonly<Record<string, string | number>> = {},
      rewrite: (text: string) => string = (text) => text
    ) {
      const pool = new Pool({
        connectionString: url(),
        max: 1,
        options: Object.entries(settings)
          .map(([name, value]) => `-c ${name}=${value}`)
          .join(" "),
      });

      const sent: string[] = [];

      pool.on("connect", (client) => {
        Object.assign(client, {
          // oxlint-disable-next-line typescript/unbound-method -- the proxy calls it on `client`.
          query: new Proxy(client.query, {
            // `pg` takes the text itself, or an object with it, as the first argument.
            apply(query, _self, args: [string | { text: string }]) {
              const [first] = args;
              const isConfig = first instanceof Object;
              const text = rewrite(isConfig ? first.text : first);

              sent.push(text);
              args[0] = isConfig ? Object.assign(first, { text }) : text;

              // oxlint-disable-next-line anti-slop/no-reflect-apply, typescript/no-unsafe-return -- forwards every overload of `query` as called.
              return Reflect.apply(query, client, args);
            },
          }),
        });
      });
      cleanups.push(async () => {
        await pool.end();
      });

      return { pool, sent };
    }

    async function storedBookings(): Promise<number> {
      const { rowCount } = await admin.query(`select 1 from "${bookings}"`);

      return rowCount ?? 0;
    }

    describe.each([
      {
        name: "the option",
        options: { resourceLockTimeoutMs: 60 },
        settings: {},
      },
      {
        name: "a stricter database setting",
        options: { resourceLockTimeoutMs: LONG_MS },
        settings: { lock_timeout: 60 },
      },
      {
        name: "the option, under a looser database setting",
        options: { resourceLockTimeoutMs: 60 },
        settings: { lock_timeout: LONG_MS },
      },
      {
        name: "the database's setting alone",
        options: {},
        settings: { lock_timeout: 60 },
      },
    ])("$name", ({ options, settings }) => {
      it("fails book once as ResourceLockTimeout, running and saving nothing, and book works once released", async () => {
        const release = await hold();
        const { pool, sent } = session(settings);
        const before = await lockTimeoutOf(pool);
        const adapter = makeAdapter(pool, options);
        const events: Diagnostic[] = [];
        const ran: string[] = [];

        const scheduler = createScheduler({
          adapter,
          hooks: [
            defineHook(
              schema,
              adapter,
              { appliesTo: ["book"], when: "inTransaction" },
              () => {
                ran.push("inTransaction");
              }
            ),
            defineHook(
              schema,
              adapter,
              { appliesTo: ["book"], when: "afterCommit" },
              () => {
                ran.push("afterCommit");
              }
            ),
          ],
          onDiagnostic: (event) => {
            events.push(event);
          },
          policies: [
            definePolicy(
              schema,
              { appliesTo: ["book"], name: "recorded" },
              () => {
                ran.push("load");
              },
              () => null
            ),
          ],
          schema,
        });

        const params = {
          ...slot,
          also: () => {
            ran.push("also");

            return { ok: true, value: {} } as const;
          },
          relax,
        };

        const result = await scheduler.book(params);

        assert(
          !result.ok &&
            result.error._tag === "AdapterError" &&
            result.error.reason === "ResourceLockTimeout",
          "expected a ResourceLockTimeout"
        );

        expect(hasSqlState(result.error.cause, ["55P03"])).toBeTruthy();
        expect(ran).toStrictEqual([]);
        expect(
          sent.filter((text) => text.includes("pg_advisory_xact_lock"))
        ).toHaveLength(1);
        expect(events).toMatchObject([
          { callbackCount: 0, outcome: "failed", phase: "transaction" },
        ]);
        await expect(storedBookings()).resolves.toBe(0);
        await expect(lockTimeoutOf(pool)).resolves.toBe(before);

        await release();
        unwrap(await scheduler.book(params));

        expect(ran).toStrictEqual([
          "load",
          "also",
          "inTransaction",
          "afterCommit",
        ]);
      });
    });

    it("classifies a Plugin's write, and the Effect form", async () => {
      await hold();

      const { pool } = session();
      const adapter = makeAdapter(pool, { resourceLockTimeoutMs: 60 });

      const block = await createScheduler({ adapter, schema }).blocks.create(
        slot
      );

      assert(
        !block.ok && block.error._tag === "AdapterError",
        "expected an AdapterError"
      );

      expect(block.error.reason).toBe("ResourceLockTimeout");

      class Live extends Scheduler<Live, typeof schema, Tx>()("test/Locked") {}

      const caught = Live.use((s) => s.book({ ...slot, relax })).pipe(
        Effect.as("booked" as const),
        Effect.catchTag("AdapterError", ({ reason }) => Effect.succeed(reason)),
        Effect.provide(Live.layer({ adapter, schema }))
      );

      await expect(Effect.runPromise(caught)).resolves.toBe(
        "ResourceLockTimeout"
      );

      const created = Live.use((s) => s.blocks.create(slot)).pipe(
        Effect.as("created" as const),
        Effect.catchTag("AdapterError", ({ reason }) => Effect.succeed(reason)),
        Effect.provide(Live.layer({ adapter, schema }))
      );

      await expect(Effect.runPromise(created)).resolves.toBe(
        "ResourceLockTimeout"
      );
    });

    it.each([
      {
        held: textIdResources[0],
        asked: textIdResources[0],
        schema: textIdSchema,
      },
      { asked: room.toUpperCase(), held: room, schema: uuidIdSchema },
    ])("waits on the same key as before: $asked", async (c) => {
      await hold(c.held);

      const { pool } = session();
      const adapter = makeAdapter(pool, { resourceLockTimeoutMs: 60 });

      await expect(
        adapter(c.schema).withResourceLock(c.asked, async () => {
          await Promise.reject(new Error("entered"));
        })
      ).rejects.toSatisfy((error) => hasSqlState(error, ["55P03"]));
    });

    it("gets the lock when the other Adapter's unit ends in time, then sees what it saved", async () => {
      let entered = false;
      const finish = Promise.withResolvers<undefined>();

      const first = createScheduler({ adapter: makeOther(admin), schema }).book(
        {
          ...slot,
          also: async () => {
            entered = true;
            await finish.promise;

            return { ok: true, value: {} };
          },
          relax,
        }
      );

      const pending: Promise<unknown>[] = [first];

      try {
        await vi.waitFor(() => {
          expect(entered, "expected the holder to enter also").toBe(true);
        }, coordination);

        const { pool } = session();

        const second = createScheduler({
          adapter: makeAdapter(pool, { resourceLockTimeoutMs: LONG_MS }),
          schema,
        }).book({ ...slot, relax });

        pending.push(second);
        await untilWaiting(admin);
        finish.resolve(undefined);

        const { id } = unwrap(await first);

        await expect(second).resolves.toMatchObject({
          error: { _tag: "SlotConflict", conflicts: [{ id }] },
          ok: false,
        });
      } finally {
        finish.resolve(undefined);
        await Promise.allSettled(pending);
      }
    });

    it("restores the real setting even when a temporary table shadows pg_settings", async () => {
      const { pool } = session({ lock_timeout: "65ms" });
      await pool.query(
        "create temp table pg_settings as select 'lock_timeout' as name, '0' as setting"
      );

      const adapter = makeAdapter(pool, { resourceLockTimeoutMs: 160 })(schema);

      await expect(
        adapter.withResourceLock(
          room,
          async ({ tx }) => await lockTimeoutIn(tx)
        )
      ).resolves.toBe("65ms");
    });

    it.each(["0", "65ms", "950ms"])(
      "a lock_timeout of %s is back before the work, and after commit and rollback",
      async (setting) => {
        const { pool } = session({ lock_timeout: setting });

        const adapter = makeAdapter(pool, { resourceLockTimeoutMs: 160 })(
          schema
        );

        await expect(
          adapter.withResourceLock(room, async ({ tx }) => {
            const free = await admin.query<{ free: boolean }>(
              "select pg_try_advisory_xact_lock($1::int4, hashtext($2::text)) as free",
              [LOCK_NAMESPACE, room]
            );

            return [await lockTimeoutIn(tx), free.rows[0]?.free];
          })
        ).resolves.toStrictEqual([setting, false]);
        await expect(lockTimeoutOf(pool)).resolves.toBe(setting);

        // Transient, so it also runs three times, each with its own limit and restore.
        const seen: string[] = [];

        await expect(
          adapter.withResourceLock(room, async ({ tx }) => {
            seen.push(await lockTimeoutIn(tx));
            await raise(tx, "40001");
          })
        ).rejects.toSatisfy((error) => hasSqlState(error, ["40001"]));
        expect(seen).toStrictEqual([setting, setting, setting]);
        await expect(lockTimeoutOf(pool)).resolves.toBe(setting);
      }
    );

    it("sends no timeout SQL without the option, and two extra statements with it", async () => {
      const { pool, sent } = session();
      const counts: number[] = [];

      for (const options of [{}, { resourceLockTimeoutMs: 1000 }]) {
        sent.length = 0;
        // oxlint-disable-next-line no-await-in-loop -- one after the other on one connection.
        await makeAdapter(
          pool,
          options
        )(schema).withResourceLock(room, async () => {
          await Promise.resolve();
        });
        counts.push(sent.length);

        expect(
          sent.filter((text) => text.includes("lock_timeout"))
        ).toHaveLength("resourceLockTimeoutMs" in options ? 2 : 0);
      }

      expect(counts[1]).toBe((counts[0] ?? 0) + 2);
    });

    it.each([
      { name: "setting", nth: 1 },
      { name: "restoring", nth: 2 },
    ])("$name the limit failing never enters the work", async ({ nth }) => {
      let seen = 0;

      const { pool } = session({ lock_timeout: "65ms" }, (text) => {
        if (!text.includes("lock_timeout")) {
          return text;
        }

        seen += 1;

        return seen === nth ? text.replace("set_config", "no_such_fn") : text;
      });

      const error = await bookError(
        makeAdapter(pool, { resourceLockTimeoutMs: 1000 })
      );

      expect(error.reason).toBe("Unknown");
      expect(hasSqlState(error, ["42883"])).toBeTruthy();
      expect(seen).toBe(nth);
      await expect(storedBookings()).resolves.toBe(0);
      await expect(lockTimeoutOf(pool)).resolves.toBe("65ms");
    });

    it("a lock_timeout on a later read is Unknown", async () => {
      const table = await admin.connect();

      await table.query("begin");
      await table.query(`lock table "${bookings}" in access exclusive mode`);

      try {
        const { pool } = session({ lock_timeout: 60 });

        const error = await bookError(
          makeAdapter(pool, { resourceLockTimeoutMs: LONG_MS })
        );

        expect(error.reason).toBe("Unknown");
        expect(hasSqlState(error, ["55P03"])).toBeTruthy();
      } finally {
        await table.query("rollback");
        table.release();
      }
    });

    it("a statement_timeout on the lock statement is Unknown", async () => {
      await hold();

      const { pool } = session({ statement_timeout: 100 });

      const error = await bookError(
        makeAdapter(pool, { resourceLockTimeoutMs: LONG_MS })
      );

      expect(error.reason).toBe("Unknown");
      expect(hasSqlState(error, ["57014"])).toBeTruthy();
    });

    it("a refused connection is Unknown", async () => {
      const closed = new URL(url());
      closed.port = "1";

      const pool = new Pool({ connectionString: closed.toString() });

      cleanups.push(async () => {
        await pool.end();
      });

      const error = await bookError(
        makeAdapter(pool, { resourceLockTimeoutMs: 60 })
      );

      expect(error.reason).toBe("Unknown");
    });

    it.each(["also", "a Hook"])(
      "a 55P03 thrown by %s still rejects as the app's own error",
      async (thrower) => {
        const { pool } = session();
        const adapter = makeAdapter(pool, { resourceLockTimeoutMs: 1000 });
        const thrown: unknown[] = [];

        async function fail(tx: Tx): Promise<void> {
          try {
            await raise(tx, "55P03");
          } catch (error) {
            thrown.push(error);
            throw error;
          }
        }

        const booking = createScheduler({
          adapter,
          hooks: [
            defineHook(
              schema,
              adapter,
              { appliesTo: ["book"], when: "inTransaction" },
              async ({ tx }) => {
                await fail(tx);
              }
            ),
          ],
          schema,
        }).book({
          ...slot,
          also: async ({ tx }) => {
            if (thrower === "also") {
              await fail(tx);
            }

            return { ok: true, value: {} };
          },
          relax,
        });

        await expect(booking).rejects.toSatisfy((error) => error === thrown[0]);
        expect(thrown).toHaveLength(1);
        await expect(storedBookings()).resolves.toBe(0);
      }
    );

    it.each([0, -1, 1.5, Number.NaN, Infinity, 2_147_483_648])(
      "refuses a limit of %s at construction",
      (resourceLockTimeoutMs) => {
        const { pool } = session();

        expect(() => makeAdapter(pool, { resourceLockTimeoutMs })).toThrow(
          RangeError
        );
      }
    );
  });
}
