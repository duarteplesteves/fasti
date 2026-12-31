import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { createClient } from "@libsql/client";
import type { ResultSet } from "@libsql/client";
import { count, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import type { LibSQLDatabase } from "drizzle-orm/libsql";
import { drizzle as nodeSqlite } from "drizzle-orm/node-sqlite";
import { withReplicas } from "drizzle-orm/sqlite-core";
import type {
  AnySQLiteTable,
  SQLiteAsyncDatabase,
} from "drizzle-orm/sqlite-core";
import {
  afterAll,
  assert,
  beforeAll,
  beforeEach,
  describe,
  expect,
  expectTypeOf,
  it,
} from "vitest";

import type { Adapter } from "../../adapter/contract.js";
import { createScheduler } from "../../framework/create-scheduler.js";
import type { AnySchema } from "../../schema/define-schema.js";
import {
  integerIdResources,
  integerIdSchema,
  recordsResources,
  recordsSchema,
  runsOn,
  textIdResources,
  textIdSchema,
  uuidIdResources,
  uuidIdSchema,
} from "../../test-utils/conformance-schemas.js";
import { openTransactionSuite } from "../../test-utils/open-transaction-suite.js";
import { unwrap } from "../../test-utils/results.js";
import * as tables from "../../test-utils/sqlite-tables.js";
import { sqliteTestDatabase } from "../../test-utils/sqlite.js";
import type { SqliteTestDatabase } from "../../test-utils/sqlite.js";
import { insert, newBooking } from "../../testing/fixtures.js";
import { conformanceCases, runCase, testAdapter } from "../../testing/index.js";
import type { TestAdapterParams, TxProbe } from "../../testing/index.js";
import { createDrizzleAdapter } from "./drizzle-adapter.js";
import { drizzleAdapter } from "./index.js";

const concurrencyCases = conformanceCases.filter((c) =>
  c.tags.includes("concurrency")
);

/** What `drizzleAdapter(database.db)` hands a unit of work as `tx`. */
type Tx = Parameters<Parameters<LibSQLDatabase["transaction"]>[0]>[0];

const probe: TxProbe<Tx> = {
  async count() {
    const [row] = await database.db
      .select({ n: count() })
      .from(tables.testProbe);

    return row?.n ?? 0;
  },
  async write(tx) {
    await tx.insert(tables.testProbe).values({ id: randomUUID() });
  },
};

let database: SqliteTestDatabase;

function uuidScheduler() {
  return createScheduler({
    adapter: drizzleAdapter(database.db),
    schema: uuidIdSchema,
  });
}

/** Register the Conformance Suite and the negative control for one schema, each case on emptied tables. */
function suite<S extends AnySchema>(
  schema: S,
  fastiTables: readonly AnySQLiteTable[],
  resources: TestAdapterParams<S, Tx>["resources"]
): void {
  const params: TestAdapterParams<S, Tx> = {
    // SQLite has no exclusion constraint, so no backstop.
    groups: { backstop: false, retry: null, tx: probe },
    makeAdapter: () => drizzleAdapter(database.db),
    reset: async () => {
      for (const t of [...fastiTables, tables.testProbe]) {
        await database.db.delete(t);
      }
    },
    resources,
    schema,
  };

  describe(schema.names.tables.booking, () => {
    testAdapter(params);

    // Negative control: without the lock each concurrency case must fail, or the suite can't catch a missing lock.
    it.fails.each(concurrencyCases.filter((c) => runsOn(c, schema)))(
      "[lock off] $name",
      async (c) => {
        // Its own client, closed after: a unit whose write lost the race can leave its connection
        // on a stale snapshot, which would break the next case's reset on a shared client.
        const client = createClient({ url: database.url });

        try {
          await expect(
            runCase(c, {
              ...params,
              makeAdapter: () =>
                createDrizzleAdapter(drizzle({ client }), { lock: false }),
            })
          ).resolves.toBeUndefined();
        } finally {
          client.close();
        }
      }
    );

    it("a driver error rejects with the driver's error as cause", async () => {
      await params.reset();

      const adapter = drizzleAdapter(database.db)(schema);

      const b = newBooking(schema, {
        optionalFields: "null",
        resourceId: resources[0],
        status: "booked",
      });

      await insert(adapter, b);

      await expect(insert(adapter, b)).rejects.toMatchObject({
        cause: {
          code: "SQLITE_CONSTRAINT",
          extendedCode: "SQLITE_CONSTRAINT_PRIMARYKEY",
        },
        message: "drizzleAdapter: insertBooking failed",
      });
    });
  });
}

describe("drizzleAdapter on SQLite (libsql)", () => {
  beforeAll(async () => {
    database = await sqliteTestDatabase(
      fileURLToPath(
        new URL("../../test-utils/sqlite-tables.ts", import.meta.url)
      )
    );
    await database.db
      .insert(tables.testStaff)
      .values(integerIdResources.map((id) => ({ id })));
    await database.db
      .insert(tables.testRooms)
      .values(uuidIdResources.map((id) => ({ id })));
  });

  afterAll(async () => {
    await database?.drop();
  });

  suite(
    textIdSchema,
    [tables.textBooking, tables.textRule, tables.textBlock],
    textIdResources
  );
  suite(
    uuidIdSchema,
    [tables.uuidBooking, tables.uuidRule, tables.uuidBlock],
    uuidIdResources
  );
  // No `block`: no Block table exists in the database, and none is needed.
  suite(
    integerIdSchema,
    [tables.integerBooking, tables.integerRule],
    integerIdResources
  );
  suite(
    recordsSchema,
    [
      tables.recordsBooking,
      tables.recordsRule,
      tables.conformanceTimed,
      tables.conformanceUntimed,
    ],
    recordsResources
  );

  describe("a uuid Resource id in another letter case", () => {
    const [room, otherRoom] = uuidIdResources;
    const shouted = room.toUpperCase();
    const relax = ["availability"] as const;

    const slot = {
      end: Temporal.Instant.from("2030-06-03T10:00:00Z"),
      start: Temporal.Instant.from("2030-06-03T09:00:00Z"),
    };

    beforeEach(async () => {
      for (const t of [
        tables.uuidBooking,
        tables.uuidRule,
        tables.uuidBlock,
        tables.textBooking,
      ]) {
        await database.db.delete(t);
      }
    });

    // The Booking table has no foreign key, so either spelling can be the stored one.
    it.each([
      ["lowercase", room, shouted],
      ["uppercase", shouted, room],
    ])(
      "conflicts with a Booking stored in %s: book, reschedule, Block and search",
      async (_label, stored, asked) => {
        const scheduler = uuidScheduler();

        unwrap(await scheduler.book({ ...slot, relax, resourceId: stored }));

        const again = await scheduler.book({
          ...slot,
          relax,
          resourceId: asked,
        });

        assert(!again.ok, "expected a conflict");

        expect(again.error).toMatchObject({ _tag: "SlotConflict" });

        const elsewhere = unwrap(
          await scheduler.book({ ...slot, relax, resourceId: otherRoom })
        );

        const moved = await scheduler.reschedule({
          ...slot,
          id: elsewhere.id,
          relax,
          resourceId: asked,
        });

        assert(!moved.ok, "expected a conflict");

        expect(moved.error).toMatchObject({ _tag: "SlotConflict" });

        const block = await scheduler.blocks.create({
          ...slot,
          resourceId: asked,
        });

        assert(!block.ok, "expected a conflict");

        expect(block.error).toMatchObject({ _tag: "SlotConflict" });

        const slots = unwrap(
          await scheduler.findSlots({
            duration: 60,
            from: slot.start,
            interval: 60,
            relax,
            resourceId: asked,
            timezone: "UTC",
            to: slot.end.add({ hours: 1 }),
          })
        );

        expect(slots.map((s) => s.start.toInstant().toString())).toStrictEqual([
          slot.end.toString(),
        ]);
      }
    );

    it("conflicts with a Block", async () => {
      const scheduler = uuidScheduler();

      unwrap(await scheduler.blocks.create({ ...slot, resourceId: room }));

      const booked = await scheduler.book({
        ...slot,
        relax,
        resourceId: shouted,
      });

      assert(!booked.ok, "expected a conflict");

      expect(booked.error).toMatchObject({ _tag: "SlotConflict" });
    });

    it("looks Bookings up through the index, not a scan", async () => {
      const client = createClient({ url: database.url });
      const plans: Promise<ResultSet>[] = [];

      const logger = {
        // The plan doesn't depend on the values, so the parameters stay unbound.
        logQuery(query: string): void {
          plans.push(client.execute(`explain query plan ${query}`));
        },
      };

      try {
        await drizzleAdapter(drizzle({ client, logger }))(
          uuidIdSchema
        ).listBookings({
          overlapping: { from: slot.start, to: slot.end },
          resourceId: shouted,
        });

        const [plan] = await Promise.all(plans);

        expect(plan?.rows[0]?.["detail"]).toBe(
          "SEARCH u_reservations USING INDEX u_reservations_resource_nocase_start_idx (u_room_id=? AND u_starts_at<?)"
        );
      } finally {
        client.close();
      }
    });

    it("text ids that differ only in case stay two Resources", async () => {
      const adapter = drizzleAdapter(database.db)(textIdSchema);

      const booking = newBooking(textIdSchema, {
        optionalFields: "null",
        resourceId: "staff-a",
        status: "booked",
      });

      await insert(adapter, booking);

      const overlapping = { from: booking.start, to: booking.end };

      await expect(
        adapter.listBookings({ overlapping, resourceId: "staff-a" })
      ).resolves.toStrictEqual([booking]);
      await expect(
        adapter.listBookings({ overlapping, resourceId: "STAFF-A" })
      ).resolves.toStrictEqual([]);
    });
  });

  it("reads Bookings and Blocks back in logical names and Statuses, from renamed columns", async () => {
    await database.db.delete(tables.textBooking);
    await database.db.delete(tables.textBlock);

    const scheduler = createScheduler({
      adapter: drizzleAdapter(database.db),
      schema: textIdSchema,
    });

    const resourceId = "staff-a";

    const slot = {
      end: Temporal.Instant.from("2030-06-03T10:00:00Z"),
      start: Temporal.Instant.from("2030-06-03T09:00:00Z"),
    };

    const range = { from: slot.start, resourceId, to: slot.end };
    const remindAt = Temporal.Instant.from("2030-06-02T09:00:00Z");
    const ref = randomUUID();

    const { id } = unwrap(
      await scheduler.book({
        ...slot,
        fields: { count: 3, label: "cut", paid: true, ref, remindAt },
        relax: ["availability"],
        resourceId,
      })
    );

    unwrap(await scheduler.cancel({ id }));

    // Really renamed in the database, so the reads below have something to map.
    await expect(
      database.db.get(
        sql`select t_booking_id, t_state, t_label from t_appointments`
      )
    ).resolves.toMatchObject({
      t_booking_id: id,
      t_label: "cut",
      t_state: "T_VOID",
    });

    const booking = {
      ...slot,
      count: 3,
      countOpt: null,
      id,
      label: "cut",
      labelOpt: null,
      paid: true,
      paidOpt: null,
      ref,
      refOpt: null,
      remindAt,
      remindAtOpt: null,
      resourceId,
      status: "cancelled",
    };

    expect(unwrap(await scheduler.getBooking({ id }))).toStrictEqual(booking);
    expect(unwrap(await scheduler.listBookings(range))).toStrictEqual([
      booking,
    ]);

    const block = unwrap(
      await scheduler.blocks.create({
        ...slot,
        fields: { flag: false, note: "lunch", until: slot.end },
        resourceId,
      })
    );

    expect(unwrap(await scheduler.blocks.get({ id: block.id }))).toStrictEqual({
      ...slot,
      flag: false,
      flagOpt: null,
      id: block.id,
      note: "lunch",
      noteOpt: null,
      resourceId,
      until: slot.end,
      untilOpt: null,
    });
  });

  it("completes a burst of more units than libsql's 20 pooled connections", async () => {
    const adapter = drizzleAdapter(database.db)(textIdSchema);
    const units = 50;

    await database.db.delete(tables.textBooking);

    await Promise.all(
      Array.from({ length: units }, async (_, i) => {
        await insert(
          adapter,
          newBooking(textIdSchema, {
            optionalFields: "null",
            resourceId: textIdResources[i % 2] ?? "staff-a",
            status: "booked",
          })
        );
      })
    );

    const [row] = await database.db
      .select({ n: count() })
      .from(tables.textBooking);

    expect(row?.n).toBe(units);
  });

  openTransactionSuite<Tx>({
    adapterIn: (tx) =>
      // @ts-expect-error an open transaction isn't a root client
      drizzleAdapter(tx),
    bookings: async () => await database.db.$count(tables.uuidBooking),
    makeAdapter: () => drizzleAdapter(database.db),
    name: "drizzleAdapter",
    nested: async (tx, work) => {
      await tx.transaction(work);
    },
    probe,
    reset: async () => {
      await database.db.delete(tables.uuidBooking);
      await database.db.delete(tables.testProbe);
    },
    transaction: async (work) => {
      await database.db.transaction(work);
    },
  });

  it("takes root clients of a wider type, and with replicas, with their `tx`", () => {
    // oxlint-disable-next-line typescript/no-explicit-any -- any run result and relations, as an app's own helper may declare.
    const wide: SQLiteAsyncDatabase<"async", any, any> = database.db;
    const replicated = withReplicas(database.db, [database.db]);

    expectTypeOf(drizzleAdapter(wide)).not.toBeAny();
    expectTypeOf(drizzleAdapter(replicated)).toEqualTypeOf(
      drizzleAdapter(database.db)
    );
    expectTypeOf(drizzleAdapter(database.db)).toEqualTypeOf<
      Adapter<Tx, "records">
    >();
  });

  it("does not type-check with a sync driver (type test: the @ts-expect-error line is the assertion)", () => {
    const db = nodeSqlite({ client: new DatabaseSync(":memory:") });

    // @ts-expect-error node:sqlite is a sync driver; only async drivers queue units without blocking the event loop
    expect(() => drizzleAdapter(db)).not.toThrow();

    db.$client.close();
  });
});
