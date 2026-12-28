import { readFileSync } from "node:fs";

import { defineContract } from "@prisma/orm-postgres/contract-builder";
import { assert, describe, expect, it } from "vitest";

import { availability } from "../framework/plugins/availability.js";
import { blocks } from "../framework/plugins/blocks.js";
import { column } from "../schema/column.js";
import { defineSchema } from "../schema/define-schema.js";
import {
  defaultParitySchema,
  optionalKindsParitySchema,
  renamedParitySchema,
} from "../test-utils/parity-schemas.js";
import { pslContract, requiredCapabilities } from "../test-utils/prisma.js";
import { prismaModels } from "./models.js";
import { prismaSchema, renderPrismaSchema } from "./prisma-schema.js";

/** 0.6's rule and Block storage tables, generated at v0.6.0 from `prismaModels`, by schema, then physical name. */
// SAFETY: our own fixture, written from 0.6's `defineContract` storage.
const v06 = JSON.parse(
  readFileSync(
    new URL("../test-utils/v0.6-tables.json", import.meta.url),
    "utf-8"
  )
) as {
  readonly prisma: Readonly<
    Record<
      "defaults" | "renamed",
      Readonly<Record<string, ReturnType<typeof storageTable>>>
    >
  >;
};

/** The developer's Resource model, `test_staff`, beside fasti's: the renamed schema references it. */
const contract = defineContract({ requiredCapabilities }, (h) => {
  const staff = h
    .model("TestStaff", { fields: { id: h.field.column(h.type.Int4()).id() } })
    .sql({ table: "test_staff" });

  return {
    models: {
      TestStaff: staff,
      ...prismaModels(defaultParitySchema, h),
      ...prismaModels(renamedParitySchema, h, {
        references: { field: "id", model: staff },
      }),
    },
  };
});

/** A storage table by physical name, as plain data, as the fixture holds it. */
function storageTable(name: string) {
  const { table } = contract.storage.namespaces.public.entries;

  return {
    // SAFETY: a missing name reads as `undefined`, which fails the comparison as it should.
    ...structuredClone(table[name as keyof typeof table]),
    // Without its indexes, the one difference from 0.6.
    indexes: [],
  };
}

describe("availability() and blocks() match 0.6 apart from indexes on Prisma (I8)", () => {
  it("prismaModels matches 0.6's rule and Block storage: names, types, nullability, keys, defaults and foreign keys", () => {
    expect({
      defaults: {
        availabilityRule: storageTable("availabilityRule"),
        block: storageTable("block"),
      },
      renamed: {
        p_hours: storageTable("p_hours"),
        p_time_off: storageTable("p_time_off"),
      },
    }).toStrictEqual(v06.prisma);
  });
});

describe("prismaSchema compiles to prismaModels' storage (I-parity)", () => {
  it("gives the same storage for the default and the renamed schema, with a foreign key to the developer's model", async () => {
    const psl = await pslContract({
      "app.prisma":
        '// use prisma-8\nmodel TestStaff {\n  id Int4 @id\n  @@map("test_staff")\n}\n',
      "default.prisma": renderPrismaSchema(defaultParitySchema, {}, "D"),
      "renamed.prisma": renderPrismaSchema(
        renamedParitySchema,
        { references: { field: "id", model: "TestStaff" } },
        "R"
      ),
    });

    // The tables first, for a readable diff; the hash then covers the rest.
    expect(psl.storage.namespaces["public"]?.entries.table).toStrictEqual(
      contract.storage.namespaces.public.entries.table
    );
    expect(psl.storage.storageHash).toBe(contract.storage.storageHash);
  });

  it("gives the same storage for nullable `dates`, `json` and `time` columns and a Booking Developer Field", async () => {
    const ts = defineContract({ requiredCapabilities }, (h) => ({
      models: prismaModels(optionalKindsParitySchema, h),
    }));

    const psl = await pslContract({
      "fasti.prisma": renderPrismaSchema(optionalKindsParitySchema, {}, "O"),
    });

    expect(psl.storage.namespaces["public"]?.entries.table).toStrictEqual(
      ts.storage.namespaces.public.entries.table
    );
    expect(psl.storage.storageHash).toBe(ts.storage.storageHash);
  });
});

/** The storage tables Prisma compiles from `files`, by physical name. */
async function tables(files: Readonly<Record<string, string>>) {
  const { storage } = await pslContract(files);
  const table = storage.namespaces["public"]?.entries.table;

  assert(table !== undefined, "the contract has no public tables");

  return table;
}

describe("prismaSchema beside models the app keeps, with `omit`", () => {
  const schema = defineSchema({
    names: {
      columns: {
        booking: {
          end: "ends_at",
          resourceId: "staff_id",
          start: "starts_at",
        },
      },
      tables: { block: "time_off", booking: "appointments" },
    },
    plugins: [availability(), blocks({ fields: {} })],
    resource: { idType: column.uuid() },
  });

  /** The app's own Booking model: fasti's columns, plus a relation, two columns, an index and its own check. */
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
  memo String? @map("memo")
  staff Staff @relation(fields: [staffId], references: [id], onDelete: Restrict, index: false)
  @@index([source], map: "appointments_source_idx")
  @@check(expression: sql\`"status" in ('booked') or "status" in ('cancelled')\`, name: "appointments_status_allowed")
  @@map("appointments")
}
`;

  /** The app's own Block model. */
  const appBlock = `// use prisma-8
model TimeOff {
  id Uuid @id
  staffId Uuid @map("resourceId")
  start DateTime(as: temporal, precision: 3)
  end DateTime(as: temporal, precision: 3)
  reason String @default("holiday")
  @@map("time_off")
}
`;

  it("Prisma refuses the full output, which declares the app's table again", async () => {
    await expect(
      pslContract({ "app.prisma": app, "fasti.prisma": prismaSchema(schema) })
    ).rejects.toMatchObject({
      cause: {
        meta: { code: "CONTRACT.NAME_DUPLICATE", name: "appointments" },
      },
    });
  });

  it("compiles with the Booking omitted: the app's tables unchanged, only the Plugins' added", async () => {
    const appOnly = await tables({ "app.prisma": app });

    const { availabilityRule, time_off, ...rest } = await tables({
      "app.prisma": app,
      "fasti.prisma": prismaSchema(schema, {
        omit: ["booking"],
        references: { field: "id", model: "Staff" },
      }),
    });

    expect(rest).toStrictEqual(appOnly);
    expect(Object.keys(rest).toSorted()).toStrictEqual([
      "appointments",
      "staff",
    ]);
    expect(availabilityRule).toBeDefined();
    expect(time_off).toBeDefined();
  });

  it("compiles beside an app-owned Plugin table", async () => {
    const appOnly = await tables({
      "app.prisma": app,
      "block.prisma": appBlock,
    });

    const { availabilityRule, ...rest } = await tables({
      "app.prisma": app,
      "block.prisma": appBlock,
      "fasti.prisma": prismaSchema(schema, { omit: ["booking", "block"] }),
    });

    expect(rest).toStrictEqual(appOnly);
    expect(availabilityRule).toBeDefined();
  });

  it("changes nothing when every table is omitted: the file is only its header", async () => {
    const appOnly = await pslContract({ "app.prisma": app });

    const withHeader = await pslContract({
      "app.prisma": app,
      "fasti.prisma": prismaSchema(schema, {
        omit: ["booking", "block", "availabilityRule"],
      }),
    });

    expect(withHeader.storage.storageHash).toBe(appOnly.storage.storageHash);
  });
});
