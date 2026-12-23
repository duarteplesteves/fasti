import { describe, expect, expectTypeOf, it } from "vitest";

import { MAX_DURATION_MINUTES } from "../core/checks.js";
import {
  availability,
  buffer,
  createScheduler,
  defineSchema,
} from "../index.js";
import type { BufferDetail } from "../index.js";
import { memoryAdapter } from "../memory/index.js";
import { unwrap } from "../test-utils/results.js";
import { mintBookingId } from "./booking-id.js";

/** `held` doesn't block and can become `booked`; `book` may create either. */
const schema = defineSchema({
  plugins: [availability()],
  booking: {
    initial: ["booked", "held"],
    statuses: { held: { blocking: false } },
    transitions: { held: ["booked"] },
  },
});

/** Monday 3 June 2030 at `hh:mm` UTC. */
function at(hh: number, mm = 0) {
  return Temporal.Instant.from(
    `2030-06-03T${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:00Z`
  );
}

/** One hour on `room`, starting at `hh:mm` UTC. */
function hour(hh: number, mm = 0, resourceId = "room") {
  return { end: at(hh, mm).add({ hours: 1 }), resourceId, start: at(hh, mm) };
}

const policies = [
  buffer(schema, {
    appliesTo: ["book", "reschedule"],
    minimum: 15,
  }),
  buffer(schema, { appliesTo: [{ to: "booked" }], minimum: 15, name: "edge" }),
] as const;

/** Mondays 00:00–23:59 UTC. */
const allDay = {
  exceptions: [],
  recurrence: { daysOfWeek: [1], frequency: "weekly", interval: 1 },
  timeWindow: {
    end: Temporal.PlainTime.from("23:59"),
    start: Temporal.PlainTime.from("00:00"),
  },
  timezone: "UTC",
} as const;

/** Each slot's start as `h:m`. */
function starts(slots: readonly { start: Temporal.ZonedDateTime }[]) {
  return slots.map((s) => `${s.start.hour}:${s.start.minute}`);
}

/** A scheduler with the 15-minute buffer and, under no Policy, a booked 10:00–11:00 on `room`. */
async function seeded() {
  const adapter = memoryAdapter();
  const plain = createScheduler({ adapter, policies: [], schema });
  unwrap(
    await plain.availability.set({
      resourceId: "room",
      rules: [allDay],
    })
  );
  unwrap(
    await plain.availability.set({
      resourceId: "other",
      rules: [allDay],
    })
  );
  const neighbor = unwrap(await plain.book({ ...hour(10), status: "booked" }));

  return {
    adapter,
    neighbor,
    plain,
    scheduler: createScheduler({ adapter, policies, schema }),
  };
}

describe(buffer, () => {
  it("passes a gap of exactly minimum on either side, and breaks one millisecond closer", () => {
    const { check } = buffer(schema, { appliesTo: ["book"], minimum: 15 });

    const id = mintBookingId();

    const near = {
      end: at(11),
      endMs: at(11).epochMilliseconds,
      id,
      kind: "booking" as const,
      start: at(10),
      startMs: at(10).epochMilliseconds,
    };

    function book(start: Temporal.Instant, end: Temporal.Instant) {
      return check(
        { action: "book", end, now: at(0), resourceId: "room", start },
        [near]
      );
    }

    const conflict = { end: at(11), id, kind: "booking", start: at(10) };

    expect(book(at(11, 15), at(12))).toBeNull();
    expect(book(at(8), at(9, 45))).toBeNull();
    expect(
      book(at(11, 15).subtract({ milliseconds: 1 }), at(12))
    ).toStrictEqual({ conflicts: [conflict] });
    expect(book(at(8), at(9, 45).add({ milliseconds: 1 }))).toStrictEqual({
      conflicts: [conflict],
    });
  });

  it("refuses a book near a blocking Booking and stores nothing; relax books it with waived", async () => {
    const { neighbor, scheduler } = await seeded();

    await expect(
      scheduler.book({ ...hour(11, 10), status: "booked" })
    ).resolves.toMatchObject({
      error: {
        _tag: "PolicyViolation",
        violations: [
          {
            detail: { conflicts: [{ id: neighbor.id, kind: "booking" }] },
            policy: "buffer",
          },
        ],
      },
    });

    // The refused book stored nothing, or this one would be a SlotConflict.
    const relaxed = unwrap(
      await scheduler.book({
        ...hour(11, 10),
        relax: ["buffer"],
        status: "booked",
      })
    );

    expect(relaxed.waived).toMatchObject([{ policy: "buffer" }]);
  });

  it("ignores cancelled and non-blocking neighbors", async () => {
    const { neighbor, plain, scheduler } = await seeded();

    unwrap(await plain.cancel({ id: neighbor.id }));
    unwrap(await plain.book({ ...hour(12), status: "held" }));

    await expect(
      scheduler.book({ ...hour(11, 5), status: "booked" })
    ).resolves.toMatchObject({ ok: true });
  });

  it("reports a real overlap as SlotConflict alone", async () => {
    const { scheduler } = await seeded();

    await expect(
      scheduler.book({ ...hour(10, 30), status: "booked" })
    ).resolves.toMatchObject({ error: { _tag: "SlotConflict" } });
  });

  it("on reschedule ignores the Booking itself and counts the destination's neighbors", async () => {
    const { plain, scheduler } = await seeded();
    const own = unwrap(await plain.book({ ...hour(13), status: "booked" }));

    unwrap(await scheduler.reschedule({ ...hour(13, 5), id: own.id }));

    await expect(
      scheduler.reschedule({ ...hour(11, 5), id: own.id })
    ).resolves.toMatchObject({ error: { _tag: "PolicyViolation" } });

    unwrap(await plain.book({ ...hour(10, 0, "other"), status: "booked" }));

    await expect(
      scheduler.reschedule({ ...hour(11, 5, "other"), id: own.id })
    ).resolves.toMatchObject({ error: { _tag: "PolicyViolation" } });
  });

  it("hides slots too close on both sides in findSlots, and relax lists them with waived", async () => {
    const { scheduler } = await seeded();

    const day = {
      duration: 60,
      from: at(8),
      interval: 15,
      resourceId: "room",
      timezone: "UTC",
      to: at(13),
    };

    expect(starts(unwrap(await scheduler.findSlots(day)))).toStrictEqual([
      "8:0",
      "8:15",
      "8:30",
      "8:45",
      "11:15",
      "11:30",
      "11:45",
      "12:0",
      "12:15",
      "12:30",
      "12:45",
    ]);

    const relaxed = unwrap(
      await scheduler.findSlots({ ...day, relax: ["buffer"] })
    );

    const near = relaxed.find((s) => s.start.hour === 9);

    expect(near?.waived).toMatchObject([{ policy: "buffer" }]);

    unwrap(
      await scheduler.book({
        ...hour(9),
        relax: ["buffer"],
        status: "booked",
      })
    );
  });

  it("finds slots near an excluded Booking with excludeBookingId", async () => {
    const { neighbor, scheduler } = await seeded();

    const slots = unwrap(
      await scheduler.findSlots({
        duration: 60,
        excludeBookingId: neighbor.id,
        from: at(10, 15),
        interval: 15,
        resourceId: "room",
        timezone: "UTC",
        to: at(10, 30),
      })
    );

    expect(slots.map((s) => s.start.minute)).toStrictEqual([15]);
  });

  it("refuses held → booked next to a booked neighbor", async () => {
    const { plain, scheduler } = await seeded();
    const held = unwrap(await plain.book({ ...hour(11, 5), status: "held" }));

    await expect(
      scheduler.transition({ from: "held", id: held.id, to: "booked" })
    ).resolves.toMatchObject({
      error: { _tag: "PolicyViolation", violations: [{ policy: "edge" }] },
    });
  });

  it("with minimum 0 passes a Booking that touches its neighbor", async () => {
    const { adapter } = await seeded();

    const scheduler = createScheduler({
      adapter,
      policies: [buffer(schema, { appliesTo: ["book"], minimum: 0 })],
      schema,
    });

    await expect(
      scheduler.book({ ...hour(11), status: "booked" })
    ).resolves.toMatchObject({ ok: true });
  });

  it.each([-1, 1.5, Number.NaN, MAX_DURATION_MINUTES + 1])(
    "throws on minimum %s",
    (minimum) => {
      expect(() => buffer(schema, { appliesTo: ["book"], minimum })).toThrow(
        /minimum/u
      );
    }
  );

  it("throws on cancel", () => {
    expect(() =>
      // @ts-expect-error -- buffer never applies to cancel.
      buffer(schema, { appliesTo: ["cancel"], minimum: 15 })
    ).toThrow(/cancel/u);
  });

  it("types relax, detail and renamed buffers", async () => {
    const { scheduler } = await seeded();
    const result = await scheduler.book({ ...hour(11, 5), status: "booked" });

    if (!result.ok && result.error._tag === "PolicyViolation") {
      for (const violation of result.error.violations) {
        if (violation.policy === "buffer") {
          expectTypeOf(violation.detail).toEqualTypeOf<BufferDetail>();
        }
      }
    }

    createScheduler({
      adapter: memoryAdapter(),
      policies: [
        buffer(schema, { appliesTo: ["book"], minimum: 5, name: "a" }),
        buffer(schema, { appliesTo: ["book"], minimum: 5, name: "b" }),
      ],
      schema,
    });

    expect(() =>
      createScheduler({
        adapter: memoryAdapter(),
        // @ts-expect-error -- two Policies named buffer.
        policies: [
          buffer(schema, { appliesTo: ["book"], minimum: 5 }),
          buffer(schema, { appliesTo: ["book"], minimum: 5 }),
        ],
        schema,
      })
    ).toThrow(/named buffer/u);
  });
});
