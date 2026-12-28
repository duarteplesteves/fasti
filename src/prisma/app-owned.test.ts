import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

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
  names: {
    columns: {
      booking: { end: "ends_at", resourceId: "staff_id", start: "starts_at" },
    },
    tables: { block: "time_off", booking: "appointments" },
  },
  plugins: [blocks({ fields: {} })],
  resource: { idType: column.uuid() },
});

/** The app's own Booking model, with a column fasti doesn't know. */
const app = `// use prisma-8
model Staff {
  id Uuid @id
  appointments Appointment[]
  @@map("staff")
}

model Appointment {
  id Uuid @id
  staffId Uuid @map("staff_id")
  startsAt DateTime(as: temporal, precision: 3) @map("starts_at")
  endsAt DateTime(as: temporal, precision: 3) @map("ends_at")
  status String @map("status")
  source String @default("web") @map("source")
  staff Staff @relation(fields: [staffId], references: [id], onDelete: Restrict, index: false)
  @@check(expression: sql\`"status" in ('booked') or "status" in ('cancelled')\`, name: "appointments_status_allowed")
  @@map("appointments")
}
`;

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

describe.skipIf(url === undefined)(
  "prismaAdapter over an app-owned Booking model on Postgres",
  () => {
    beforeAll(async () => {
      database = await prismaTestDatabase(
        // SAFETY: skipIf leaves this block unrun when url is undefined.
        url ?? "",
        await pslContract({
          "app.prisma": app,
          "fasti.prisma": prismaSchema(schema, {
            omit: ["booking"],
            references: { field: "id", model: "Staff" },
          }),
        })
      );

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
  }
);
