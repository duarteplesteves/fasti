import { defineContract } from "@prisma/orm-postgres/contract-builder";
import { assert, describe, expect, it } from "vitest";

import { column } from "../schema/column.js";
import { defineSchema } from "../schema/define-schema.js";
import type { AnySchema } from "../schema/define-schema.js";
import { statusCodec } from "../schema/status-codec.js";
import { recordsSchema } from "../test-utils/conformance-schemas.js";
import { pslContract, requiredCapabilities } from "../test-utils/prisma.js";
import {
  decodeBooking,
  decodeStored,
  encodeStored,
  physicalTables,
} from "./codec.js";
import type { PhysicalTable } from "./codec.js";
import { renderPrismaSchema } from "./prisma-schema.js";

const schema = defineSchema({
  booking: {
    fields: { remindAt: { required: false, type: column.instant() } },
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
    tables: { booking: "appointments" },
  },
  resource: { idType: column.uuid() },
});

/** A model of `schema`'s Booking table, in a `.prisma` file, with these instant columns. */
function appointments(instants: string): string {
  return `// use prisma-8
model Appointment {
  id Uuid @id
  staffId Uuid @map("staff_id")
  status String
${instants}
  @@map("appointments")
}
`;
}

/** The table with this logical name, as `contract` declares it. */
function tableOf(
  s: AnySchema,
  contract: Parameters<typeof physicalTables>[1]["contract"],
  key = "booking"
): PhysicalTable {
  const table = physicalTables(s, { contract }).get(key);

  assert(table !== undefined, `expected a table ${key}`);

  return table;
}

/** `start` a `Date`, `end` a `Temporal.Instant`, `remindAt` a nullable `Date`; in TypeScript. */
const typescript = defineContract(
  { requiredCapabilities },
  ({ field, model, type }) => ({
    models: {
      Appointment: model("Appointment", {
        fields: {
          endsAt: field
            .column(type.DateTime({ as: "temporal", precision: 3 }))
            .column("ends_at"),
          id: field.column(type.Uuid()).id(),
          remindAt: field
            .column(type.DateTime())
            .optional()
            .column("remind_at"),
          staffId: field.column(type.Uuid()).column("staff_id"),
          startsAt: field.column(type.DateTime()).column("starts_at"),
          status: field.column(type.String()),
        },
      }).sql({ table: "appointments" }),
    },
  })
);

/** `typescript` again, from a `.prisma` file. */
const psl = await pslContract({
  "app.prisma": appointments(`  startsAt DateTime @map("starts_at")
  endsAt DateTime(as: temporal, precision: 3) @map("ends_at")
  remindAt DateTime? @map("remind_at")`),
});

const ids = {
  id: "0193b6e2-7c00-7000-8000-0000000000aa",
  resourceId: "0193b6e2-7c00-7000-8000-000000000001",
};

const start = Temporal.Instant.from("2030-06-03T09:00:00.123Z");
const end = Temporal.Instant.from("2030-06-03T10:00:00.456Z");

describe.each([
  { contract: typescript, source: "TypeScript" },
  { contract: psl, source: ".prisma" },
])("a $source contract mixing Date and Temporal columns", ({ contract }) => {
  const table = tableOf(schema, contract);

  it("round-trips a record, each instant as its own column's type", () => {
    const record = {
      ...ids,
      end,
      remindAt: start,
      start,
      status: "booked",
    };

    const row = encodeStored(table, record);

    expect(row).toStrictEqual({
      ends_at: end,
      id: ids.id,
      remind_at: new Date("2030-06-03T09:00:00.123Z"),
      staff_id: ids.resourceId,
      starts_at: new Date("2030-06-03T09:00:00.123Z"),
      status: "booked",
    });

    const decoded = decodeStored(table, row);

    expect(decoded).toStrictEqual(record);
    expect(JSON.stringify(decoded["start"])).toBe(
      JSON.stringify("2030-06-03T09:00:00.123Z")
    );
    expect(JSON.stringify(decoded["end"])).toBe(
      JSON.stringify("2030-06-03T10:00:00.456Z")
    );
  });

  it("keeps null as null, and leaves omitted keys out", () => {
    expect(encodeStored(table, { remindAt: null })).toStrictEqual({
      remind_at: null,
    });
    expect(encodeStored(table, { remindAt: undefined, start })).toStrictEqual({
      starts_at: new Date("2030-06-03T09:00:00.123Z"),
    });
    expect(
      decodeStored(table, {
        ends_at: end,
        id: ids.id,
        remind_at: null,
        staff_id: ids.resourceId,
        starts_at: new Date("2030-06-03T09:00:00.123Z"),
        status: "booked",
      })["remindAt"]
    ).toBeNull();
  });

  it("floors a finer Instant to a Date's millisecond, before 1970 too", () => {
    expect(
      encodeStored(table, {
        remindAt: Temporal.Instant.from("1969-12-31T23:59:59.9985Z"),
        start: Temporal.Instant.from("2030-06-03T09:00:00.123999Z"),
      })
    ).toStrictEqual({
      remind_at: new Date("1969-12-31T23:59:59.998Z"),
      starts_at: new Date("2030-06-03T09:00:00.123Z"),
    });
  });
});

describe("a Plugin table with a column of every kind", () => {
  it("converts only the instants", async () => {
    const contract = await pslContract({
      "fasti.prisma": renderPrismaSchema(recordsSchema, {}, "R").replaceAll(
        "DateTime(as: temporal, precision: 3)",
        "DateTime"
      ),
    });

    const table = tableOf(recordsSchema, contract, "conformanceUntimed");

    const others = {
      boolean: true,
      date: Temporal.PlainDate.from("2030-06-03"),
      dates: [Temporal.PlainDate.from("2030-06-04")],
      integer: 7,
      json: { at: "2030-06-03T09:00:00.123Z", list: [1, null] },
      text: "2030-06-03T09:00:00.123Z",
      time: Temporal.PlainTime.from("09:00:00.123"),
      uuid: ids.id,
    };

    const row = encodeStored(table, { ...others, instant: start });

    expect(Object.values(row).filter((v) => v instanceof Date)).toStrictEqual([
      new Date("2030-06-03T09:00:00.123Z"),
    ]);
    expect(decodeStored(table, row)).toMatchObject({
      ...others,
      instant: start,
    });
  });
});

describe("an instant column read as Temporal.Instant, at any precision or storage", () => {
  it.each([
    "DateTime(as: temporal)",
    "DateTime(as: temporal, precision: 6)",
    "TimestampInstant(3)",
  ])("%s keeps the Instant as it is", async (type) => {
    const table = tableOf(
      schema,
      await pslContract({
        "app.prisma": appointments(`  startsAt ${type} @map("starts_at")`),
      })
    );

    expect(encodeStored(table, { start })).toStrictEqual({ starts_at: start });
    expect(decodeStored(table, { starts_at: start })["start"]).toStrictEqual(
      start
    );
  });
});

describe("an instant column fasti can't use", () => {
  it.each([
    {
      found: "pg/timestamp-date@1",
      type: "DateTime(storage: timestamp)",
      value: new Date(0),
    },
    {
      found: "pg/timestamptz-string@1",
      type: "DateTime(as: string)",
      value: "1970-01-01T00:00:00Z",
    },
    {
      found: "pg/timestamptz-date@1 with precision 6",
      type: "DateTime(precision: 6)",
      value: new Date(0),
    },
    { found: "missing", type: null, value: new Date(0) },
  ])(
    "$type fails on write and on read, naming its table, column and fix",
    async ({ found, type, value }) => {
      const table = tableOf(
        schema,
        await pslContract({
          "app.prisma": appointments(
            type === null ? "" : `  startsAt ${type} @map("starts_at")`
          ),
        })
      );

      const message = `prismaAdapter: column "starts_at" of table "appointments" is ${found} in the contract; fasti stores instants as timestamptz(3), so declare it DateTime or DateTime(as: temporal, precision: 3)`;

      expect(() => encodeStored(table, { start })).toThrow(message);
      expect(() => decodeStored(table, { starts_at: value })).toThrow(message);
    }
  );
});

describe(decodeBooking, () => {
  it("rejects a stored Status the schema doesn't know", () => {
    expect(() =>
      decodeBooking(
        statusCodec<AnySchema>(schema),
        tableOf(schema, typescript),
        {
          ends_at: end,
          id: ids.id,
          remind_at: null,
          staff_id: ids.resourceId,
          starts_at: new Date(0),
          status: "UNKNOWN",
        }
      )
    ).toThrow('prismaAdapter: stored Status "UNKNOWN" is not in the schema');
  });
});
