import { randomUUID } from "node:crypto";

import { afterAll, assert, beforeAll, describe, expect, it } from "vitest";

import type { BookingId } from "../core/types.js";
import { mintBookingId } from "../framework/booking-id.js";
import { createScheduler } from "../framework/create-scheduler.js";
import { blocks } from "../framework/plugins/blocks.js";
import { backstopSql } from "../schema/backstop-sql.js";
import { column } from "../schema/column.js";
import { defineSchema } from "../schema/define-schema.js";
import { postgresUrl } from "../test-utils/postgres.js";
import { prismaTestDatabase, pslContract } from "../test-utils/prisma.js";
import { unwrap } from "../test-utils/results.js";
import { prismaAdapter } from "./prisma-adapter.js";
import { prismaSchema } from "./prisma-schema.js";

const url = postgresUrl();

const schema = defineSchema({
  booking: {
    fields: { remindAt: { required: false, type: column.instant() } },
    statuses: { arrived: { blocking: true } },
    transitions: { booked: ["arrived"] },
  },
  names: {
    columns: {
      booking: {
        end: "ends_at",
        remindAt: "remind_at",
        resourceId: "staff_id",
        start: "starts_at",
      },
    },
    tables: { block: "time_off", booking: "appointments" },
  },
  plugins: [blocks({ fields: {} })],
  resource: { idType: column.uuid() },
});

/** An instant column Prisma reads as `Temporal.Instant`, as `prismaSchema` declares it. */
const TEMPORAL = "DateTime(as: temporal, precision: 3)";

/** An instant column Prisma reads as `Date`: Prisma's default. */
const DATE = "DateTime";

/** The app's own Booking model, its instants of type `instant`, with a column fasti doesn't know. */
function app(instant: string): string {
  return `// use prisma-8
model Staff {
  id Uuid @id
  appointments Appointment[]
  @@map("staff")
}

model Appointment {
  id Uuid @id
  staffId Uuid @map("staff_id")
  startsAt ${instant} @map("starts_at")
  endsAt ${instant} @map("ends_at")
  remindAt ${instant}? @map("remind_at")
  status String @map("status")
  source String @default("web") @map("source")
  staff Staff @relation(fields: [staffId], references: [id], onDelete: Restrict, index: false)
  @@check(expression: sql\`"status" in ('booked', 'arrived') or "status" in ('cancelled')\`, name: "appointments_status_allowed")
  @@map("appointments")
}
`;
}

let database: Awaited<ReturnType<typeof prismaTestDatabase>>;

/** `hour`:00 UTC on Monday 3 June 2030. */
function at(hour: number): Temporal.Instant {
  return Temporal.Instant.from("2030-06-03T00:00:00Z").add({ hours: hour });
}

/** A new Resource, so tests don't share a calendar. */
async function newStaff(): Promise<string> {
  const id = randomUUID();
  await database.pool.query("insert into staff (id) values ($1)", [id]);

  return id;
}

/** The app's rows of one Resource. */
async function appointments(staffId: string) {
  const { rows } = await database.pool.query<{
    ends_at: Date;
    id: string;
    source: string;
    starts_at: Date;
    status: string;
  }>(
    "select id, starts_at, ends_at, status, source from appointments where staff_id = $1",
    [staffId]
  );

  return rows.map(({ ends_at, starts_at, ...row }) => ({
    ...row,
    end: ends_at.toISOString(),
    start: starts_at.toISOString(),
  }));
}

/** A scheduler on the test database, with no Policies. */
function makeScheduler() {
  return createScheduler({
    adapter: prismaAdapter(database.db),
    policies: [],
    schema,
  });
}

/** A database with the app's Booking model and fasti's Block model, their instants of these types, in sessions on Lisbon time. */
async function openDatabase(booking: string, block: string) {
  // SAFETY: skipIf leaves every caller unrun when url is undefined.
  const lisbon = new URL(url ?? "");
  lisbon.searchParams.set("options", "-c TimeZone=Europe/Lisbon");

  return await prismaTestDatabase(
    lisbon.toString(),
    await pslContract({
      "app.prisma": app(booking),
      "fasti.prisma": prismaSchema(schema, {
        omit: ["booking"],
        references: { field: "id", model: "Staff" },
      }).replaceAll(TEMPORAL, block),
    })
  );
}

describe.skipIf(url === undefined).each([
  { block: TEMPORAL, booking: TEMPORAL },
  { block: TEMPORAL, booking: DATE },
  { block: DATE, booking: DATE },
])(
  "prismaAdapter over an app-owned Booking model on Postgres: Booking $booking, Block $block",
  ({ block, booking }) => {
    beforeAll(async () => {
      database = await openDatabase(booking, block);

      for (const statement of backstopSql(schema)) {
        await database.pool.query(statement);
      }
    });

    afterAll(async () => {
      await database?.drop();
    });

    it("books, refuses an overlap, reschedules and cancels one row, and keeps the app's own column", async () => {
      const scheduler = makeScheduler();
      const resourceId = await newStaff();

      const { id } = unwrap(
        await scheduler.book({ end: at(11), resourceId, start: at(10) })
      );

      const booked = {
        end: "2030-06-03T11:00:00.000Z",
        id,
        source: "web",
        start: "2030-06-03T10:00:00.000Z",
        status: "booked",
      };

      await expect(appointments(resourceId)).resolves.toStrictEqual([booked]);

      await database.pool.query(
        "update appointments set source = 'phone' where id = $1",
        [id]
      );

      await expect(
        scheduler.book({ end: at(12), resourceId, start: at(10) })
      ).resolves.toMatchObject({
        error: { _tag: "SlotConflict", conflicts: [{ id, kind: "booking" }] },
        ok: false,
      });

      unwrap(await scheduler.reschedule({ end: at(15), id, start: at(14) }));

      const moved = {
        ...booked,
        end: "2030-06-03T15:00:00.000Z",
        source: "phone",
        start: "2030-06-03T14:00:00.000Z",
      };

      await expect(appointments(resourceId)).resolves.toStrictEqual([moved]);

      unwrap(await scheduler.cancel({ id }));

      await expect(appointments(resourceId)).resolves.toStrictEqual([
        { ...moved, status: "cancelled" },
      ]);
    });

    it("a Block in the generated table refuses a Booking in the app's", async () => {
      const scheduler = makeScheduler();
      const resourceId = await newStaff();

      unwrap(
        await scheduler.blocks.create({
          end: at(12),
          resourceId,
          start: at(10),
        })
      );

      await expect(
        scheduler.book({ end: at(12), resourceId, start: at(11) })
      ).resolves.toMatchObject({
        error: { _tag: "SlotConflict", conflicts: [{ kind: "block" }] },
        ok: false,
      });
      await expect(appointments(resourceId)).resolves.toStrictEqual([]);
    });

    it("the backstop refuses an overlap written outside fasti", async () => {
      const resourceId = await newStaff();

      unwrap(
        await makeScheduler().book({ end: at(11), resourceId, start: at(10) })
      );

      await expect(
        database.pool.query(
          `insert into appointments (id, staff_id, starts_at, ends_at, status)
           values ($1, $2, $3, $4, 'booked')`,
          [randomUUID(), resourceId, at(10).toString(), at(12).toString()]
        )
      ).rejects.toMatchObject({ code: "23P01" });
    });

    it("the app reads its own type, on the client and on `tx`", async () => {
      const resourceId = await newStaff();

      /** The Booking's row, by the app's own query. */
      async function appRow(q: Pick<typeof database.db, "query" | "sql">) {
        const table = q.sql["public"]?.["appointments"];

        assert(table !== undefined, "expected the app's table");

        const rows = await q.query(
          table.select("staff_id", "starts_at").build()
        );

        return rows.find((row) => row.staff_id === resourceId);
      }

      const seen: unknown[] = [];

      unwrap(
        await makeScheduler().book({
          also: async ({ tx }) => {
            seen.push(await appRow(tx));

            return { ok: true, value: null };
          },
          end: at(11),
          resourceId,
          start: at(10),
        })
      );

      seen.push(await appRow(database.db));

      const own =
        booking === DATE ? new Date("2030-06-03T10:00:00.000Z") : at(10);

      const row = { staff_id: resourceId, starts_at: own };

      expect(seen).toStrictEqual([row, row]);
    });

    it("a read of an instant column the contract lacks names the table, the column and the fix", async () => {
      const misnamed = defineSchema({
        names: {
          columns: {
            booking: {
              end: "ends_at",
              resourceId: "staff_id",
              start: "begins_at",
            },
          },
          tables: { booking: "appointments" },
        },
        resource: { idType: column.uuid() },
      });

      const reads = prismaAdapter(database.db)(misnamed);

      const cause = {
        message:
          'prismaAdapter: column "begins_at" of table "appointments" is missing in the contract; fasti stores instants as timestamptz(3), so declare it DateTime or DateTime(as: temporal, precision: 3)',
      };

      await expect(
        reads.listBookings({
          overlapping: { from: at(10), to: at(11) },
          resourceId: randomUUID(),
        })
      ).rejects.toMatchObject({
        cause,
        message: "prismaAdapter: listBookings failed",
      });
      await expect(reads.getBooking(mintBookingId())).rejects.toMatchObject({
        cause,
        message: "prismaAdapter: getBooking failed",
      });
    });

    it("keeps instants that share a Lisbon local time apart: adjacent Bookings fit, a conflict reports exact bounds", async () => {
      const scheduler = makeScheduler();
      const resourceId = await newStaff();

      // Both 01:30:00.123 in Lisbon: the clocks go back at 01:00Z.
      const first = Temporal.Instant.from("2030-10-27T00:30:00.123Z");
      const second = Temporal.Instant.from("2030-10-27T01:30:00.123Z");
      const last = second.add({ hours: 1 });

      const summer = unwrap(
        await scheduler.book({ end: second, resourceId, start: first })
      );

      const winter = unwrap(
        await scheduler.book({ end: last, resourceId, start: second })
      );

      await expect(
        scheduler.book({
          end: second.add({ milliseconds: 1 }),
          resourceId,
          start: second.subtract({ milliseconds: 1 }),
        })
      ).resolves.toStrictEqual({
        error: {
          _tag: "SlotConflict",
          conflicts: [
            { end: second, id: summer.id, kind: "booking", start: first },
            { end: last, id: winter.id, kind: "booking", start: second },
          ],
        },
        ok: false,
      });

      const reads = prismaAdapter(database.db)(schema);
      const stored = await reads.getBooking(winter.id);

      expect(String(stored?.start)).toBe("2030-10-27T01:30:00.123Z");
      await expect(
        reads.listBookings({
          overlapping: { from: second, to: last },
          resourceId,
        })
      ).resolves.toStrictEqual([stored]);
    });

    it("transitions a Booking and keeps its instant Developer Field; a stale compare-and-set changes nothing", async () => {
      const scheduler = makeScheduler();
      const resourceId = await newStaff();
      const remindAt = Temporal.Instant.from("2030-06-02T08:15:00.123Z");

      const booked = unwrap(
        await scheduler.book({
          end: at(11),
          fields: { remindAt },
          resourceId,
          start: at(10),
        })
      );

      const adapter = prismaAdapter(database.db)(schema);
      const before = await adapter.getBooking(booked.id);

      assert(before !== null, "expected the Booking");

      expect(String(before.remindAt)).toBe("2030-06-02T08:15:00.123Z");

      unwrap(
        await scheduler.transition({
          from: "booked",
          id: booked.id,
          to: "arrived",
        })
      );

      const after = await adapter.getBooking(booked.id);

      expect(after).toStrictEqual({ ...before, status: "arrived" });

      // Stale by its Status, then by one millisecond of its Developer Field.
      for (const expected of [
        before,
        {
          ...before,
          remindAt: remindAt.add({ milliseconds: 1 }),
          status: "arrived" as const,
        },
      ]) {
        await expect(
          adapter.withResourceLock(
            resourceId,
            async ({ updateBooking }) =>
              await updateBooking({ changes: { remindAt: null }, expected })
          )
        ).resolves.toStrictEqual({ ok: false, reason: "changed" });
      }

      await expect(adapter.getBooking(booked.id)).resolves.toStrictEqual(after);
    });
  }
);

describe.skipIf(url === undefined).each([
  { found: "pg/timestamp-date@1", type: "DateTime(storage: timestamp)" },
  {
    found: "pg/timestamptz-date@1 with precision 6",
    type: "DateTime(precision: 6)",
  },
])(
  "prismaAdapter over an app-owned Booking model with $type instants",
  ({ found, type }) => {
    const reason = `prismaAdapter: column "starts_at" of table "appointments" is ${found} in the contract; fasti stores instants as timestamptz(3), so declare it DateTime or DateTime(as: temporal, precision: 3)`;

    beforeAll(async () => {
      database = await openDatabase(type, TEMPORAL);
    });

    afterAll(async () => {
      await database?.drop();
    });

    it("book and cancel give AdapterError, its cause naming the table, column and fix", async () => {
      const scheduler = makeScheduler();
      const resourceId = await newStaff();

      await expect(
        scheduler.book({ end: at(11), resourceId, start: at(10) })
      ).resolves.toMatchObject({
        error: {
          _tag: "AdapterError",
          cause: {
            cause: { message: reason },
            message: "prismaAdapter: listBookings failed",
          },
        },
        ok: false,
      });

      const { rows } = await database.pool.query<{ id: BookingId }>(
        `insert into appointments (id, staff_id, starts_at, ends_at, status)
         values ($1, $2, '2030-06-03T10:00:00.123456Z', '2030-06-03T11:00:00Z', 'booked') returning id`,
        [randomUUID(), resourceId]
      );

      const [row] = rows;

      assert(row !== undefined, "expected the row");

      await expect(scheduler.cancel({ id: row.id })).resolves.toMatchObject({
        error: { _tag: "AdapterError", cause: { message: reason } },
        ok: false,
      });
    });
  }
);
