import { assert, describe, expect, expectTypeOf, it } from "vitest";

import { defineAdapter } from "../adapter/index.js";
import {
  buffer,
  column,
  createScheduler,
  definePlugin,
  definePolicy,
  defineSchema,
  notice,
} from "../index.js";
import type { AnyPlainPolicyOf, InvalidParams } from "../index.js";
import { memoryAdapter } from "../memory/index.js";
import { refuse } from "../test-utils/refuse.js";
import { unwrap } from "../test-utils/results.js";
import { mintBookingId } from "./booking-id.js";

/** Two required text Developer Fields, a third no Policy needs, a nullable one and an Instant. */
const schema = defineSchema({
  booking: {
    fields: {
      customerId: { required: true, type: column.text() },
      notes: { required: false, type: column.text() },
      paymentReference: { required: true, type: column.text() },
      remindAt: { required: false, type: column.instant() },
      serviceId: { required: true, type: column.text() },
    },
  },
});

/** `hour` o'clock UTC on Monday 3 June 2030. */
function at(hour: number): Temporal.Instant {
  return Temporal.Instant.from("2030-06-03T00:00:00Z").add({ hours: hour });
}

const slot = { end: at(10), resourceId: "staff-a", start: at(9) };

/** One Grid start: `slot`. */
const search = {
  duration: 60,
  from: at(9),
  interval: 60,
  resourceId: "staff-a",
  timezone: "UTC",
  to: at(10),
};

const rest = { paymentReference: "secret-card", serviceId: "cut" };

/** Refuses customer A, and records what `load` and `check` each saw. */
function customerLimit() {
  const seen: unknown[] = [];

  const policy = definePolicy(
    schema,
    {
      appliesTo: ["book", "reschedule"],
      name: "customerLimit",
      requiresFields: ["customerId"],
    },
    ({ fields }) => {
      seen.push(fields);

      return { limited: fields.customerId === "A" };
    },
    ({ fields }, { limited }) => {
      seen.push(fields);

      return limited ? { reason: "limit" } : null;
    }
  );

  return { policy, seen };
}

describe("a Policy that requires a Developer Field", () => {
  it("hides the slot and refuses the write for customer A, and accepts B, seeing only the field it named", async () => {
    const { policy, seen } = customerLimit();

    const scheduler = createScheduler({
      adapter: memoryAdapter(),
      policies: [policy],
      schema,
    });

    await expect(
      scheduler.findSlots({ ...search, fields: { customerId: "A" } })
    ).resolves.toStrictEqual({ ok: true, value: [] });
    await expect(
      scheduler.book({ ...slot, fields: { ...rest, customerId: "A" } })
    ).resolves.toStrictEqual({
      error: {
        _tag: "PolicyViolation",
        violations: [{ detail: { reason: "limit" }, policy: "customerLimit" }],
      },
      ok: false,
    });
    await expect(
      scheduler.findSlots({ ...search, fields: { customerId: "B" } })
    ).resolves.toMatchObject({ ok: true, value: [{ resourceId: "staff-a" }] });
    await expect(
      scheduler.book({ ...slot, fields: { ...rest, customerId: "B" } })
    ).resolves.toMatchObject({ ok: true, value: { customerId: "B" } });

    const [a, b] = [{ customerId: "A" }, { customerId: "B" }];

    expect(seen).toStrictEqual([a, a, a, a, b, b, b, b]);
  });
});

/** Every verb and the lock refuse: proves a call reached no Adapter. */
const noCalls = defineAdapter(() => ({
  getBooking: refuse,
  listBookings: refuse,
  withResourceLock: refuse,
}));

/** Refuses when `serviceId` is "closed"; no loader. */
const serviceOpen = definePolicy(
  schema,
  {
    appliesTo: ["book"],
    name: "serviceOpen",
    requiresFields: ["serviceId", "customerId"],
  },
  ({ fields }) => (fields.serviceId === "closed" ? { closed: true } : null)
);

/** Refuses a move whose `notes` or `remindAt` are set. */
const bareMove = definePolicy(
  schema,
  {
    appliesTo: ["reschedule"],
    name: "bareMove",
    requiresFields: ["notes", "remindAt"],
  },
  ({ fields: { notes, remindAt } }) =>
    notes === null && remindAt === null ? null : { notes, remindAt }
);

/** The issue paths of a call that must be InvalidParams. */
async function paths(
  call: Promise<
    | { readonly ok: true }
    | {
        readonly ok: false;
        readonly error: InvalidParams | { readonly _tag: string };
      }
  >
) {
  const result = await call;

  expect(result).toMatchObject({ error: { _tag: "InvalidParams" }, ok: false });
  expect(JSON.stringify(result)).not.toContain("secret");

  assert(!result.ok && "issues" in result.error, "expected InvalidParams");

  return result.error.issues.map((issue) => issue.path);
}

/** `value` past the types, as a plain-JS caller passes it. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- the point is to pass anything.
function untyped(value: unknown): never {
  // SAFETY: only for calls that must be refused at runtime.
  return value as never;
}

/** Never reached: each definition throws first. */
function define(
  appliesTo: readonly string[],
  requiresFields: string | readonly string[]
) {
  return () =>
    definePolicy(
      schema,
      untyped({ appliesTo, name: "bad", requiresFields }),
      () => null
    );
}

/** Never called. */
function refused() {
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
      {
        appliesTo: ["book", "cancel"],
        name: "p",
        // @ts-expect-error -- nor does a mix with cancel.
        requiresFields: ["notes"],
      },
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

  it("takes an empty list on any target", () => {
    expect(define(["book", "cancel"], [])).not.toThrow();
  });

  it("checks names, targets and access in the types", () => {
    expectTypeOf(refused).toBeFunction();
    expectTypeOf<
      Parameters<typeof bareMove.check>[0]["fields"]
    >().toEqualTypeOf<
      Readonly<{ notes: string | null; remindAt: Temporal.Instant | null }>
    >();
  });
});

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

describe("a search's `fields` types", () => {
  const { policy } = customerLimit();

  /** Never called: only the types are checked. */
  function calls() {
    const scheduler = createScheduler({
      adapter: memoryAdapter(),
      policies: [
        policy,
        serviceOpen,
        bareMove,
        notice(schema, {
          appliesTo: ["book", "cancel"],
          minimum: 0,
          name: "notice",
        }),
        buffer(schema, { appliesTo: ["book"], minimum: 0, name: "buffer" }),
      ],
      schema,
    });

    const { resourceId, ...rest_ } = search;
    const first = { ...rest_, resourceIds: [resourceId] };
    const both = { customerId: "A", serviceId: "cut" };
    const move = { ...search, excludeBookingId: mintBookingId() };
    const relax = ["customerLimit", "serviceOpen"] as const;

    return [
      scheduler.findSlots({ ...search, fields: both }),
      scheduler.findSlots({ ...search, fields: both, relax }),
      scheduler.findFirstSlot({ ...first, fields: both }),
      // @ts-expect-error -- serviceId is missing.
      scheduler.findSlots({ ...search, fields: { customerId: "A" } }),
      // @ts-expect-error -- serviceId is missing.
      scheduler.findFirstSlot({ ...first, fields: { customerId: "A" } }),
      // @ts-expect-error -- fields is missing.
      scheduler.findSlots(search),
      // @ts-expect-error -- relaxed Policies still run, so still need theirs.
      scheduler.findSlots({ ...search, relax }),
      // @ts-expect-error -- a wrong value.
      scheduler.findSlots({ ...search, fields: { ...both, serviceId: 1 } }),
      // @ts-expect-error -- only reschedule needs notes.
      scheduler.findSlots({ ...search, fields: { ...both, notes: null } }),
      scheduler.findSlots(move),
      scheduler.findFirstSlot({
        ...first,
        excludeBookingId: move.excludeBookingId,
      }),
      scheduler.findSlots({
        ...move,
        fields: { customerId: "B", notes: null },
      }),
      scheduler.findFirstSlot({
        ...first,
        excludeBookingId: move.excludeBookingId,
        fields: { notes: "x" },
      }),
      // @ts-expect-error -- only book needs serviceId.
      scheduler.findSlots({ ...move, fields: { serviceId: "x" } }),
      // @ts-expect-error -- customerId isn't nullable.
      scheduler.findSlots({ ...move, fields: { customerId: null } }),
    ];
  }

  it("require the union over book's Policies, and a patch of reschedule's with excludeBookingId", () => {
    expectTypeOf(calls).toBeFunction();
    expectTypeOf(inline).toBeFunction();
    expectTypeOf(widened).toBeFunction();
  });
});

describe("invalid fields from an untyped caller", () => {
  const { policy, seen } = customerLimit();

  const scheduler = createScheduler({
    adapter: noCalls,
    policies: [policy, serviceOpen, bareMove],
    schema,
  });

  it("refuses missing, null and wrongly typed ones before any Adapter call or load", async () => {
    const both = [
      ["fields", "customerId"],
      ["fields", "serviceId"],
    ];

    for (const fields of [
      undefined,
      null,
      {},
      { customerId: undefined },
      { customerId: null, serviceId: null },
      { customerId: { secret: 1 }, serviceId: 7 },
    ]) {
      await expect(
        paths(scheduler.findSlots(untyped({ ...search, fields })))
      ).resolves.toStrictEqual(both);
      await expect(
        paths(
          scheduler.findFirstSlot(
            untyped({ ...search, fields, resourceIds: ["a", "b"] })
          )
        )
      ).resolves.toStrictEqual(both);
      await expect(
        paths(scheduler.book(untyped({ ...slot, fields })))
      ).resolves.toStrictEqual(both);
    }

    await expect(
      paths(
        scheduler.findSlots(
          untyped({ ...search, relax: ["customerLimit", "serviceOpen"] })
        )
      )
    ).resolves.toStrictEqual(both);
    expect(seen).toStrictEqual([]);
  });

  it("refuses a bad patch on a move and on its searches", async () => {
    const id = mintBookingId();

    for (const [fields, path] of [
      [{ customerId: null }, "customerId"],
      [{ notes: 4 }, "notes"],
      [{ remindAt: "2030-06-03T09:00:00Z" }, "remindAt"],
    ] as const) {
      const move = { ...search, excludeBookingId: id, fields };

      await expect(
        paths(scheduler.findSlots(untyped(move)))
      ).resolves.toStrictEqual([["fields", path]]);
      await expect(
        paths(scheduler.findFirstSlot(untyped({ ...move, resourceIds: ["a"] })))
      ).resolves.toStrictEqual([["fields", path]]);
      await expect(
        paths(
          scheduler.reschedule(
            untyped({ end: slot.end, fields, id, start: slot.start })
          )
        )
      ).resolves.toStrictEqual([["fields", path]]);
    }
  });

  it("reports them with the search's other issues, and keeps no Resources as null", async () => {
    await expect(
      paths(
        scheduler.findSlots(
          untyped({ ...search, interval: 0, relax: ["nope"] })
        )
      )
    ).resolves.toStrictEqual([
      ["interval"],
      ["relax", 0],
      ["fields", "customerId"],
      ["fields", "serviceId"],
    ]);
    await expect(
      scheduler.findFirstSlot(untyped({ ...search, resourceIds: [] }))
    ).resolves.toStrictEqual({ ok: true, value: null });
  });

  it("checks each column kind", async () => {
    const kinds = defineSchema({
      booking: {
        fields: {
          count: { required: true, type: column.integer() },
          paid: { required: true, type: column.boolean() },
          ref: { required: true, type: column.uuid() },
          until: { required: true, type: column.instant() },
        },
      },
    });

    const { findSlots } = createScheduler({
      adapter: memoryAdapter(),
      policies: [
        definePolicy(
          kinds,
          {
            appliesTo: ["book"],
            name: "all",
            requiresFields: ["count", "paid", "ref", "until"],
          },
          () => null
        ),
      ],
      schema: kinds,
    });

    await expect(
      paths(
        findSlots(
          untyped({
            ...search,
            fields: { count: 1.5, paid: 1, ref: 2, until: 3 },
          })
        )
      )
    ).resolves.toHaveLength(4);
    await expect(
      findSlots({
        ...search,
        fields: { count: 0, paid: false, ref: "", until: at(1) },
      })
    ).resolves.toMatchObject({ ok: true, value: [{}] });
  });
});

describe("what each Policy sees", () => {
  it("is only its own fields, frozen; a Policy or Plugin that named none gets no `fields`", async () => {
    const keys: string[] = [];

    /** Records which keys `value` has. */
    // oxlint-disable-next-line anti-slop/no-object-parameters -- only its keys matter.
    function record(who: string, value: object) {
      keys.push(`${who}: ${Object.keys(value).toSorted().join(" ")}`);
    }

    const plugin = definePlugin({
      actions: {},
      name: "spy",
      policies: [
        {
          appliesTo: ["book"],
          check: (candidate) => {
            record("plugin check", candidate);

            return null;
          },
          load: async (ctx) => {
            record("plugin load", ctx);

            return await Promise.resolve(null);
          },
          name: "spyPolicy",
        },
      ],
    });

    const spied = defineSchema({
      booking: { fields: schema.booking.fields },
      plugins: [plugin],
    });

    const plain = definePolicy(
      spied,
      { appliesTo: ["book"], name: "plain" },
      (ctx) => {
        record("plain load", ctx);
      },
      (candidate) => {
        record("plain check", candidate);

        return null;
      }
    );

    const mutating = definePolicy(
      spied,
      { appliesTo: ["book"], name: "mutating", requiresFields: ["notes"] },
      ({ fields }) => Reflect.set(fields, "notes", "changed"),
      ({ fields }, changed) => {
        expect(changed).toBeFalsy();
        expect(fields).toStrictEqual({ notes: null });

        return null;
      }
    );

    const scheduler = createScheduler({
      adapter: memoryAdapter(),
      policies: [plain, mutating],
      schema: spied,
    });

    unwrap(await scheduler.findSlots({ ...search, fields: { notes: null } }));
    unwrap(
      await scheduler.book({ ...slot, fields: { ...rest, customerId: "A" } })
    );

    const once = [
      "plugin load: from now records resourceId to",
      "plain load: from now reads resourceId to",
      "plugin check: action end now resourceId start",
      "plain check: action end now resourceId start",
    ];

    expect(keys).toStrictEqual([...once, ...once]);
  });

  it("floors Instants to the millisecond, as the stored record", async () => {
    const seen: string[] = [];

    const policy = definePolicy(
      schema,
      {
        appliesTo: ["book"],
        name: "reminder",
        requiresFields: ["remindAt"],
      },
      ({ fields }) => {
        seen.push(String(fields.remindAt));

        return null;
      }
    );

    const scheduler = createScheduler({
      adapter: memoryAdapter(),
      policies: [policy],
      schema,
    });

    const remindAt = Temporal.Instant.from("2030-06-02T09:00:00.123456789Z");

    unwrap(await scheduler.findSlots({ ...search, fields: { remindAt } }));

    const booking = unwrap(
      await scheduler.book({
        ...slot,
        fields: { ...rest, customerId: "A", remindAt },
      })
    );

    expect(String(booking.remindAt)).toBe("2030-06-02T09:00:00.123Z");
    expect(seen).toStrictEqual([
      "2030-06-02T09:00:00.123Z",
      "2030-06-02T09:00:00.123Z",
    ]);
  });

  it("loads once per search, however many slots, and once per Resource", async () => {
    const { policy, seen } = customerLimit();
    let loads = 0;

    const counted = definePolicy(
      schema,
      { appliesTo: ["book"], name: "counted", requiresFields: ["serviceId"] },
      () => {
        loads += 1;
      },
      () => null
    );

    const scheduler = createScheduler({
      adapter: memoryAdapter(),
      policies: [policy, counted],
      schema,
    });

    const fields = { customerId: "B", serviceId: "cut" };

    const slots = unwrap(
      await scheduler.findSlots({ ...search, fields, to: at(19) })
    );

    expect(slots).toHaveLength(10);
    expect(loads).toBe(1);
    // One load and ten checks, all on the same projection.
    expect(new Set(seen).size).toBe(1);

    unwrap(
      await scheduler.findFirstSlot({
        ...search,
        fields,
        resourceIds: ["staff-a", "staff-b"],
      })
    );

    expect(loads).toBe(3);
  });
});

/** A Booking for customer `customerId` at `slot`, made without Policies. */
async function booked(customerId: string, notes: string | null = null) {
  const adapter = memoryAdapter();
  const { policy } = customerLimit();

  const booking = unwrap(
    await createScheduler({ adapter, schema }).book({
      ...slot,
      fields: { ...rest, customerId, notes },
    })
  );

  const scheduler = createScheduler({
    adapter,
    policies: [policy, serviceOpen, bareMove],
    schema,
  });

  return { adapter, booking, scheduler };
}

describe("moves", () => {
  it.each([
    { fields: undefined, name: "stored A", breaks: true, stored: "A" },
    { fields: undefined, name: "stored B", breaks: false, stored: "B" },
    {
      fields: { customerId: "B" },
      name: "A to B",
      breaks: false,
      stored: "A",
    },
    { fields: { customerId: "A" }, name: "B to A", breaks: true, stored: "B" },
  ])(
    "judges $name alike in both searches and the write",
    async ({ fields, breaks, stored }) => {
      const { adapter, booking, scheduler } = await booked(stored);
      const patch = fields === undefined ? {} : { fields };

      const move = {
        ...search,
        excludeBookingId: booking.id,
        from: at(12),
        to: at(13),
        ...patch,
      };

      const slots = unwrap(await scheduler.findSlots(move));

      const first = unwrap(
        await scheduler.findFirstSlot({ ...move, resourceIds: ["staff-a"] })
      );

      // The searches stored nothing.
      await expect(
        adapter(schema).getBooking(booking.id)
      ).resolves.toStrictEqual(booking);

      const relaxed = unwrap(
        await scheduler.findSlots({ ...move, relax: ["customerLimit"] })
      );

      const moved = await scheduler.reschedule({
        end: at(13),
        id: booking.id,
        start: at(12),
        ...patch,
      });

      expect(slots).toHaveLength(breaks ? 0 : 1);
      expect(first === null).toBe(breaks);
      expect(moved.ok).toBe(!breaks);
      expect(relaxed.map((s) => s.waived)).toStrictEqual([
        breaks
          ? [{ detail: { reason: "limit" }, policy: "customerLimit" }]
          : [],
      ]);
    }
  );

  it("keeps a stored nullable value the patch leaves out, and clears it on null", async () => {
    const { booking, scheduler } = await booked("B", "stored");
    const move = { end: at(13), id: booking.id, start: at(12) };

    await expect(scheduler.reschedule(move)).resolves.toMatchObject({
      error: {
        violations: [
          { detail: { notes: "stored", remindAt: null }, policy: "bareMove" },
        ],
      },
    });
    await expect(
      scheduler.reschedule({ ...move, fields: { notes: null } })
    ).resolves.toMatchObject({ ok: true, value: { notes: null } });
  });

  it("keeps `previous` as stored, beside the proposed fields", async () => {
    const { adapter, booking } = await booked("A");
    const seen: string[] = [];

    const compare = definePolicy(
      schema,
      {
        appliesTo: ["reschedule"],
        name: "compare",
        requiresFields: ["customerId"],
      },
      ({ fields, previous }) => {
        seen.push(`${previous.customerId} to ${fields.customerId}`);

        return null;
      }
    );

    const moved = unwrap(
      await createScheduler({
        adapter,
        policies: [compare],
        schema,
      }).reschedule({
        end: at(13),
        fields: { customerId: "B" },
        id: booking.id,
        start: at(12),
      })
    );

    expect(seen).toStrictEqual(["A to B"]);
    expect(moved.customerId).toBe("B");
  });

  it("judges the Booking's own time and a floored Instant patch as the write does", async () => {
    const { booking, scheduler } = await booked("B");
    const remindAt = Temporal.Instant.from("2030-06-02T09:00:00.123456789Z");
    const fields = { remindAt };
    const relax = ["bareMove"] as const;

    const [own] = unwrap(
      await scheduler.findSlots({
        ...search,
        excludeBookingId: booking.id,
        fields,
        relax,
      })
    );

    const moved = unwrap(
      await scheduler.reschedule({
        end: slot.end,
        fields,
        id: booking.id,
        relax,
        start: slot.start,
      })
    );

    const floored = Temporal.Instant.from("2030-06-02T09:00:00.123Z");

    expect(own?.waived).toStrictEqual([
      { detail: { notes: null, remindAt: floored }, policy: "bareMove" },
    ]);
    expect(moved.waived).toStrictEqual(own?.waived);
    expect(moved.remindAt).toStrictEqual(floored);
  });

  it("judges the row each retry reads afresh", async () => {
    const { adapter: inner, booking } = await booked("A");
    const seen: string[] = [];
    let locks = 0;

    // Between the first attempt's reads, someone moves the Booking to customer B.
    const adapter = defineAdapter<undefined, "records">((s) => {
      const raw = inner(s);

      return {
        ...raw,
        withResourceLock: async (id, work) => {
          locks += 1;

          if (locks > 1) {
            return await raw.withResourceLock(id, work);
          }

          unwrap(
            await createScheduler({ adapter: inner, schema }).reschedule({
              end: slot.end,
              fields: { customerId: "B" },
              id: booking.id,
              start: slot.start,
            })
          );

          return await raw.withResourceLock(
            id,
            async (locked) =>
              await work({
                ...locked,
                // SAFETY: `s` is `schema`, so `booking` is its record, read before the change.
                getBooking: async () => await Promise.resolve(booking as never),
              })
          );
        },
      };
    });

    const watch = definePolicy(
      schema,
      {
        appliesTo: ["reschedule"],
        name: "watch",
        requiresFields: ["customerId"],
      },
      ({ fields }) => {
        seen.push(fields.customerId);
      },
      () => null
    );

    unwrap(
      await createScheduler({ adapter, policies: [watch], schema }).reschedule({
        end: at(13),
        id: booking.id,
        start: at(12),
      })
    );

    expect(seen).toStrictEqual(["A", "B"]);
  });
});

describe("searches and writes at once", () => {
  it("judge each call by its own customer", async () => {
    const { policy } = customerLimit();

    const scheduler = createScheduler({
      adapter: memoryAdapter(),
      policies: [policy],
      schema,
    });

    const customers = ["A", "B", "A", "B"];

    const found = await Promise.all(
      customers.map(
        async (customerId) =>
          await scheduler.findSlots({ ...search, fields: { customerId } })
      )
    );

    const written = await Promise.all(
      customers.map(
        async (customerId, i) =>
          await scheduler.book({
            ...slot,
            fields: { ...rest, customerId },
            resourceId: `staff-${i}`,
          })
      )
    );

    expect(found.map((r) => unwrap(r).length)).toStrictEqual([0, 1, 0, 1]);
    expect(written.map((r) => r.ok)).toStrictEqual([false, true, false, true]);
  });

  it("agree on `waived`, and on a load failure", async () => {
    const { policy } = customerLimit();

    const failing = definePolicy(
      schema,
      { appliesTo: ["book"], name: "failing", requiresFields: ["customerId"] },
      async ({ fields, reads }) =>
        fields.customerId === "broken"
          ? await reads.listBookings(untyped(null))
          : null,
      () => null
    );

    const scheduler = createScheduler({
      adapter: memoryAdapter(),
      policies: [policy, failing],
      schema,
    });

    const waived = [{ detail: { reason: "limit" }, policy: "customerLimit" }];
    const relax = ["customerLimit"] as const;

    const [found] = unwrap(
      await scheduler.findSlots({
        ...search,
        fields: { customerId: "A" },
        relax,
      })
    );

    const booking = unwrap(
      await scheduler.book({
        ...slot,
        fields: { ...rest, customerId: "A" },
        relax,
      })
    );

    expect(found?.waived).toStrictEqual(waived);
    expect(booking.waived).toStrictEqual(waived);

    const later = { end: at(13), resourceId: "staff-a", start: at(12) };

    await expect(
      scheduler.findSlots({ ...search, fields: { customerId: "broken" } })
    ).resolves.toMatchObject({ error: { _tag: "AdapterError" } });
    await expect(
      scheduler.book({ ...later, fields: { ...rest, customerId: "broken" } })
    ).resolves.toMatchObject({ error: { _tag: "AdapterError" } });
  });
});
