import { describe, expect, expectTypeOf, it } from "vitest";

import { definePolicy as defineEffectPolicy } from "../effect/index.js";
import { column, definePolicy, defineSchema } from "../index.js";

const schema = defineSchema({
  booking: {
    fields: {
      customerId: { required: true, type: column.text() },
      notes: { required: false, type: column.text() },
    },
  },
});

/** Never reached: each definition throws first. */
function define(
  appliesTo: readonly string[],
  requiresFields: string | readonly unknown[]
) {
  return () =>
    definePolicy(
      schema,
      // @ts-expect-error -- pass an untyped declaration through the public constructor.
      { appliesTo, name: "bad", requiresFields },
      () => null
    );
}

function check({ fields }: { fields: { customerId: string } }) {
  return fields.customerId;
}

/** Never called. */
function refused(
  key: "customerId" | "notes",
  optional: { readonly requiresFields?: readonly ["customerId"] }
) {
  const params = { appliesTo: ["book"], name: "p" } as const;
  const keys: ("customerId" | "notes")[] = ["customerId"];

  // @ts-expect-error -- a callback cannot opt in on its own.
  definePolicy(schema, params, check);
  // @ts-expect-error -- nor can a loader.
  definePolicy(schema, params, check, () => null);
  // @ts-expect-error -- the Effect form uses the same declaration.
  defineEffectPolicy(schema, params, check);
  // @ts-expect-error -- the array may contain only one key, or none.
  definePolicy(schema, { ...params, requiresFields: keys }, () => null);
  // @ts-expect-error -- one key of a union does not supply both fields.
  definePolicy(schema, { ...params, requiresFields: [key] }, () => null);
  // @ts-expect-error -- the declaration could be absent.
  definePolicy(schema, { ...params, ...optional }, check);

  return [
    definePolicy(
      schema,
      // @ts-expect-error -- a base column isn't a Developer Field.
      { appliesTo: ["book"], name: "p", requiresFields: ["start"] },
      () => null
    ),
    definePolicy(
      schema,
      // @ts-expect-error -- cancel takes no requiresFields.
      { appliesTo: ["cancel"], name: "p", requiresFields: ["notes"] },
      () => null
    ),
    definePolicy(
      schema,
      // @ts-expect-error -- nor does a mix with cancel.
      { appliesTo: ["book", "cancel"], name: "p", requiresFields: ["notes"] },
      () => null
    ),
    definePolicy(
      schema,
      { appliesTo: ["book"], name: "p", requiresFields: ["notes"] },
      // @ts-expect-error -- customerId wasn't declared.
      ({ fields }) => fields.customerId
    ),
    definePolicy(
      schema,
      { appliesTo: ["book"], name: "p" },
      // @ts-expect-error -- without requiresFields there is no `fields`.
      ({ fields }) => fields
    ),
  ];
}

describe("definePolicy with requiresFields", () => {
  it("throws on a base column, an unknown field, a non-array, and a target other than book and reschedule", () => {
    expect(define(["book"], ["start"])).toThrow(/requires start/u);
    expect(define(["book"], ["toString"])).toThrow(/requires toString/u);
    expect(define(["book"], "customerId")).toThrow(/must be an array/u);
    expect(define(["cancel"], ["customerId"])).toThrow(/book and reschedule/u);
    expect(define(["book", "cancel"], ["customerId"])).toThrow(
      /book and reschedule/u
    );
  });

  it("validates every key and restricts even an empty declaration to supported targets", () => {
    expect(define(["reschedule"], [undefined, "id"])).toThrow(TypeError);
    expect(define(["book"], [["customerId"]])).toThrow(TypeError);
    expect(define(["book", "cancel"], [])).toThrow(/book and reschedule/u);
    expect(define(["book"], [])).not.toThrow();
  });

  it("checks names, targets and access in the types", () => {
    const policy = definePolicy(
      schema,
      {
        appliesTo: ["book"],
        name: "p",
        requiresFields: ["customerId", "notes", "notes"],
      },
      () => null
    );

    expectTypeOf(refused).toBeFunction();
    expectTypeOf<Parameters<typeof policy.check>[0]["fields"]>().toEqualTypeOf<
      Readonly<{ customerId: string; notes: string | null }>
    >();

    expect(policy.requiresFields).toStrictEqual(["customerId", "notes"]);
  });
});
