import { defineContract } from "@prisma/orm-postgres/contract-builder";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { defineSchema } from "../schema/define-schema.js";
import { postgresUrl } from "../test-utils/postgres.js";
import { prismaTestDatabase } from "../test-utils/prisma.js";
import { backstopStep } from "./backstop-step.js";
import type { BackstopStep } from "./backstop-step.js";
import { prismaModels } from "./models.js";

const url = postgresUrl();

/** A schema whose `held` Status blocks or not, on Booking table `table`. Status column `state`: Prisma reserves `booking_status_check`. */
function heldSchema(blocking: boolean, table = "booking") {
  return defineSchema({
    booking: { statuses: { held: { blocking } } },
    names: {
      columns: { booking: { status: "state" } },
      tables: { booking: table },
    },
  });
}

const contract = defineContract({}, (helpers) => ({
  models: prismaModels(heldSchema(true), helpers),
}));

let database: Awaited<ReturnType<typeof prismaTestDatabase<typeof contract>>>;

/** The exclusion constraints on `table`, with their definitions as Postgres deparses them. */
async function exclusions(table: string) {
  const { rows } = await database.pool.query<{
    definition: string;
    name: string;
    oid: number;
  }>(
    `select conname as name, oid, pg_get_constraintdef(oid) as definition
     from pg_constraint where conrelid = to_regclass($1) and contype = 'x'`,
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

describe.skipIf(url === undefined)("backstopStep on Postgres", () => {
  beforeAll(async () => {
    // SAFETY: skipIf leaves this block unrun when url is undefined.
    database = await prismaTestDatabase(url ?? "", contract);
  });

  afterEach(async () => {
    await database.pool.query(`alter table if exists appts rename to booking`);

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
          "(state = ANY (ARRAY['booked'::text, 'held'::text]))"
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
        definition: excludeOver("(state = 'booked'::text)"),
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
});
