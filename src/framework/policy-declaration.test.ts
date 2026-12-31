import { Effect } from "effect";
import { describe, expect, expectTypeOf, it } from "vitest";

import {
  Scheduler,
  definePolicy as defineEffectPolicy,
} from "../effect/index.js";
import {
  column,
  createScheduler,
  definePolicy,
  defineSchema,
} from "../index.js";
import type { AnyPlainPolicyOf } from "../index.js";
import { memoryAdapter } from "../memory/index.js";
import type { ResourceSelection, SearchInput } from "./find-slots.js";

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

declare const search: Omit<SearchInput, "excludeBookingId"> &
  ResourceSelection<typeof schema>;

/** Never called: Policies defined inline infer as well, with and without requiresFields. */
function inline() {
  const none = createScheduler({
    adapter: memoryAdapter(),
    policies: [
      definePolicy(schema, { appliesTo: ["book"], name: "p" }, () => null),
    ],
    schema,
  });

  const one = createScheduler({
    adapter: memoryAdapter(),
    policies: [
      definePolicy(
        schema,
        { appliesTo: ["book"], name: "p", requiresFields: ["notes"] },
        ({ fields }) => fields.notes
      ),
    ],
    schema,
  });

  return [
    none.findSlots(search),
    // @ts-expect-error -- no Policy needs any field.
    none.findSlots({ ...search, fields: { notes: null } }),
    one.findSlots({ ...search, fields: { notes: null } }),
    // @ts-expect-error -- a nullable field must be given, as null.
    one.findSlots({ ...search, fields: {} }),
    // @ts-expect-error -- undefined isn't null.
    one.findSlots({ ...search, fields: { notes: undefined } }),
  ];
}

/** Never called: Policies whose types were widened let every field through, unrequired. */
function widened(policies: readonly AnyPlainPolicyOf<typeof schema>[]) {
  const scheduler = createScheduler({
    adapter: memoryAdapter(),
    policies,
    schema,
  });

  return [
    scheduler.findSlots(search),
    scheduler.findSlots({ ...search, fields: { customerId: "A" } }),
    // @ts-expect-error -- not a Developer Field.
    scheduler.findSlots({ ...search, fields: { nope: "A" } }),
  ];
}

describe("definePolicy with requiresFields", () => {
  it("preserves inline requirements without inventing requirements after widening", () => {
    expectTypeOf(inline).toBeFunction();
    expectTypeOf(widened).toBeFunction();
  });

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

  it("rejects a copied Policy whose field list no longer matches its callbacks", () => {
    const params = {
      appliesTo: ["book"],
      name: "customer",
      requiresFields: ["customerId", "notes"],
    } as const;

    const policy = definePolicy(schema, params, check);
    const adapter = memoryAdapter();
    const copies = [{ ...policy, requiresFields: ["notes"] }] as const;

    expect(() =>
      // @ts-expect-error -- copying a Policy cannot redeclare its fields.
      // oxlint-disable-next-line typescript/no-unsafe-class-instance-assignment -- exercise the plain-JS registration guard too.
      createScheduler({ adapter, policies: copies, schema })
    ).toThrow(/definePolicy/u);
  });

  it("only builds the original field declarations registered with the Layer", async () => {
    let builds = 0;

    const native = defineEffectPolicy(
      schema,
      {
        appliesTo: ["book"],
        name: "customer",
        requiresFields: ["customerId", "notes"],
      },
      Effect.sync(() => {
        builds += 1;

        return ({ fields }) => Effect.succeed(fields.customerId);
      }),
      () => null
    );

    const policies: [typeof native] = [native];

    class App extends Scheduler<
      App,
      typeof schema,
      undefined,
      typeof policies
    >()("test/Registered") {}

    const replacements = [{ ...native, requiresFields: ["notes"] }] as const;
    const adapter = memoryAdapter();

    expect(() =>
      // @ts-expect-error -- a layer cannot substitute a copy with fewer fields.
      // oxlint-disable-next-line typescript/no-unsafe-class-instance-assignment -- exercise the plain-JS registration guard too.
      App.layer({ adapter, policies: replacements, schema })
    ).toThrow(/definePolicy/u);

    const layer = App.layer({ adapter, policies, schema });

    policies.pop();
    await Effect.runPromise(Effect.provide(App, layer));

    expect(builds).toBe(1);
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
    expect(Object.isFrozen(policy.requiresFields)).toBeTruthy();
    expect(Object.isFrozen(policy)).toBeTruthy();
  });
});
