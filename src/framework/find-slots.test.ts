import { setImmediate } from "node:timers/promises";

import { Cause, Effect, Exit } from "effect";
import { assert, describe, expect, expectTypeOf, it } from "vitest";

import { defineAdapter } from "../adapter/index.js";
import type { ResourceIdOf } from "../adapter/records.js";
import { Scheduler as EffectScheduler } from "../effect/index.js";
import { buffer, createScheduler, definePolicy } from "../index.js";
import type {
  AdapterError,
  BookingNotFound,
  InvalidParams,
  Violation,
} from "../index.js";
import { memoryAdapter } from "../memory/index.js";
import {
  uuidIdResources,
  uuidIdSchema,
} from "../test-utils/conformance-schemas.js";
import { refuse } from "../test-utils/refuse.js";
import { unwrap } from "../test-utils/results.js";
import { mintBookingId } from "./booking-id.js";
import type { FindSlotsError, Slot } from "./find-slots.js";

const schema = uuidIdSchema;
const [room] = uuidIdResources;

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

/** A memory Adapter with `weekdays` stored for `room`. */
async function seeded() {
  const adapter = memoryAdapter();

  unwrap(
    await createScheduler({ adapter, policies: [], schema }).availability.set({
      resourceId: room,
      rules: [weekdays],
    })
  );

  return adapter;
}

/** Monday 3 June 2030, 16:00 Lisbon. */
const from = Temporal.Instant.from("2030-06-03T15:00:00Z");

/** A search on `room` from `from`; `to` is the only thing tests vary. */
function query(to: Temporal.Instant) {
  return {
    duration: 60,
    from,
    interval: 30,
    resourceId: room,
    timezone: "America/New_York",
    to,
  };
}

/** The last hour of the supported years (ADR 019). */
const lastHour = {
  from: Temporal.Instant.from("9999-12-31T23:00:00Z"),
  timezone: "UTC",
  to: Temporal.Instant.from("9999-12-31T23:59:00Z"),
};

describe("findSlots", () => {
  it("returns free slots zoned in the caller's timezone, with the typed resourceId", async () => {
    const scheduler = createScheduler({
      policies: [],
      adapter: await seeded(),
      schema,
    });

    // 16:00 and 16:30 Lisbon start in range; only 16:00 fits before 17:00.
    const result = await scheduler.findSlots(
      query(Temporal.Instant.from("2030-06-03T16:00:00Z"))
    );

    assert(result.ok, "expected ok");

    expect(result.value).toStrictEqual([
      {
        end: Temporal.ZonedDateTime.from(
          "2030-06-03T12:00:00-04:00[America/New_York]"
        ),
        resourceId: room,
        start: Temporal.ZonedDateTime.from(
          "2030-06-03T11:00:00-04:00[America/New_York]"
        ),
        waived: [],
      },
    ]);

    expectTypeOf(result.value).toEqualTypeOf<readonly Slot<typeof schema>[]>();
    expectTypeOf<Slot<typeof schema>["resourceId"]>().toEqualTypeOf<
      ResourceIdOf<typeof schema>
    >();
  });

  it("finds a slot whose end passes `to`", async () => {
    const scheduler = createScheduler({
      policies: [],
      adapter: await seeded(),
      schema,
    });

    const result = await scheduler.findSlots(
      query(Temporal.Instant.from("2030-06-03T15:01:00Z"))
    );

    assert(result.ok, "expected ok");

    expect(result.value.map((s) => s.start.toInstant())).toStrictEqual([from]);
  });

  it("hides a slot when a Booking overlaps only its tail past `to`", async () => {
    const adapter = await seeded();
    const scheduler = createScheduler({ policies: [], adapter, schema });

    const booked = await scheduler.book({
      end: Temporal.Instant.from("2030-06-03T16:00:00Z"),
      resourceId: room,
      start: Temporal.Instant.from("2030-06-03T15:30:00Z"),
    });

    assert(booked.ok, "expected the seed booking to succeed");

    const result = await scheduler.findSlots(
      query(Temporal.Instant.from("2030-06-03T15:01:00Z"))
    );

    assert(result.ok, "expected ok");

    expect(result.value).toStrictEqual([]);
  });

  it("drops a booked slot, and brings it back after cancel", async () => {
    const scheduler = createScheduler({
      policies: [],
      adapter: await seeded(),
      schema,
    });

    const to = Temporal.Instant.from("2030-06-03T16:00:00Z");

    const booked = await scheduler.book({
      end: to,
      resourceId: room,
      start: from,
    });

    assert(booked.ok, "expected the seed booking to succeed");

    const result = await scheduler.findSlots(query(to));

    assert(result.ok, "expected ok");

    expect(result.value).toStrictEqual([]);

    unwrap(await scheduler.cancel({ id: booked.value.id }));

    const after = await scheduler.findSlots(query(to));

    assert(after.ok, "expected ok");

    expect(after.value.map((s) => s.start.toInstant())).toStrictEqual([from]);
  });

  it.each([
    ["duration", { duration: 0 }],
    ["interval", { interval: Number.NaN }],
    ["timezone", { timezone: "Mars/Olympus" }],
    ["to", { to: from }],
    ["duration", { duration: Number.MAX_SAFE_INTEGER }],
    // 30-minute Grid: 10,001 Grid times, one over the limit (ADR 019).
    ["to", { to: from.add({ minutes: 30 * 10_001 }) }],
    ["from", { from: Temporal.Instant.from("-000001-01-01T00:00:00Z") }],
    // The slot at 23:30 would end in year 10000.
    ["duration", { ...lastHour, duration: 30 }],
    ["duration", { ...lastHour, duration: () => 30 }],
  ] as const)(
    "refuses an invalid %s with InvalidParams, before any Adapter call",
    async (path, change) => {
      const adapter = defineAdapter<undefined, "records">(() => ({
        getRecord: refuse,
        getBooking: refuse,
        listRecords: refuse,
        listBookings: refuse,
        withResourceLock: refuse,
      }));

      const scheduler = createScheduler({ policies: [], adapter, schema });

      const result = await scheduler.findSlots({
        ...query(Temporal.Instant.from("2030-06-03T16:00:00Z")),
        ...change,
      });

      assert(!result.ok, "expected an error");
      assert(result.error._tag === "InvalidParams", "expected InvalidParams");

      expect(result.error.issues.map((i) => i.path)).toStrictEqual([[path]]);
    }
  );

  it("offers a slot late in 9999 that can be booked, though `to` plus the duration is in year 10000", async () => {
    const scheduler = createScheduler({
      adapter: memoryAdapter(),
      policies: [],
      schema,
    });

    const relax = ["availability"] as const;

    const [slot, ...others] = unwrap(
      await scheduler.findSlots({
        ...lastHour,
        duration: 30,
        interval: 60,
        relax,
        resourceId: room,
      })
    );

    assert(slot, "expected a slot");

    expect(others).toStrictEqual([]);

    const booked = unwrap(
      await scheduler.book({
        end: slot.end.toInstant(),
        relax,
        resourceId: room,
        start: slot.start.toInstant(),
      })
    );

    expect(booked.end).toStrictEqual(
      Temporal.Instant.from("9999-12-31T23:30:00Z")
    );
  });

  it("reports a bad relax together with the search's own issues", async () => {
    const adapter = defineAdapter<undefined, "records">(() => ({
      getRecord: refuse,
      getBooking: refuse,
      listRecords: refuse,
      listBookings: refuse,
      withResourceLock: refuse,
    }));

    const scheduler = createScheduler({ policies: [], adapter, schema });

    const result = await scheduler.findSlots({
      ...query(Temporal.Instant.from("2030-06-03T16:00:00Z")),
      duration: 0,
      // @ts-expect-error -- a plain-JS caller gets past relax's type.
      relax: "nope",
    });

    assert(!result.ok, "expected an error");
    assert(result.error._tag === "InvalidParams", "expected InvalidParams");

    expect(result.error.issues.map((i) => i.path)).toStrictEqual([
      ["duration"],
      ["relax"],
    ]);
  });

  it("reports a stored rule the Core finds invalid as AdapterError, not InvalidParams", async () => {
    const inner = await seeded();

    const adapter = defineAdapter<undefined, "records">((s) => {
      const raw = inner(s);

      return {
        ...raw,
        listRecords: async (table, q) => {
          const rows = await raw.listRecords(table, q);

          return rows.map((r) => ({ ...r, timezone: "Nowhere" }));
        },
      };
    });

    const scheduler = createScheduler({ policies: [], adapter, schema });

    const result = await scheduler.findSlots(
      query(Temporal.Instant.from("2030-06-03T16:00:00Z"))
    );

    assert(!result.ok, "expected an error");
    assert(result.error._tag === "AdapterError", "expected AdapterError");

    expect(result.error.cause).toMatchObject({ _tag: "InvalidParams" });
  });

  it("has exactly InvalidParams, BookingNotFound and AdapterError as errors", () => {
    expectTypeOf<FindSlotsError>().toEqualTypeOf<
      InvalidParams | BookingNotFound | AdapterError
    >();
  });
});

describe("findSlots with Policies", () => {
  /** Breaks at a slot starting 12:00 Lisbon. */
  const noLunch = definePolicy(
    schema,
    {
      appliesTo: ["book"],
      name: "noLunch",
    },
    ({ start }) =>
      start.toZonedDateTimeISO("Europe/Lisbon").hour === 12
        ? { lunch: true }
        : null
  );

  /** Monday 3 June 2030, hourly starts 08:00–16:00 Lisbon. */
  const day = {
    duration: 60,
    from: Temporal.Instant.from("2030-06-03T07:00:00Z"),
    interval: 60,
    resourceId: room,
    timezone: "Europe/Lisbon",
    to: Temporal.Instant.from("2030-06-03T16:00:00Z"),
  };

  /** Each slot's local start hour and its waived Policy names. */
  function hours(
    slots: readonly Slot<typeof schema, Violation<string, unknown>>[]
  ) {
    return slots.map((s) => [s.start.hour, s.waived.map((w) => w.policy)]);
  }

  it("hides slots that break an unrelaxed Policy, and tags relaxed ones in waived", async () => {
    const scheduler = createScheduler({
      adapter: await seeded(),
      policies: [noLunch],
      schema,
    });

    const strict = unwrap(await scheduler.findSlots(day));

    expect(hours(strict)).toStrictEqual([
      [9, []],
      [10, []],
      [11, []],
      [13, []],
      [14, []],
      [15, []],
      [16, []],
    ]);

    const relaxed = unwrap(
      await scheduler.findSlots({ ...day, relax: ["noLunch"] })
    );

    expect(relaxed.find((s) => s.start.hour === 12)?.waived).toStrictEqual([
      { detail: { lunch: true }, policy: "noLunch" },
    ]);
    expect(relaxed).toHaveLength(8);
  });

  it('exposes Grid slots outside the rules with relax: ["availability"]', async () => {
    const scheduler = createScheduler({
      adapter: await seeded(),
      policies: [noLunch],
      schema,
    });

    const slots = unwrap(
      await scheduler.findSlots({ ...day, relax: ["availability"] })
    );

    expect(hours(slots)).toStrictEqual([
      [8, ["availability"]],
      [9, []],
      [10, []],
      [11, []],
      [13, []],
      [14, []],
      [15, []],
      [16, []],
    ]);
  });

  it("runs load once per call, over [from, to + duration)", async () => {
    const loads: unknown[] = [];

    const counted = definePolicy(
      schema,
      {
        appliesTo: ["book"],
        name: "counted",
      },
      ({ from: f, resourceId, to }) => {
        loads.push({ from: f, resourceId, to });
      },
      () => null
    );

    const scheduler = createScheduler({
      adapter: await seeded(),
      policies: [counted],
      schema,
    });

    const slots = unwrap(await scheduler.findSlots(day));

    expect(slots.length).toBeGreaterThan(1);
    expect(loads).toStrictEqual([
      {
        from: day.from,
        resourceId: room,
        to: Temporal.Instant.from("2030-06-03T17:00:00Z"),
      },
    ]);
  });

  it("with excludeBookingId, runs the reschedule Policies with that Booking as previous", async () => {
    const seen: unknown[] = [];

    /** Refuses moving a Booking to a later slot. */
    const noLater = definePolicy(
      schema,
      {
        appliesTo: ["reschedule"],
        name: "noLater",
      },
      (candidate) => {
        seen.push(candidate.previous.id);

        return Temporal.Instant.compare(
          candidate.start,
          candidate.previous.start
        ) > 0
          ? { later: true }
          : null;
      }
    );

    const scheduler = createScheduler({
      adapter: await seeded(),
      policies: [noLunch, noLater],
      schema,
    });

    // 11:00 Lisbon.
    const booking = unwrap(
      await scheduler.book({
        end: Temporal.Instant.from("2030-06-03T11:00:00Z"),
        resourceId: room,
        start: Temporal.Instant.from("2030-06-03T10:00:00Z"),
      })
    );

    const slots = unwrap(
      await scheduler.findSlots({ ...day, excludeBookingId: booking.id })
    );

    // noLunch applies to book only, so 12:00 is not hidden; its own slot is free to it.
    expect(hours(slots)).toStrictEqual([
      [9, []],
      [10, []],
      [11, []],
    ]);
    expect(new Set(seen)).toStrictEqual(new Set([booking.id]));

    const relaxed = unwrap(
      await scheduler.findSlots({
        ...day,
        excludeBookingId: booking.id,
        relax: ["noLater"],
      })
    );

    expect(relaxed.at(-1)?.waived).toStrictEqual([
      { detail: { later: true }, policy: "noLater" },
    ]);
  });

  it("lists slots for a non-blocking excludeBookingId instead of failing StatusMismatch", async () => {
    const scheduler = createScheduler({
      adapter: await seeded(),
      policies: [],
      schema,
    });

    const booking = unwrap(
      await scheduler.book({
        end: Temporal.Instant.from("2030-06-03T09:00:00Z"),
        resourceId: room,
        start: Temporal.Instant.from("2030-06-03T08:00:00Z"),
      })
    );

    unwrap(await scheduler.cancel({ id: booking.id }));

    const slots = unwrap(
      await scheduler.findSlots({ ...day, excludeBookingId: booking.id })
    );

    expect(slots).toHaveLength(8);
  });

  it("refuses an excludeBookingId that names no Booking with BookingNotFound", async () => {
    const scheduler = createScheduler({
      adapter: await seeded(),
      policies: [],
      schema,
    });

    const id = mintBookingId();

    await expect(
      scheduler.findSlots({ ...day, excludeBookingId: id })
    ).resolves.toStrictEqual({
      error: { _tag: "BookingNotFound", id },
      ok: false,
    });
  });

  it("refuses a relax name that doesn't apply with InvalidParams, before any Adapter call", async () => {
    const adapter = defineAdapter<undefined, "records">(() => ({
      getRecord: refuse,
      getBooking: refuse,
      listRecords: refuse,
      listBookings: refuse,
      withResourceLock: refuse,
    }));

    const scheduler = createScheduler({
      adapter,
      policies: [noLunch],
      schema,
    });

    const result = await scheduler.findSlots({
      ...day,
      excludeBookingId: mintBookingId(),
      // @ts-expect-error -- noLunch applies to book, not reschedule.
      relax: ["noLunch"],
    });

    assert(!result.ok, "expected an error");
    assert(result.error._tag === "InvalidParams", "expected InvalidParams");

    expect(result.error.issues.map((i) => i.path)).toStrictEqual([
      ["relax", 0],
    ]);
  });
});

/** A memory Adapter whose reads each take a turn of the event loop, counting them and how many overlap. */
function counting() {
  const reads = { atOnce: 0, inFlight: 0, total: 0 };

  async function counted<T>(read: () => Promise<T>): Promise<T> {
    reads.inFlight += 1;
    reads.total += 1;
    reads.atOnce = Math.max(reads.atOnce, reads.inFlight);

    await setImmediate();

    reads.inFlight -= 1;

    return await read();
  }

  const inner = memoryAdapter();

  const adapter = defineAdapter<undefined, "records">((s) => {
    const raw = inner(s);

    return {
      ...raw,
      listBookings: async (q) =>
        await counted(async () => await raw.listBookings(q)),
      listRecords: async (table, q) =>
        await counted(async () => await raw.listRecords(table, q)),
      withResourceLock: async (id, work) =>
        await raw.withResourceLock(
          id,
          async (locked) =>
            await work({
              ...locked,
              listBookings: async (q) =>
                await counted(async () => await locked.listBookings(q)),
              listRecords: async (table, q) =>
                await counted(async () => await locked.listRecords(table, q)),
            })
        ),
    };
  });

  return { adapter, reads };
}

describe("findSlots reads", () => {
  /** A search on `room` on Monday 3 June 2030. */
  const search = query(Temporal.Instant.from("2030-06-03T16:00:00Z"));

  it("reads Bookings, Blocks and rules at once", async () => {
    const { adapter, reads } = counting();

    unwrap(await createScheduler({ adapter, schema }).findSlots(search));

    expect(reads).toStrictEqual({ atOnce: 3, inFlight: 0, total: 3 });
  });

  it("reads one at a time under the Resource Lock, on its one connection", async () => {
    const { adapter, reads } = counting();

    const result = await createScheduler({ adapter, schema }).book({
      end: from.add({ hours: 1 }),
      relax: ["availability"],
      resourceId: room,
      start: from,
    });

    unwrap(result);

    expect(reads).toStrictEqual({ atOnce: 1, inFlight: 0, total: 3 });
  });

  it.each(["booking", "block", "availabilityRule"])(
    "gives AdapterError with the original cause when only the %s read fails",
    async (failing) => {
      const boom = new Error("boom");
      const inner = await seeded();

      const adapter = defineAdapter<undefined, "records">((s) => {
        const raw = inner(s);

        return {
          ...raw,
          listBookings: async (q) =>
            await (failing === "booking"
              ? Promise.reject(boom)
              : raw.listBookings(q)),
          listRecords: async (table, q) =>
            await (failing === table
              ? Promise.reject(boom)
              : raw.listRecords(table, q)),
        };
      });

      const result = await createScheduler({ adapter, schema }).findSlots(
        search
      );

      assert(!result.ok, "expected an error");

      expect(result.error).toMatchObject({ _tag: "AdapterError", cause: boom });
    }
  );
});

class DurationScheduler extends EffectScheduler<
  DurationScheduler,
  typeof schema,
  undefined
>()("test/DurationScheduler") {}

/** `time` in Lisbon on Monday 3 June 2030. */
function at(time: string) {
  return Temporal.PlainDateTime.from(`2030-06-03T${time}`)
    .toZonedDateTime("Europe/Lisbon")
    .toInstant();
}

/** 60 minutes on the hour, 30 on the half hour. */
function longThenShort(start: Temporal.ZonedDateTime) {
  return start.minute === 0 ? 60 : 30;
}

/** Each slot as "start–end" in Lisbon. */
function times(slots: readonly Slot<typeof schema, unknown>[]) {
  return slots.map(({ end, start }) =>
    [start, end]
      .map((t) => t.toPlainTime().toString({ smallestUnit: "minute" }))
      .join("–")
  );
}

describe("findSlots with a duration per start", () => {
  /** Monday 3 June 2030, starts 09:00 and 09:30 Lisbon. */
  const morning = {
    from: at("09:00"),
    interval: 30,
    resourceId: room,
    timezone: "Europe/Lisbon",
    to: at("10:00"),
  };

  /** A memory Adapter with `weekdays` and one Booking, `start` to `end` in Lisbon. */
  async function bookedAt(start: string, end: string) {
    const adapter = await seeded();

    const booking = unwrap(
      await createScheduler({ adapter, schema }).book({
        end: at(end),
        resourceId: room,
        start: at(start),
      })
    );

    return { adapter, booking };
  }

  /** An Adapter whose every verb fails the test. */
  const refusing = defineAdapter<undefined, "records">(() => ({
    getRecord: refuse,
    getBooking: refuse,
    listRecords: refuse,
    listBookings: refuse,
    withResourceLock: refuse,
  }));

  it("hides the last start behind a Booking after `to` only when its chosen length reaches it", async () => {
    const { adapter } = await bookedAt("10:00", "11:00");
    const scheduler = createScheduler({ adapter, schema });

    expect(
      times(
        unwrap(
          await scheduler.findSlots({ ...morning, duration: longThenShort })
        )
      )
    ).toStrictEqual(["09:00–10:00", "09:30–10:00"]);
    expect(
      times(
        unwrap(await scheduler.findSlots({ ...morning, duration: () => 60 }))
      )
    ).toStrictEqual(["09:00–10:00"]);
  });

  it("runs load once, over [from, to + the longest chosen duration)", async () => {
    const loads: unknown[] = [];

    const counted = definePolicy(
      schema,
      {
        appliesTo: ["book"],
        name: "counted",
      },
      ({ from: f, to }) => {
        loads.push({ from: f, to });
      },
      () => null
    );

    const scheduler = createScheduler({
      adapter: await seeded(),
      policies: [counted],
      schema,
    });

    unwrap(
      await scheduler.findSlots({
        ...morning,
        duration: (start) => (start.minute === 0 ? 90 : 30),
      })
    );

    expect(loads).toStrictEqual([{ from: at("09:00"), to: at("11:30") }]);
  });

  it("reads as often as a fixed search", async () => {
    const { adapter, reads } = counting();

    unwrap(
      await createScheduler({ adapter, schema }).findSlots({
        ...morning,
        duration: longThenShort,
      })
    );

    expect(reads).toStrictEqual({ atOnce: 3, inFlight: 0, total: 3 });
  });

  it("finds nothing, without calling the function, when no Grid time is in range", async () => {
    const scheduler = createScheduler({ adapter: await seeded(), schema });

    await expect(
      scheduler.findSlots({
        ...morning,
        duration: () => {
          throw new Error("must not be called");
        },
        from: at("09:05"),
        to: at("09:10"),
      })
    ).resolves.toStrictEqual({ ok: true, value: [] });
  });

  it("reports a bad choice together with a bad relax, before any Adapter call", async () => {
    const result = await createScheduler({
      adapter: refusing,
      schema,
    }).findSlots({
      ...morning,
      duration: () => 0,
      // @ts-expect-error -- a plain-JS caller gets past relax's type.
      relax: "nope",
    });

    assert(!result.ok, "expected an error");
    assert(result.error._tag === "InvalidParams", "expected InvalidParams");

    expect(result.error.issues.map((i) => i.path)).toStrictEqual([
      ["duration"],
      ["relax"],
    ]);
  });

  it("judges Policies on the chosen end", async () => {
    // 15 minutes before the Booking: 10:00 may run to 10:45, not to 11:00.
    const { adapter } = await bookedAt("11:00", "12:00");

    const scheduler = createScheduler({
      adapter,
      policies: [buffer(schema, { appliesTo: ["book"], minimum: 15 })],
      schema,
    });

    async function startingAt(time: string, duration: number) {
      return unwrap(
        await scheduler.findSlots({
          ...morning,
          duration: () => duration,
          from: at(time),
          relax: ["availability", "buffer"],
          to: at(time).add({ minutes: 1 }),
        })
      ).flatMap((s) => s.waived.map((w) => w.policy));
    }

    await expect(startingAt("10:00", 45)).resolves.toStrictEqual([]);
    await expect(startingAt("10:00", 60)).resolves.toStrictEqual(["buffer"]);
    await expect(startingAt("16:30", 30)).resolves.toStrictEqual([]);
    await expect(startingAt("16:30", 45)).resolves.toStrictEqual([
      "availability",
    ]);
  });

  it("with excludeBookingId, judges reschedule's Policies on the chosen end", async () => {
    const { adapter, booking } = await bookedAt("09:00", "09:30");

    const sameLength = definePolicy(
      schema,
      {
        appliesTo: ["reschedule"],
        name: "sameLength",
      },
      ({ end, previous, start }) =>
        start.until(end).total("minutes") ===
        previous.start.until(previous.end).total("minutes")
          ? null
          : { resized: true }
    );

    const slots = unwrap(
      await createScheduler({
        adapter,
        policies: [sameLength],
        schema,
      }).findSlots({
        ...morning,
        duration: longThenShort,
        excludeBookingId: booking.id,
        relax: ["sameLength"],
      })
    );

    expect(times(slots)).toStrictEqual(["09:00–10:00", "09:30–10:00"]);
    expect(slots.map((s) => s.waived.map((w) => w.policy))).toStrictEqual([
      ["sameLength"],
      [],
    ]);
  });

  it("lists only slots book accepts with the same relax, and hides a start book refuses", async () => {
    const search = {
      ...morning,
      from: at("08:00"),
      relax: ["availability"],
      to: at("12:00"),
    } as const;

    const { adapter } = await bookedAt("10:00", "11:00");

    const slots = unwrap(
      await createScheduler({ adapter, schema }).findSlots({
        ...search,
        duration: (start) => (start.hour === 9 ? 60 : 30),
      })
    );

    expect(times(slots)).toStrictEqual([
      "08:00–08:30",
      "08:30–09:00",
      "09:00–10:00",
      "11:00–11:30",
      "11:30–12:00",
    ]);

    /** Books on a fresh copy of the data, so slots that overlap each other don't matter. */
    async function bookFresh(start: Temporal.Instant, end: Temporal.Instant) {
      const fresh = await bookedAt("10:00", "11:00");

      return await createScheduler({ adapter: fresh.adapter, schema }).book({
        end,
        relax: search.relax,
        resourceId: room,
        start,
      });
    }

    for (const { end, start } of slots) {
      const booked = await bookFresh(start.toInstant(), end.toInstant());

      expect(booked.ok).toBeTruthy();
    }

    // 09:30 was hidden for 60 minutes.
    await expect(bookFresh(at("09:30"), at("10:30"))).resolves.toMatchObject({
      error: { _tag: "SlotConflict" },
      ok: false,
    });
  });

  it("treats a throw in the function as a defect: the plain form rejects, the Effect form dies", async () => {
    const boom = new Error("boom");

    const search = {
      ...morning,
      duration: () => {
        throw boom;
      },
    };

    await expect(
      createScheduler({ adapter: refusing, schema }).findSlots(search)
    ).rejects.toBe(boom);

    const effectForm = await Effect.runPromise(
      Effect.provide(
        DurationScheduler,
        DurationScheduler.layer({ adapter: refusing, schema })
      )
    );

    // Called outside any Effect, which would catch the throw itself.
    const found = effectForm.findSlots(search);
    const exit = await Effect.runPromiseExit(found);

    assert(Exit.isFailure(exit), "expected a failure");

    expect(Cause.hasDies(exit.cause)).toBeTruthy();
    expect(Cause.squash(exit.cause)).toBe(boom);
  });

  it("types start as a ZonedDateTime, with and without excludeBookingId, and refuses an async function", () => {
    const scheduler = createScheduler({ adapter: refusing, schema });

    /** Never called: only its types are checked. */
    async function calls() {
      await scheduler.findSlots({
        ...morning,
        duration: (start) => {
          expectTypeOf(start).toEqualTypeOf<Temporal.ZonedDateTime>();

          return 30;
        },
      });

      await scheduler.findSlots({
        ...morning,
        duration: (start) => {
          expectTypeOf(start).toEqualTypeOf<Temporal.ZonedDateTime>();

          return 30;
        },
        excludeBookingId: mintBookingId(),
      });

      await scheduler.findSlots({
        ...morning,
        // @ts-expect-error -- every duration is chosen before any read.
        duration: async () => await Promise.resolve(30),
      });
    }

    expectTypeOf(calls).returns.resolves.toBeVoid();
  });
});
