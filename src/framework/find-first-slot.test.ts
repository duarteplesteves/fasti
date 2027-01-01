import { setTimeout } from "node:timers/promises";

import { Effect } from "effect";
import { assert, describe, expect, it } from "vitest";

import { defineAdapter } from "../adapter/index.js";
import { Scheduler as EffectScheduler } from "../effect/index.js";
import { createScheduler, definePolicy } from "../index.js";
import { memoryAdapter } from "../memory/index.js";
import {
  uuidIdResources,
  uuidIdSchema,
} from "../test-utils/conformance-schemas.js";
import {
  hundredIds,
  instrumented,
  midnights,
  plainSchema,
  refusing,
} from "../test-utils/multi-search.js";
import { unwrap } from "../test-utils/results.js";
import { mintBookingId } from "./booking-id.js";

const schema = uuidIdSchema;
const [a, b] = uuidIdResources;

/** Weekdays 09:00–17:00 in Lisbon (UTC+1 in June). */
const weekdays = {
  exceptions: [],
  recurrence: { daysOfWeek: [1, 2, 3, 4, 5], frequency: "weekly", interval: 1 },
  timeWindow: {
    end: Temporal.PlainTime.from("17:00"),
    start: Temporal.PlainTime.from("09:00"),
  },
  timezone: "Europe/Lisbon",
} as const;

/** A memory Adapter with `weekdays` stored for both Resources. */
async function seeded() {
  const adapter = memoryAdapter();
  const scheduler = createScheduler({ adapter, policies: [], schema });

  for (const resourceId of [a, b]) {
    unwrap(await scheduler.availability.set({ resourceId, rules: [weekdays] }));
  }

  return adapter;
}

/** Monday 3 June 2030, 09:00 Lisbon. */
const nine = Temporal.Instant.from("2030-06-03T08:00:00Z");

/** Monday 3 June 2030, hourly starts 08:00–16:00 Lisbon, on both Resources. */
const day = {
  duration: 60,
  from: Temporal.Instant.from("2030-06-03T07:00:00Z"),
  interval: 60,
  resourceIds: [a, b],
  timezone: "Europe/Lisbon",
  to: Temporal.Instant.from("2030-06-03T16:00:00Z"),
};

describe("findFirstSlot", () => {
  it("returns the earliest start across Resources", async () => {
    const scheduler = createScheduler({
      adapter: await seeded(),
      policies: [],
      schema,
    });

    unwrap(
      await scheduler.book({
        end: nine.add({ hours: 1 }),
        resourceId: a,
        start: nine,
      })
    );

    const first = unwrap(await scheduler.findFirstSlot(day));

    expect(first?.resourceId).toBe(b);
    expect(first?.start.hour).toBe(9);
    expect(first?.waived).toStrictEqual([]);
  });

  it("gives a tie to the Resource listed first", async () => {
    const scheduler = createScheduler({
      adapter: await seeded(),
      policies: [],
      schema,
    });

    const ab = unwrap(await scheduler.findFirstSlot(day));

    const ba = unwrap(
      await scheduler.findFirstSlot({ ...day, resourceIds: [b, a] })
    );

    expect(ab?.resourceId).toBe(a);
    expect(ba?.resourceId).toBe(b);
  });

  it("returns null when no Resource is free", async () => {
    const scheduler = createScheduler({
      adapter: await seeded(),
      policies: [],
      schema,
    });

    // Saturday: outside both Resources' rules.
    const saturday = {
      ...day,
      from: day.from.add({ hours: 120 }),
      to: day.to.add({ hours: 120 }),
    };

    await expect(scheduler.findFirstSlot(saturday)).resolves.toStrictEqual({
      ok: true,
      value: null,
    });
  });

  it("returns null for no Resources, without an Adapter call", async () => {
    const scheduler = createScheduler({
      adapter: refusing,
      policies: [],
      schema,
    });

    await expect(
      scheduler.findFirstSlot({ ...day, resourceIds: [] })
    ).resolves.toStrictEqual({ ok: true, value: null });
  });

  it("judges each Resource by the Policies, and returns a relaxed slot with waived", async () => {
    /** Breaks at a slot on `a` starting 09:00 Lisbon. */
    const aLate = definePolicy(
      schema,
      {
        appliesTo: ["book"],
        name: "aLate",
      },
      ({ resourceId, start }) =>
        resourceId === a && start.equals(nine) ? { late: true } : null
    );

    const scheduler = createScheduler({
      adapter: await seeded(),
      policies: [aLate],
      schema,
    });

    const strict = unwrap(await scheduler.findFirstSlot(day));

    expect(strict?.resourceId).toBe(b);

    const relaxed = unwrap(
      await scheduler.findFirstSlot({ ...day, relax: ["aLate"] })
    );

    expect(relaxed?.resourceId).toBe(a);
    expect(relaxed?.waived).toStrictEqual([
      { detail: { late: true }, policy: "aLate" },
    ]);
  });

  it("with excludeBookingId, lists that Booking's own slot", async () => {
    const scheduler = createScheduler({
      adapter: await seeded(),
      policies: [],
      schema,
    });

    const booked = unwrap(
      await scheduler.book({
        end: nine.add({ hours: 1 }),
        resourceId: a,
        start: nine,
      })
    );

    const first = unwrap(
      await scheduler.findFirstSlot({
        ...day,
        excludeBookingId: booked.id,
        resourceIds: [a],
      })
    );

    expect(first?.start.toInstant()).toStrictEqual(nine);
  });

  it("refuses an unknown excludeBookingId with BookingNotFound", async () => {
    const scheduler = createScheduler({
      adapter: await seeded(),
      policies: [],
      schema,
    });

    const id = mintBookingId();

    await expect(
      scheduler.findFirstSlot({ ...day, excludeBookingId: id })
    ).resolves.toStrictEqual({
      error: { _tag: "BookingNotFound", id },
      ok: false,
    });
  });

  it("sums the Grid-time budget across Resources, before any Adapter call", async () => {
    const scheduler = createScheduler({
      adapter: refusing,
      policies: [],
      schema,
    });

    // 30-minute Grid, 5,000 Grid times each: two Resources reach the limit, three pass it.
    const search = {
      ...day,
      interval: 30,
      to: day.from.add({ minutes: 30 * 5000 }),
    };

    const over = await scheduler.findFirstSlot({
      ...search,
      resourceIds: [a, b, a],
    });

    assert(!over.ok, "expected an error");
    assert(over.error._tag === "InvalidParams", "expected InvalidParams");

    expect(over.error.issues).toStrictEqual([
      {
        message:
          "Search covers 3 Resources × 5,000 Grid times = 15,000; the limit is 10,000. Split it into smaller ranges or fewer Resources.",
        path: ["resourceIds"],
      },
    ]);

    const atLimit = createScheduler({
      adapter: await seeded(),
      policies: [],
      schema,
    });

    const atLimitResult = await atLimit.findFirstSlot(search);

    expect(atLimitResult.ok).toBeTruthy();
  });

  describe("a Grid with more times than its span suggests", () => {
    it("refuses it over the summed budget, before any duration or Adapter call", async () => {
      const scheduler = createScheduler({
        adapter: refusing,
        policies: [],
        schema,
      });

      let calls = 0;

      function counting() {
        calls += 1;

        return 30;
      }

      for (const duration of [30, counting]) {
        const over = await scheduler.findFirstSlot({
          ...midnights(1666),
          duration,
          resourceIds: [a, b, a],
        });

        assert(!over.ok, "expected an error");
        assert(over.error._tag === "InvalidParams", "expected InvalidParams");

        expect(over.error.issues).toStrictEqual([
          {
            message:
              "Search covers 3 Resources × at least 3,334 Grid times = at least 10,002; the limit is 10,000. Split it into smaller ranges or fewer Resources.",
            path: ["resourceIds"],
          },
        ]);
      }

      expect(calls).toBe(0);
    });

    it("refuses it on one Resource as findSlots does, before any Adapter call", async () => {
      const scheduler = createScheduler({
        adapter: refusing,
        policies: [],
        schema,
      });

      const over = await scheduler.findFirstSlot({
        duration: 30,
        // Three Grid times a day: 23:58, then 3,333 whole days of them, then midnight.
        from: Temporal.Instant.from("2030-06-03T23:58:00Z"),
        interval: 719,
        resourceIds: [a],
        timezone: "UTC",
        to: Temporal.Instant.from("2030-06-03T23:58:00Z").add({
          hours: 24 * 3333,
          minutes: 3,
        }),
      });

      assert(!over.ok, "expected an error");
      assert(over.error._tag === "InvalidParams", "expected InvalidParams");

      expect(over.error.issues.map((i) => i.path)).toStrictEqual([["to"]]);
    });

    it("searches it at exactly the limit, choosing each duration once per Resource", async () => {
      const scheduler = createScheduler({
        adapter: await seeded(),
        policies: [],
        schema,
      });

      let calls = 0;

      const result = await scheduler.findFirstSlot({
        ...midnights(2499),
        duration: () => {
          calls += 1;

          return 30;
        },
        resourceIds: [a, b],
      });

      // Both Resources are closed at midnight.
      expect(result).toStrictEqual({ ok: true, value: null });
      expect(calls).toBe(10_000);
    });
  });

  it("counts a search with no Grid times as one per Resource", async () => {
    const scheduler = createScheduler({
      adapter: refusing,
      policies: [],
      schema,
    });

    const result = await scheduler.findFirstSlot({
      ...day,
      from: nine.add({ minutes: 1 }),
      resourceIds: Array.from({ length: 10_001 }, () => a),
      to: nine.add({ minutes: 2 }),
    });

    assert(!result.ok, "expected an error");
    assert(result.error._tag === "InvalidParams", "expected InvalidParams");

    expect(result.error.issues.map((i) => i.path)).toStrictEqual([
      ["resourceIds"],
    ]);
  });

  it("reports an invalid timezone alone, without walking the Grid", async () => {
    const scheduler = createScheduler({
      adapter: refusing,
      policies: [],
      schema,
    });

    const result = await scheduler.findFirstSlot({ ...day, timezone: "Nope" });

    assert(!result.ok, "expected an error");
    assert(result.error._tag === "InvalidParams", "expected InvalidParams");

    expect(result.error.issues.map((i) => i.path)).toStrictEqual([
      ["timezone"],
    ]);
  });

  it("reports a bad relax together with the search's issues, before any Adapter call", async () => {
    const scheduler = createScheduler({
      adapter: refusing,
      policies: [],
      schema,
    });

    const result = await scheduler.findFirstSlot({
      ...day,
      duration: 0,
      // @ts-expect-error -- no such Policy.
      relax: ["nope"],
    });

    assert(!result.ok, "expected an error");
    assert(result.error._tag === "InvalidParams", "expected InvalidParams");

    expect(result.error.issues.map((i) => i.path)).toStrictEqual([
      ["duration"],
      ["relax", 0],
    ]);
  });

  it("fails with AdapterError when one Resource's read does", async () => {
    const inner = await seeded();

    const adapter = defineAdapter<undefined, "records">((s) => {
      const raw = inner(s);

      return {
        ...raw,
        listRecords: async (table, q) => {
          const rows = await raw.listRecords(table, q);

          return rows.map((r) =>
            r["resourceId"] === b ? { ...r, timezone: "Nowhere" } : r
          );
        },
      };
    });

    const scheduler = createScheduler({ adapter, policies: [], schema });

    const result = await scheduler.findFirstSlot(day);

    assert(!result.ok, "expected an error");

    expect(result.error._tag).toBe("AdapterError");
  });

  it("with a duration per start, returns the earliest start whose chosen length fits", async () => {
    const scheduler = createScheduler({
      adapter: await seeded(),
      policies: [],
      schema,
    });

    // `a` is booked 09:00–10:00 and `b` 09:30–10:00, so `b` at 09:00 fits 30 minutes, not 60.
    for (const [resourceId, start] of [
      [a, nine],
      [b, nine.add({ minutes: 30 })],
    ] as const) {
      unwrap(
        await scheduler.book({
          end: nine.add({ hours: 1 }),
          resourceId,
          start,
        })
      );
    }

    const short = unwrap(
      await scheduler.findFirstSlot({
        ...day,
        duration: (start) => (start.hour === 9 ? 30 : 60),
      })
    );

    expect(short?.resourceId).toBe(b);
    expect(short?.end.toInstant()).toStrictEqual(nine.add({ minutes: 30 }));

    const long = unwrap(
      await scheduler.findFirstSlot({
        ...day,
        duration: (start) => (start.hour === 9 ? 60 : 30),
      })
    );

    expect(long?.resourceId).toBe(a);
    expect(long?.start.hour).toBe(10);
    expect(long?.end.toInstant()).toStrictEqual(nine.add({ minutes: 90 }));
  });

  it("reports a bad chosen duration before any Adapter call", async () => {
    const scheduler = createScheduler({
      adapter: refusing,
      policies: [],
      schema,
    });

    const result = await scheduler.findFirstSlot({
      ...day,
      duration: (start) => (start.hour === 12 ? 0 : 60),
    });

    assert(!result.ok, "expected an error");
    assert(result.error._tag === "InvalidParams", "expected InvalidParams");

    expect(result.error.issues.map((i) => i.path)).toStrictEqual([
      ["duration"],
    ]);
  });

  describe("over more Resources than it searches at once", () => {
    /** One start per Resource. */
    const oneStart = {
      duration: 60,
      from: nine,
      interval: 60,
      resourceIds: hundredIds,
      timezone: "UTC",
      to: nine.add({ hours: 1 }),
    };

    const twoStarts = { ...oneStart, to: nine.add({ hours: 2 }) };

    /** The first eight Resources booked at the first start; the rest are free. */
    async function firstEightBooked(failing?: string) {
      const { adapter, inner } = instrumented(failing);

      const seeding = createScheduler({
        adapter: inner,
        policies: [],
        schema: plainSchema,
      });

      for (const resourceId of hundredIds.slice(0, 8)) {
        unwrap(
          await seeding.book({
            end: nine.add({ hours: 1 }),
            resourceId,
            start: nine,
          })
        );
      }

      return createScheduler({ adapter, policies: [], schema: plainSchema });
    }

    it("reads every Resource once, at most eight at a time", async () => {
      const { adapter, reads } = instrumented();

      const scheduler = createScheduler({
        adapter,
        policies: [],
        schema: plainSchema,
      });

      const first = unwrap(await scheduler.findFirstSlot(oneStart));

      expect(first?.resourceId).toBe("r0");
      expect(reads.resourceIds).toHaveLength(100);
      expect(new Set(reads.resourceIds)).toStrictEqual(new Set(hundredIds));
      expect(reads.peak).toBeGreaterThan(1);
      expect(reads.peak).toBeLessThanOrEqual(8);
    });

    it("returns a later Resource's earlier start", async () => {
      const scheduler = await firstEightBooked();
      const first = unwrap(await scheduler.findFirstSlot(twoStarts));

      expect(first?.resourceId).toBe("r8");
      expect(first?.start.toInstant()).toStrictEqual(nine);
    });

    it("fails with AdapterError when a later Resource's read does", async () => {
      const scheduler = await firstEightBooked("r8");
      const result = await scheduler.findFirstSlot(twoStarts);

      assert(!result.ok, "expected an error");

      expect(result.error._tag).toBe("AdapterError");
    });
  });

  describe("after it has found a free slot", () => {
    /** Three starts per Resource, from 08:00 UTC. */
    const three = {
      duration: 60,
      from: nine,
      interval: 60,
      resourceIds: ["a", "b"],
      timezone: "UTC",
      to: nine.add({ hours: 3 }),
    } as const;

    it("still checks every candidate in order, whether the Policy allows, refuses or is relaxed", async () => {
      const checked: string[] = [];

      /** No `load`. Refuses only 08:00 on `a`. */
      const gate = definePolicy(
        plainSchema,
        { appliesTo: ["book"], name: "gate" },
        ({ resourceId, start }) => {
          checked.push(`${start.toZonedDateTimeISO("UTC").hour} ${resourceId}`);

          return resourceId === "a" && start.equals(nine) ? { at: 8 } : null;
        }
      );

      const scheduler = createScheduler({
        adapter: memoryAdapter(),
        policies: [gate],
        schema: plainSchema,
      });

      const every = ["8 a", "9 a", "10 a", "8 b", "9 b", "10 b"];
      const strict = unwrap(await scheduler.findFirstSlot(three));

      expect(strict).toMatchObject({ resourceId: "b", waived: [] });
      expect(checked.splice(0)).toStrictEqual(every);

      const relaxed = unwrap(
        await scheduler.findFirstSlot({ ...three, relax: ["gate"] })
      );

      expect(relaxed?.resourceId).toBe("a");
      expect(relaxed?.waived).toStrictEqual([
        { detail: { at: 8 }, policy: "gate" },
      ]);
      expect(checked).toStrictEqual(every);
    });

    it("still rejects when a later check throws, relaxed or not", async () => {
      const broken = definePolicy(
        plainSchema,
        { appliesTo: ["book"], name: "broken" },
        ({ start }) => {
          if (!start.equals(nine)) {
            throw new Error("later check");
          }

          return null;
        }
      );

      const scheduler = createScheduler({
        adapter: memoryAdapter(),
        policies: [broken],
        schema: plainSchema,
      });

      for (const relax of [[], ["broken"]] as const) {
        await expect(
          scheduler.findFirstSlot({ ...three, relax, resourceIds: ["a"] })
        ).rejects.toThrow("later check");
      }
    });

    it("still rejects when a later Resource's load throws", async () => {
      const broken = definePolicy(
        plainSchema,
        { appliesTo: ["book"], name: "broken" },
        ({ resourceId }) => {
          if (resourceId === "b") {
            throw new Error("later load");
          }

          return null;
        },
        () => null
      );

      const scheduler = createScheduler({
        adapter: memoryAdapter(),
        policies: [broken],
        schema: plainSchema,
      });

      await expect(scheduler.findFirstSlot(three)).rejects.toThrow(
        "later load"
      );
    });

    it("without Policies, still chooses every duration, and reads as far as the longest", async () => {
      const inner = memoryAdapter();
      const calls: string[] = [];

      const adapter = defineAdapter<undefined, "records">((s) => {
        const raw = inner(s);

        return {
          ...raw,
          listBookings: async (q) => {
            calls.push(
              `${String(q.resourceId)} to ${String(q.overlapping.to)}`
            );

            return await raw.listBookings(q);
          },
        };
      });

      const scheduler = createScheduler({
        adapter,
        policies: [],
        schema: plainSchema,
      });

      const first = unwrap(
        await scheduler.findFirstSlot({
          ...three,
          duration: (start) => {
            calls.push(`choose ${start.hour}`);

            return start.hour === 10 ? 120 : 15;
          },
          resourceIds: ["a"],
        })
      );

      expect(first?.end.toInstant()).toStrictEqual(nine.add({ minutes: 15 }));
      expect(calls).toStrictEqual([
        "choose 8",
        "choose 9",
        "choose 10",
        "a to 2030-06-03T13:00:00Z",
      ]);
    });

    it("gives a tie to the Resource listed first when its reads finish last", async () => {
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

      const first = unwrap(
        await scheduler.findFirstSlot({
          ...three,
          resourceIds: ["slow", "fast"],
        })
      );

      expect(finished).toStrictEqual(["fast", "slow"]);
      expect(first?.resourceId).toBe("slow");
    });
  });

  it("zones the slot in the search's timezone, on either side of a DST change", async () => {
    const scheduler = createScheduler({
      adapter: memoryAdapter(),
      policies: [],
      schema: plainSchema,
    });

    for (const [from, start, end] of [
      // The fold: 01:00 comes twice.
      [
        "2030-11-03T05:00:00Z",
        "2030-11-03T01:00:00-04:00[America/New_York]",
        "2030-11-03T01:00:00-05:00[America/New_York]",
      ],
      // The gap: 02:00 doesn't exist.
      [
        "2030-03-10T06:00:00Z",
        "2030-03-10T01:00:00-05:00[America/New_York]",
        "2030-03-10T03:00:00-04:00[America/New_York]",
      ],
    ] as const) {
      const first = unwrap(
        await scheduler.findFirstSlot({
          duration: 60,
          from: Temporal.Instant.from(from),
          interval: 60,
          resourceIds: ["a", "a"],
          timezone: "America/New_York",
          to: Temporal.Instant.from(from).add({ hours: 3 }),
        })
      );

      expect({
        ...first,
        end: String(first?.end),
        start: String(first?.start),
      }).toStrictEqual({ end, resourceId: "a", start, waived: [] });
    }
  });

  it("works in the Effect form", async () => {
    class First extends EffectScheduler<First, typeof plainSchema, undefined>()(
      "test/First"
    ) {}

    const first = await Effect.gen(function* run() {
      const scheduler = yield* First;

      return yield* scheduler.findFirstSlot({
        ...day,
        resourceIds: ["b", "a"],
      });
    }).pipe(
      Effect.provide(
        First.layer({ adapter: memoryAdapter(), schema: plainSchema })
      ),
      Effect.runPromise
    );

    expect(first?.resourceId).toBe("b");
    expect(first?.start.toInstant()).toStrictEqual(day.from);
  });
});
