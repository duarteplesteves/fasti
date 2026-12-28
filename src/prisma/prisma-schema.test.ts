import { describe, expect, it } from "vitest";

import { blocks } from "../framework/plugins/blocks.js";
import { defineSchema } from "../schema/define-schema.js";
import { holidays } from "../test-utils/holidays-plugin.js";
import {
  defaultParitySchema,
  renamedParitySchema,
} from "../test-utils/parity-schemas.js";
import { prismaSchema } from "./prisma-schema.js";
import type { PrismaSchemaOptions } from "./prisma-schema.js";

/** The model names a `.prisma` text declares, in order. */
function modelNames(text: string): string[] {
  return [...text.matchAll(/^model (?<name>\w+) \{$/gmu)].map(
    (match) => match.groups?.["name"] ?? ""
  );
}

/** Booking and one Plugin table, under their logical names. */
const small = defineSchema({ plugins: [blocks({ fields: {} })] });

/** `small`'s whole file, as 0.11.0 wrote it. */
const smallFile = `// use prisma-8
// Written by prismaSchema (@fastijs/scheduler). Don't edit: prisma.config.ts rewrites it.

model FastiBooking {
  id Uuid @id @map("id")
  resourceId String @map("resourceId")
  start DateTime(as: temporal, precision: 3) @map("start")
  end DateTime(as: temporal, precision: 3) @map("end")
  status String @map("status")

  @@index([resourceId, start, end], map: "booking_resource_start_idx")
  @@check(expression: sql\`"status" in ('booked') or "status" in ('cancelled')\`, name: "booking_fasti_status")
  @@map("booking")
}

model FastiBlock {
  id Uuid @id @map("id")
  resourceId String @map("resourceId")
  start DateTime(as: temporal, precision: 3) @map("start")
  end DateTime(as: temporal, precision: 3) @map("end")

  @@index([resourceId, start, end], map: "block_resource_start_idx")
  @@map("block")
}
`;

describe(prismaSchema, () => {
  it("writes the same file as before `omit` existed", () => {
    expect(prismaSchema(small)).toBe(smallFile);
  });

  it("opens with `// use prisma-8`, without which Prisma skips the file once another file has it (I-header)", () => {
    expect(prismaSchema(defaultParitySchema).split("\n")[0]).toBe(
      "// use prisma-8"
    );
  });

  it("names models by logical table, so a rename in `names` plans as a RENAME (I-stable-models)", () => {
    expect(modelNames(prismaSchema(renamedParitySchema))).toStrictEqual(
      modelNames(prismaSchema(defaultParitySchema))
    );
    expect(modelNames(prismaSchema(defaultParitySchema))).toStrictEqual([
      "FastiBooking",
      "FastiAvailabilityRule",
      "FastiBlock",
    ]);
  });

  it("relates to your Resource model only with `references`", () => {
    expect(prismaSchema(defaultParitySchema)).not.toContain("fastiResource");
    expect(
      prismaSchema(defaultParitySchema, {
        references: { field: "id", model: "Staff" },
      })
    ).toContain(
      "fastiResource Staff @relation(fields: [resourceId], references: [id], onDelete: Restrict, index: false)"
    );
  });
});

describe("prismaSchema's `omit`", () => {
  /** With a table of a third-party Plugin, and the Block table renamed. */
  const mixed = defineSchema({
    names: { tables: { block: "time_off" } },
    plugins: [blocks({ fields: {} }), holidays({ eveHours: 1 })],
  });

  it("leaves out exactly the named models, in the order of the rest", () => {
    expect(modelNames(prismaSchema(mixed))).toStrictEqual([
      "FastiBooking",
      "FastiBlock",
      "FastiHoliday",
    ]);
    expect(
      modelNames(prismaSchema(mixed, { omit: ["booking"] }))
    ).toStrictEqual(["FastiBlock", "FastiHoliday"]);
    expect(modelNames(prismaSchema(mixed, { omit: ["block"] }))).toStrictEqual([
      "FastiBooking",
      "FastiHoliday",
    ]);
    expect(
      modelNames(prismaSchema(mixed, { omit: ["holiday", "booking"] }))
    ).toStrictEqual(["FastiBlock"]);
    expect(
      modelNames(prismaSchema(mixed, { omit: ["block", "block"] }))
    ).toStrictEqual(["FastiBooking", "FastiHoliday"]);
  });

  it("writes only the header when every table is omitted, so a rewrite removes stale models", () => {
    expect(prismaSchema(small, { omit: ["booking", "block"] })).toBe(
      "// use prisma-8\n// Written by prismaSchema (@fastijs/scheduler). Don't edit: prisma.config.ts rewrites it.\n\n\n"
    );
  });

  it("changes nothing when empty, nor in a later full file from the same schema", () => {
    expect(prismaSchema(small, { omit: [] })).toBe(smallFile);

    prismaSchema(small, { omit: ["booking"] });

    expect(prismaSchema(small)).toBe(smallFile);
  });

  it("takes logical names on a renamed schema, and keeps the other tables' names and foreign keys", () => {
    const text = prismaSchema(renamedParitySchema, {
      omit: ["booking", "availabilityRule"],
      references: { field: "id", model: "Staff" },
    });

    expect(modelNames(text)).toStrictEqual(["FastiBlock"]);
    expect(text).toContain('@@map("p_time_off")');
    expect(text).toContain('resourceId Int4 @map("p_off_staff_id")');
    expect(text).toContain("fastiResource Staff @relation(");
  });

  it("refuses a name that isn't a logical table of the schema, naming it", () => {
    // @ts-expect-error availability() isn't installed
    expect(() => prismaSchema(mixed, { omit: ["availabilityRule"] })).toThrow(
      'prismaSchema: `omit` names "availabilityRule", which isn\'t a table of the schema; use "booking", "block", "holiday".'
    );
    // @ts-expect-error a physical name
    expect(() => prismaSchema(mixed, { omit: ["time_off"] })).toThrow(
      '"time_off"'
    );
    // @ts-expect-error a Plugin's name
    expect(() => prismaSchema(mixed, { omit: ["blocks"] })).toThrow('"blocks"');
    expect(() =>
      // @ts-expect-error a model's name, beside a valid key
      prismaSchema(mixed, { omit: ["block", "FastiBooking"] })
    ).toThrow('"FastiBooking"');
  });

  it("accepts options held in variables, unless they are typed for another schema", () => {
    const omit = ["booking", "holiday"] as const;

    const defaults: PrismaSchemaOptions = {
      references: { field: "id", model: "Staff" },
    };

    const forMixed: PrismaSchemaOptions<"booking" | "holiday"> = { omit };
    const withoutPlugins = defineSchema({});

    expect(modelNames(prismaSchema(mixed, { omit }))).toStrictEqual([
      "FastiBlock",
    ]);
    expect(prismaSchema(mixed, defaults)).toContain("fastiResource Staff");
    expect(prismaSchema(withoutPlugins, defaults)).toContain(
      "fastiResource Staff"
    );
    expect(
      modelNames(prismaSchema(withoutPlugins, { omit: ["booking"] }))
    ).toStrictEqual([]);
    // @ts-expect-error `withoutPlugins` has no `holiday` table
    expect(() => prismaSchema(withoutPlugins, forMixed)).toThrow('"holiday"');
  });
});
