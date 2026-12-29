import { defineContract } from "@prisma/orm-postgres/contract-builder";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { backstopSql, sqlLiteral } from "../schema/backstop-sql.js";
import { defineSchema } from "../schema/define-schema.js";
import { postgresUrl } from "../test-utils/postgres.js";
import {
  prismaTestDatabase,
  requiredCapabilities,
} from "../test-utils/prisma.js";
import { backstopStep } from "./backstop-step.js";
import type { BackstopStep } from "./backstop-step.js";
import { prismaModels } from "./models.js";

const url = postgresUrl();

/** A schema whose `held` Status blocks or not, on Booking table `table`. */
function heldSchema(blocking: boolean, table = "booking") {
  return defineSchema({
    booking: { statuses: { held: { blocking } } },
    names: { tables: { booking: table } },
  });
}

const contract = defineContract({ requiredCapabilities }, (helpers) => ({
  models: prismaModels(heldSchema(true), helpers),
}));

let database: Awaited<ReturnType<typeof prismaTestDatabase<typeof contract>>>;

/** The exclusion constraints on `table`, by name, with their definitions as Postgres deparses them. */
async function exclusions(table: string) {
  const { rows } = await database.pool.query<{
    comment: string | null;
    definition: string;
    name: string;
    oid: number;
  }>(
    `select conname as name, oid, pg_get_constraintdef(oid) as definition,
       obj_description(oid, 'pg_constraint') as comment
     from pg_constraint where conrelid = to_regclass($1) and contype = 'x' order by conname`,
    [table]
  );

  return rows;
}

/** Whether every postcheck of `step` holds. */
async function postchecksHold(step: BackstopStep): Promise<boolean> {
  for (const { params = [], sql } of step.postcheck) {
    const { rows } = await database.pool.query<{ result: boolean }>(sql, [
      ...params,
    ]);

    if (rows[0]?.result !== true) {
      return false;
    }
  }

  return true;
}

/** Run `step` as Prisma's runner does: skip it when every postcheck holds, else execute it and require the postchecks. */
async function run(step: BackstopStep): Promise<"ran" | "skipped"> {
  if (await postchecksHold(step)) {
    return "skipped";
  }

  for (const { params = [], sql } of step.execute) {
    await database.pool.query(sql, [...params]);
  }

  if (!(await postchecksHold(step))) {
    throw new Error("backstopStep's postcheck fails after it ran");
  }

  return "ran";
}

/** fasti's `EXCLUDE` on the Booking table, as Postgres deparses it, with predicate `where`. */
function excludeOver(where: string): string {
  return `EXCLUDE USING gist ("resourceId" WITH =, tstzrange(start, "end", '[)'::text) WITH &&) WHERE (${where})`;
}

/** Add the app's own exclusion constraint `name`: no overlapping Bookings for one customer, on any Resource. */
async function addCustomerExclusion(
  name = "customer_no_overlap",
  comment = "Not a fasti backstop: alter table with care"
) {
  await database.pool.query(
    `alter table booking add constraint "${name}"
       exclude using gist ("customerId" with =, tstzrange(start, "end", '[)') with &&) where (status <> 'cancelled')`
  );
  await database.pool.query(
    `comment on constraint "${name}" on booking is ${sqlLiteral(comment)}`
  );
}

/** Write a `booked` hour straight into `table`, past fasti's lock. */
async function insertHour(table: string, resource: string, customer: string) {
  await database.pool.query(
    `insert into ${table} (id, "resourceId", start, "end", status, "customerId")
     values (gen_random_uuid(), $1, '2027-01-04T09:00Z', '2027-01-04T10:00Z', 'booked', $2)`,
    [resource, customer]
  );
}

describe.skipIf(url === undefined)("backstopStep on Postgres", () => {
  beforeAll(async () => {
    // SAFETY: skipIf leaves this block unrun when url is undefined.
    database = await prismaTestDatabase(url ?? "", contract);
    // The app's own column: btree_gist is there for its constraint too.
    await database.pool.query(`create extension if not exists btree_gist`);
    await database.pool.query(`alter table booking add "customerId" text`);
  });

  afterEach(async () => {
    await database.pool.query(`alter table if exists appts rename to booking`);
    await database.pool.query(`drop table if exists other`);
    await database.pool.query(`delete from booking`);

    for (const { name } of await exclusions("booking")) {
      await database.pool.query(
        `alter table booking drop constraint "${name}"`
      );
    }
  });

  afterAll(async () => {
    await database?.drop();
  });

  it("creates the constraint over the blocking Statuses", async () => {
    await expect(run(backstopStep(heldSchema(true)))).resolves.toBe("ran");

    await expect(exclusions("booking")).resolves.toMatchObject([
      {
        definition: excludeOver(
          "(status = ANY (ARRAY['booked'::text, 'held'::text]))"
        ),
        name: "booking_no_overlap",
      },
    ]);
  });

  it("is skipped when the constraint already matches the schema", async () => {
    await run(backstopStep(heldSchema(true)));
    const before = await exclusions("booking");

    await expect(run(backstopStep(heldSchema(true)))).resolves.toBe("skipped");
    await expect(exclusions("booking")).resolves.toStrictEqual(before);
  });

  it("replaces the constraint after a flip of blocking", async () => {
    await run(backstopStep(heldSchema(true)));

    await expect(run(backstopStep(heldSchema(false)))).resolves.toBe("ran");
    await expect(exclusions("booking")).resolves.toMatchObject([
      {
        definition: excludeOver("(status = 'booked'::text)"),
        name: "booking_no_overlap",
      },
    ]);
  });

  it("replaces the constraint under the new name after a table rename", async () => {
    await run(backstopStep(heldSchema(true)));
    await database.pool.query(`alter table booking rename to appts`);

    await expect(run(backstopStep(heldSchema(true, "appts")))).resolves.toBe(
      "ran"
    );
    await expect(exclusions("appts")).resolves.toMatchObject([
      { name: "appts_no_overlap" },
    ]);
  });

  it("keeps the app's own exclusion constraint on install and replacement", async () => {
    await addCustomerExclusion();
    const [app] = await exclusions("booking");

    await expect(run(backstopStep(heldSchema(true)))).resolves.toBe("ran");
    await expect(exclusions("booking")).resolves.toMatchObject([
      { name: "booking_no_overlap" },
      app,
    ]);

    await expect(run(backstopStep(heldSchema(false)))).resolves.toBe("ran");
    await expect(exclusions("booking")).resolves.toMatchObject([
      {
        definition: excludeOver("(status = 'booked'::text)"),
        name: "booking_no_overlap",
      },
      app,
    ]);
  });

  it("keeps the app's own exclusion constraint after a rename with a flip of blocking, and both still refuse overlaps", async () => {
    await run(backstopStep(heldSchema(true)));
    await addCustomerExclusion();
    const [, app] = await exclusions("booking");
    await database.pool.query(`alter table booking rename to appts`);
    const renamed = backstopStep(heldSchema(false, "appts"));

    await run(renamed);
    const after = await exclusions("appts");

    expect(after).toMatchObject([
      {
        definition: excludeOver("(status = 'booked'::text)"),
        name: "appts_no_overlap",
      },
      app,
    ]);

    await expect(run(renamed)).resolves.toBe("skipped");
    await expect(exclusions("appts")).resolves.toStrictEqual(after);

    await insertHour("appts", "r1", "c1");

    await expect(insertHour("appts", "r2", "c1")).rejects.toMatchObject({
      code: "23P01",
      constraint: "customer_no_overlap",
    });
    await expect(insertHour("appts", "r1", "c2")).rejects.toMatchObject({
      code: "23P01",
      constraint: "appts_no_overlap",
    });
  });

  it("replaces a backstop whose names and Status values need quoting", async () => {
    const table = `it's "50%"`;
    const quoted = `"it's ""50%"""`;

    function step(blocking: boolean) {
      return backstopStep(
        defineSchema({
          booking: {
            statuses: { held: { blocking, stored: "on 'hold'" } },
          },
          names: { tables: { booking: table } },
        })
      );
    }

    await database.pool.query(`create table ${quoted} (like booking)`);

    try {
      await expect(run(step(true))).resolves.toBe("ran");
      await expect(run(step(false))).resolves.toBe("ran");
      await expect(exclusions(quoted)).resolves.toMatchObject([
        { name: `${table}_no_overlap` },
      ]);
    } finally {
      await database.pool.query(`drop table ${quoted}`);
    }
  });

  it("refuses an unmarked exclusion under the backstop's name, and changes nothing", async () => {
    // As `backstopSql` leaves it: no comment, so nothing says it is fasti's.
    await database.pool.query(backstopSql(heldSchema(true))[1]);
    const before = await exclusions("booking");

    await expect(run(backstopStep(heldSchema(false)))).rejects.toThrow(
      /booking_no_overlap.*isn't marked as fasti's/u
    );
    await expect(exclusions("booking")).resolves.toStrictEqual(before);
  });

  it("refuses a name taken on another table before dropping the old backstop", async () => {
    await run(backstopStep(heldSchema(true)));
    await database.pool.query(`alter table booking rename to appts`);
    await database.pool.query(
      `create table other (id int, constraint appts_no_overlap exclude using gist (id with =))`
    );
    const before = [await exclusions("appts"), await exclusions("other")];

    await expect(run(backstopStep(heldSchema(true, "appts")))).rejects.toThrow(
      /index appts_no_overlap/u
    );
    expect([
      await exclusions("appts"),
      await exclusions("other"),
    ]).toStrictEqual(before);
  });

  it("refuses to choose between two constraints marked as fasti's", async () => {
    await run(backstopStep(heldSchema(true)));
    const [backstop] = await exclusions("booking");
    await addCustomerExclusion("copied", backstop?.comment ?? "");
    const before = await exclusions("booking");

    await expect(run(backstopStep(heldSchema(false)))).rejects.toThrow(
      /booking_no_overlap, copied/u
    );
    await expect(exclusions("booking")).resolves.toStrictEqual(before);
  });

  it("leaves another table's marked backstop alone", async () => {
    await run(backstopStep(heldSchema(true)));
    await database.pool.query(`create table other (like booking)`);
    await run(backstopStep(heldSchema(true, "other")));
    const other = await exclusions("other");

    await expect(run(backstopStep(heldSchema(false)))).resolves.toBe("ran");
    await expect(exclusions("other")).resolves.toStrictEqual(other);
  });
});
