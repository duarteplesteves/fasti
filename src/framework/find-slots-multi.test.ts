import { setTimeout } from "node:timers/promises";

import { Effect } from "effect";
import { assert, describe, expect, it } from "vitest";

import { defineAdapter } from "../adapter/index.js";
import { Scheduler as EffectScheduler } from "../effect/index.js";
import {
  column,
  createScheduler,
  definePolicy,
  defineSchema,
} from "../index.js";
import type { InvalidParams } from "../index.js";
import { memoryAdapter } from "../memory/index.js";
import {
  hundredIds,
  instrumented,
  midnights,
  plainSchema,
  refusing,
} from "../test-utils/multi-search.js";
import { unwrap } from "../test-utils/results.js";
import { untyped } from "../test-utils/untyped.js";
import { mintBookingId } from "./booking-id.js";

/** Monday 3 June 2030, 09:00 UTC. */
const nine = Temporal.Instant.from("2030-06-03T09:00:00Z");
const ten = nine.add({ hours: 1 });

/** Hourly starts at 09:00 and 10:00 UTC. */
const search = {
  duration: 60,
  from: nine,
  interval: 60,
  timezone: "UTC",
  to: nine.add({ hours: 2 }),
};

/** No Adapter call allowed. */
const untouched = createScheduler({
  adapter: refusing,
  policies: [],
  schema: plainSchema,
});

function memory() {
  return createScheduler({
    adapter: memoryAdapter(),
    policies: [],
    schema: plainSchema,
  });
}

/** The issues of a search that must be InvalidParams. */
async function issues(
  call: Promise<
    | { readonly ok: true }
    | {
        readonly ok: false;
        readonly error: InvalidParams | { readonly _tag: string };
      }
  >
) {
  const result = await call;

  assert(!result.ok && "issues" in result.error, "expected InvalidParams");

  return result.error.issues;
}

/** The path of each of those issues. */
async function paths(call: Parameters<typeof issues>[0]) {
  const all = await issues(call);

  return all.map((issue) => issue.path);
}

/** A duration that must never be chosen. */
function never(): number {
  throw new Error("no duration may be chosen");
}

/** Each slot as "hour Resource", then the Policies it waives. */
function list(
  slots: readonly {
    readonly start: Temporal.ZonedDateTime;
    readonly resourceId: string;
    readonly waived: readonly { readonly policy: string }[];
  }[]
) {
  return slots.map((s) =>
    [s.start.hour, s.resourceId, ...s.waived.map((w) => w.policy)].join(" ")
  );
}

/** Each slot as "start end Resource", with offsets to show DST. */
function times(
  slots: readonly {
    readonly start: Temporal.ZonedDateTime;
    readonly end: Temporal.ZonedDateTime;
    readonly resourceId: string;
  }[]
) {
  return slots.map(({ end, resourceId, start }) =>
    [
      ...[start, end].map(
        (t) =>
          `${t.toPlainTime().toString({ smallestUnit: "minute" })}${t.offset}`
      ),
      resourceId,
    ].join(" ")
  );
}

describe("findSlots with resourceIds", () => {
  it("lists every Resource's slots by start, a tie to the Resource listed first", async () => {
    const slots = unwrap(
      await memory().findSlots({ ...search, resourceIds: ["b", "a"] })
    );

    expect(
      slots.map((s) => [s.start.hour, s.end.hour, s.resourceId, s.waived])
    ).toStrictEqual([
      [9, 10, "b", []],
      [9, 10, "a", []],
      [10, 11, "b", []],
      [10, 11, "a", []],
    ]);
  });

  it("orders by the ids passed, not by which Resource's reads finish first", async () => {
    const inner = memoryAdapter();
    const finished: unknown[] = [];

    const adapter = defineAdapter<undefined, "records">((s) => {
      const raw = inner(s);

      return {
        ...raw,
        listBookings: async (q) => {
          await setTimeout(q.resourceId === "slow" ? 30 : 0);
          finished.push(q.resourceId);

          return await raw.listBookings(q);
        },
      };
    });

    const scheduler = createScheduler({
      adapter,
      policies: [],
      schema: plainSchema,
    });

    const slots = unwrap(
      await scheduler.findSlots({ ...search, resourceIds: ["slow", "fast"] })
    );

    expect(finished).toStrictEqual(["fast", "slow"]);
    expect(list(slots)).toStrictEqual([
      "9 slow",
      "9 fast",
      "10 slow",
      "10 fast",
    ]);
  });

  it("leaves out what each Resource has booked", async () => {
    const scheduler = memory();

    unwrap(await scheduler.book({ end: ten, resourceId: "a", start: nine }));

    const ids = { ...search, resourceIds: ["a", "b"] } as const;
    const slots = unwrap(await scheduler.findSlots(ids));

    expect(list(slots)).toStrictEqual(["9 b", "10 a", "10 b"]);
    expect(unwrap(await scheduler.findFirstSlot(ids))).toStrictEqual(slots[0]);
  });

  it("lists the slots of a Resource passed twice, twice", async () => {
    const { adapter, reads } = instrumented();

    const scheduler = createScheduler({
      adapter,
      policies: [],
      schema: plainSchema,
    });

    const slots = unwrap(
      await scheduler.findSlots({ ...search, resourceIds: ["a", "b", "a"] })
    );

    expect(list(slots)).toStrictEqual([
      "9 a",
      "9 b",
      "9 a",
      "10 a",
      "10 b",
      "10 a",
    ]);
    expect(reads.resourceIds).toHaveLength(3);
  });

  it("returns [] for no Resources, without an Adapter call, unless the search is invalid", async () => {
    await expect(
      untouched.findSlots({ ...search, resourceIds: [] })
    ).resolves.toStrictEqual({ ok: true, value: [] });
    await expect(
      paths(untouched.findSlots({ ...search, interval: 0, resourceIds: [] }))
    ).resolves.toStrictEqual([["interval"]]);
  });

  it("works in the Effect form", async () => {
    class Multi extends EffectScheduler<Multi, typeof plainSchema, undefined>()(
      "test/Multi"
    ) {}

    const slots = await Effect.gen(function* run() {
      const scheduler = yield* Multi;

      return yield* scheduler.findSlots({ ...search, resourceIds: ["b", "a"] });
    }).pipe(
      Effect.provide(
        Multi.layer({ adapter: memoryAdapter(), schema: plainSchema })
      ),
      Effect.runPromise
    );

    expect(list(slots)).toStrictEqual(["9 b", "9 a", "10 b", "10 a"]);
  });
});

describe("the order of findSlots with resourceIds", () => {
  it("orders slots across a DST fold and a DST gap by instant", async () => {
    const newYork = {
      duration: 60,
      interval: 60,
      resourceIds: ["b", "a"],
      timezone: "America/New_York",
    } as const;

    const fold = await memory().findSlots({
      ...newYork,
      from: Temporal.Instant.from("2030-11-03T05:00:00Z"),
      to: Temporal.Instant.from("2030-11-03T08:00:00Z"),
    });

    expect(times(unwrap(fold))).toStrictEqual([
      "01:00-04:00 01:00-05:00 b",
      "01:00-04:00 01:00-05:00 a",
      "02:00-05:00 03:00-05:00 b",
      "02:00-05:00 03:00-05:00 a",
    ]);

    const gap = await memory().findSlots({
      ...newYork,
      from: Temporal.Instant.from("2030-03-10T06:00:00Z"),
      to: Temporal.Instant.from("2030-03-10T08:00:00Z"),
    });

    expect(times(unwrap(gap))).toStrictEqual([
      "01:00-05:00 03:00-04:00 b",
      "01:00-05:00 03:00-04:00 a",
      "03:00-04:00 04:00-04:00 b",
      "03:00-04:00 04:00-04:00 a",
    ]);
  });

  it("returns exactly the slots of one search per Resource, interleaved", async () => {
    /** Refuses every start on `full`, half past on the others, and odd UTC hours on `sparse`. */
    const gate = definePolicy(
      plainSchema,
      { appliesTo: ["book"], name: "gate" },
      ({ resourceId, start }) => {
        const { hour, minute } = start.toZonedDateTimeISO("UTC");

        return resourceId === "full" ||
          minute === 30 ||
          (resourceId === "sparse" && hour % 2 === 1)
          ? { hour, minute }
          : null;
      }
    );

    const scheduler = createScheduler({
      adapter: memoryAdapter(),
      policies: [gate],
      schema: plainSchema,
    });

    // Across New York's fold, with fractional bounds and a length that varies by start.
    const params = {
      duration: (start: Temporal.ZonedDateTime) => 30 + start.hour * 15,
      from: Temporal.Instant.from("2030-11-03T03:59:59.5Z"),
      interval: 30,
      timezone: "America/New_York",
      to: Temporal.Instant.from("2030-11-03T12:00:00Z"),
    };

    const resourceIds = ["z", "full", "sparse", "a", "z"];

    for (const relax of [[], ["gate"]] as const) {
      const lists = await Promise.all(
        resourceIds.map(async (resourceId) =>
          unwrap(await scheduler.findSlots({ ...params, relax, resourceId }))
        )
      );

      // Each start in turn, then each Resource as passed.
      const starts = Array.from({ length: 17 }, (_start, i) =>
        Temporal.Instant.from("2030-11-03T04:00:00Z").add({ minutes: 30 * i })
      );

      const expected = starts.flatMap((start) =>
        lists.flatMap((slots) =>
          slots.filter((slot) => slot.start.toInstant().equals(start))
        )
      );

      const ids = { ...params, relax, resourceIds };
      const slots = unwrap(await scheduler.findSlots(ids));

      expect(slots).toHaveLength(relax.length === 0 ? 24 : 70);
      expect(slots).toStrictEqual(expected);
      expect(unwrap(await scheduler.findFirstSlot(ids))).toStrictEqual(
        slots[0]
      );
    }
  });
});

describe("an invalid selection from an untyped caller", () => {
  it("is refused when it has both keys or neither, whatever they hold", async () => {
    for (const selection of [
      {},
      { resourceId: "a", resourceIds: ["b"] },
      { resourceId: "", resourceIds: [] },
      { resourceId: "a", resourceIds: undefined },
    ]) {
      await expect(
        paths(untouched.findSlots(untyped({ ...search, ...selection })))
      ).resolves.toStrictEqual([["resourceIds"]]);
    }
  });

  it("is refused when resourceIds isn't an array", async () => {
    for (const resourceIds of [undefined, null, "a", new Set(["a"])]) {
      await expect(
        issues(untouched.findSlots(untyped({ ...search, resourceIds })))
      ).resolves.toStrictEqual([
        { message: "resourceIds must be an array.", path: ["resourceIds"] },
      ]);
    }
  });

  it("names each id of the wrong type, holes included", async () => {
    // oxlint-disable-next-line no-sparse-arrays -- the hole is the point.
    const resourceIds = ["a", 1, , null, ""];

    await expect(
      issues(untouched.findSlots(untyped({ ...search, resourceIds })))
    ).resolves.toStrictEqual(
      [1, 2, 3].map((i) => ({
        message: "A Resource id must be a string.",
        path: ["resourceIds", i],
      }))
    );
    await expect(
      paths(untouched.findSlots(untyped({ ...search, resourceId: undefined })))
    ).resolves.toStrictEqual([["resourceId"]]);
  });

  it("is reported with the search's other issues", async () => {
    await expect(
      paths(
        untouched.findSlots(
          untyped({ ...search, interval: 0, relax: ["no"], resourceIds: [1] })
        )
      )
    ).resolves.toStrictEqual([["resourceIds", 0], ["interval"], ["relax", 0]]);
    await expect(
      paths(
        untouched.findSlots(
          untyped({
            ...search,
            interval: 1440,
            resourceIds: [1],
            to: nine.add({ hours: 24 * 10_001 }),
          })
        )
      )
    ).resolves.toStrictEqual([["resourceIds", 0], ["resourceIds"]]);
  });

  it("takes safe integers, 0 included, when the schema's ids are integers", async () => {
    const schema = defineSchema({ resource: { idType: column.integer() } });

    const scheduler = createScheduler({
      adapter: memoryAdapter(),
      policies: [],
      schema,
    });

    const slots = unwrap(
      await scheduler.findSlots({ ...search, resourceIds: [1, 0] })
    );

    expect(slots.map((s) => s.resourceId)).toStrictEqual([1, 0, 1, 0]);
    expect(
      unwrap(await scheduler.findSlots({ ...search, resourceId: 0 }))
    ).toHaveLength(2);
    await expect(
      paths(
        scheduler.findSlots(
          untyped({ ...search, resourceIds: [0, "1", 1.5, 2 ** 53] })
        )
      )
    ).resolves.toStrictEqual([
      ["resourceIds", 1],
      ["resourceIds", 2],
      ["resourceIds", 3],
    ]);
  });
});

describe("the Grid-time budget over resourceIds", () => {
  /** A 15-minute Grid over 30 days: 2,880 Grid times per Resource. */
  const month = {
    ...search,
    interval: 15,
    to: nine.add({ hours: 24 * 30 }),
  };

  /** 10,001 Grid times on each Resource by the estimate. */
  const tooLong = {
    ...search,
    interval: 1440,
    to: nine.add({ hours: 24 * 10_001 }),
  };

  /** Three Grid times a day: 23:58, 3,333 whole days, then midnight. Estimated within the limit, really over it. */
  const justOver = {
    ...search,
    from: Temporal.Instant.from("2030-06-03T23:58:00Z"),
    interval: 719,
    to: Temporal.Instant.from("2030-06-03T23:58:00Z").add({
      hours: 24 * 3333,
      minutes: 3,
    }),
  };

  it("takes three Resources over a month at 15 minutes, and refuses four", async () => {
    const three = await memory().findSlots({
      ...month,
      resourceIds: ["a", "b", "c"],
    });

    expect(unwrap(three)).toHaveLength(8640);

    await expect(
      issues(
        untouched.findSlots({
          ...month,
          duration: never,
          resourceIds: ["a", "b", "c", "d"],
        })
      )
    ).resolves.toStrictEqual([
      {
        message:
          "Search covers 4 Resources × 2,880 Grid times = 11,520; the limit is 10,000. Split it into smaller ranges or fewer Resources.",
        path: ["resourceIds"],
      },
    ]);
  });

  it("counts an id passed twice, twice", async () => {
    await expect(
      paths(
        untouched.findSlots({ ...month, resourceIds: ["a", "a", "a", "a"] })
      )
    ).resolves.toStrictEqual([["resourceIds"]]);
  });

  it("refuses a range over the limit on its own, even for one Resource", async () => {
    await expect(
      issues(
        untouched.findSlots({
          ...tooLong,
          duration: never,
          resourceIds: ["a"],
        })
      )
    ).resolves.toStrictEqual([
      {
        message:
          "Search covers 1 Resource × 10,001 Grid times = 10,001; the limit is 10,000. Split it into smaller ranges.",
        path: ["resourceIds"],
      },
    ]);
    await expect(
      paths(untouched.findSlots({ ...tooLong, resourceIds: ["a", "b"] }))
    ).resolves.toStrictEqual([["resourceIds"]]);
  });

  it("refuses more Grid times than estimated, even for one Resource", async () => {
    await expect(
      issues(
        untouched.findSlots({
          ...justOver,
          duration: never,
          resourceIds: ["a"],
        })
      )
    ).resolves.toStrictEqual([
      {
        message:
          "Search covers 1 Resource × at least 10,001 Grid times = at least 10,001; the limit is 10,000. Split it into smaller ranges.",
        path: ["resourceIds"],
      },
    ]);
    await expect(
      paths(
        untouched.findSlots({
          ...search,
          ...midnights(1666),
          duration: never,
          resourceIds: ["a", "b", "c"],
        })
      )
    ).resolves.toStrictEqual([["resourceIds"]]);
  });

  it("searches exactly the limit, choosing each duration once per Resource", async () => {
    let calls = 0;

    const result = await memory().findSlots({
      ...midnights(2499),
      duration: () => {
        calls += 1;

        return 1;
      },
      resourceIds: ["a", "b"],
    });

    expect(unwrap(result)).toHaveLength(10_000);
    expect(calls).toBe(10_000);
  });

  it("keeps the search's other issues at their own paths", async () => {
    const outside = Temporal.Instant.from("+010001-01-01T00:00:00Z");

    for (const [params, expected] of [
      [{ ...tooLong, timezone: "Nope" }, [["timezone"], ["resourceIds"]]],
      [{ ...tooLong, to: outside }, [["to"]]],
      [{ ...search, to: nine }, [["to"]]],
      [{ ...tooLong, interval: 0 }, [["interval"]]],
    ] as const) {
      await expect(
        paths(untouched.findSlots({ ...params, resourceIds: ["a"] }))
      ).resolves.toStrictEqual(expected);
    }
  });

  it("stays at `to` for resourceId, for findFirstSlot and for no Resources", async () => {
    await expect(
      paths(untouched.findSlots({ ...tooLong, resourceId: "a" }))
    ).resolves.toStrictEqual([["to"]]);
    await expect(
      paths(untouched.findSlots({ ...justOver, resourceId: "a" }))
    ).resolves.toStrictEqual([["to"]]);

    for (const resourceIds of [[], ["a"], ["a", "b"]]) {
      await expect(
        paths(untouched.findFirstSlot({ ...tooLong, resourceIds }))
      ).resolves.toStrictEqual([["to"]]);
    }

    await expect(
      paths(untouched.findSlots({ ...tooLong, resourceIds: [] }))
    ).resolves.toStrictEqual([["to"]]);
  });
});

describe("Policies over resourceIds", () => {
  const schema = defineSchema({
    booking: { fields: { customer: { required: true, type: column.text() } } },
  });

  /** Refuses Ada before 10:00 on `a`; judges a move too. */
  const adaLate = definePolicy(
    schema,
    {
      appliesTo: ["book", "reschedule"],
      name: "adaLate",
      requiresFields: ["customer"],
    },
    ({ fields, resourceId, start }) =>
      fields.customer === "Ada" &&
      resourceId === "a" &&
      Temporal.Instant.compare(start, ten) < 0
        ? { until: 10 }
        : null
  );

  /** Refuses any new Booking on `b` before 10:00, but no move. */
  const bookLate = definePolicy(
    schema,
    { appliesTo: ["book"], name: "bookLate" },
    ({ resourceId, start }) =>
      resourceId === "b" && Temporal.Instant.compare(start, ten) < 0
        ? { until: 10 }
        : null
  );

  const ids = { ...search, resourceIds: ["a", "b"] } as const;

  function policed() {
    return createScheduler({
      adapter: memoryAdapter(),
      policies: [adaLate, bookLate],
      schema,
    });
  }

  it("judges each Resource by `fields` and `relax`, its first slot findFirstSlot's", async () => {
    const scheduler = policed();
    const ada = { ...ids, fields: { customer: "Ada" } } as const;
    const bob = { ...ids, fields: { customer: "Bob" } } as const;
    const strict = unwrap(await scheduler.findSlots(ada));

    expect(list(strict)).toStrictEqual(["10 a", "10 b"]);
    expect(unwrap(await scheduler.findFirstSlot(ada))).toStrictEqual(strict[0]);
    expect(list(unwrap(await scheduler.findSlots(bob)))).toStrictEqual([
      "9 a",
      "10 a",
      "10 b",
    ]);

    const relaxed = unwrap(
      await scheduler.findSlots({ ...ada, relax: ["adaLate"] })
    );

    expect(list(relaxed)).toStrictEqual(["9 a adaLate", "10 a", "10 b"]);
  });

  it("with excludeBookingId, judges as a move of that Booking on every Resource", async () => {
    const scheduler = policed();

    const { id } = unwrap(
      await scheduler.book({
        end: ten.add({ hours: 1 }),
        fields: { customer: "Ada" },
        resourceId: "a",
        start: ten,
      })
    );

    const move = { ...ids, excludeBookingId: id } as const;
    const slots = unwrap(await scheduler.findSlots(move));

    // Its own slot is free, `bookLate` doesn't run, and `adaLate` reads the stored customer.
    expect(list(slots)).toStrictEqual(["9 b", "10 a", "10 b"]);
    expect(unwrap(await scheduler.findFirstSlot(move))).toStrictEqual(slots[0]);
  });

  it("reports a missing field with the search's other issues", async () => {
    await expect(
      paths(
        policed().findSlots(untyped({ ...ids, interval: 0, relax: ["nope"] }))
      )
    ).resolves.toStrictEqual([
      ["interval"],
      ["relax", 0],
      ["fields", "customer"],
    ]);
  });
});

describe("failures and reads over resourceIds", () => {
  it("refuses an unknown excludeBookingId with BookingNotFound", async () => {
    const id = mintBookingId();

    await expect(
      memory().findSlots({
        ...search,
        excludeBookingId: id,
        resourceIds: ["a", "b"],
      })
    ).resolves.toStrictEqual({
      error: { _tag: "BookingNotFound", id },
      ok: false,
    });
  });

  it("fails with AdapterError when one Resource's read does", async () => {
    const scheduler = createScheduler({
      adapter: instrumented("r8").adapter,
      policies: [],
      schema: plainSchema,
    });

    await expect(
      scheduler.findSlots({ ...search, resourceIds: hundredIds })
    ).resolves.toMatchObject({ error: { _tag: "AdapterError" }, ok: false });
  });

  it("reads each Resource as often as findFirstSlot, at most eight at a time", async () => {
    const ids = { ...search, resourceIds: hundredIds };

    for (const run of [
      async (s: ReturnType<typeof memory>) => await s.findSlots(ids),
      async (s: ReturnType<typeof memory>) => await s.findFirstSlot(ids),
    ]) {
      const { adapter, reads } = instrumented();

      const scheduler = createScheduler({
        adapter,
        policies: [],
        schema: plainSchema,
      });

      await expect(run(scheduler)).resolves.toMatchObject({ ok: true });

      expect(reads.resourceIds).toHaveLength(100);
      expect(new Set(reads.resourceIds)).toStrictEqual(new Set(hundredIds));
      expect(reads.peak).toBe(8);
    }
  });
});
