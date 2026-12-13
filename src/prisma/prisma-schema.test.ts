import { describe, expect, it } from "vitest";

import {
  defaultParitySchema,
  renamedParitySchema,
} from "../test-utils/parity-schemas.js";
import { prismaSchema } from "./prisma-schema.js";

/** The model names a `.prisma` text declares, in order. */
function modelNames(text: string): string[] {
  return [...text.matchAll(/^model (?<name>\w+) \{$/gmu)].map(
    (match) => match.groups?.["name"] ?? ""
  );
}

describe(prismaSchema, () => {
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
