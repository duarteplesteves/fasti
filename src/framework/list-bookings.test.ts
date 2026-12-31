import { describe, expect, it } from "vitest";

import { defineAdapter } from "../adapter/contract.js";
import type { BookingId } from "../core/types.js";
import { createScheduler, defineSchema } from "../index.js";
import { memoryAdapter } from "../memory/index.js";
import { refuse } from "../test-utils/refuse.js";
import { issuePaths, unwrap } from "../test-utils/results.js";
import { insert } from "../testing/fixtures.js";

const schema = defineSchema({});
const room = "room-a";

/** `hours` from 09:00 UTC Monday 3 June 2030, as an Instant. */
function at(hours: number): Temporal.Instant {
  return Temporal.Instant.from("2030-06-03T09:00:00Z").add({
    minutes: hours * 60,
  });
}

function fresh() {
  const adapter = memoryAdapter();
  const scheduler = createScheduler({ adapter, schema });

  async function book(start: number, end: number, resourceId = room) {
    return unwrap(
      await scheduler.book({ end: at(end), resourceId, start: at(start) })
    );
  }

  return { adapter, book, scheduler };
}

describe("listBookings", () => {
  it("lists one Resource's Bookings overlapping the half-open range, by start", async () => {
    const { book, scheduler } = fresh();

    const late = await book(5, 7);
    const early = await book(1, 2);
    const straddling = await book(-2, 1);

    // Touching either edge, and another Resource: out.
    await book(-3, -2);
    await book(7, 8);
    await book(1, 2, "room-b");

    expect(
      unwrap(
        await scheduler.listBookings({
          from: at(-2),
          resourceId: room,
          to: at(7),
        })
      )
    ).toStrictEqual([straddling, early, late]);
    expect(
      unwrap(
        await scheduler.listBookings({
          from: at(0),
          resourceId: room,
          to: at(6),
        })
      )
    ).toStrictEqual([straddling, early, late]);
  });

  it("includes a Booking spanning the whole range", async () => {
    const { book, scheduler } = fresh();
    const spanning = await book(0, 8);

    expect(
      unwrap(
        await scheduler.listBookings({
          from: at(3),
          resourceId: room,
          to: at(4),
        })
      )
    ).toStrictEqual([spanning]);
  });

  it("includes every Status, and sorts equal starts by id", async () => {
    const { adapter, scheduler } = fresh();

    const stored = (["c", "a", "b"] as const).map((last) => ({
      end: at(1),
      // SAFETY: a literal UUIDv7, out of insertion order.
      id: `0193b6e2-7c00-7000-8000-00000000000${last}` as BookingId,
      resourceId: room,
      start: at(0),
      status: last === "a" ? ("booked" as const) : ("cancelled" as const),
    }));

    for (const booking of stored) {
      await insert(adapter(schema), booking);
    }

    const [c, a, b] = stored;

    expect(
      unwrap(
        await scheduler.listBookings({
          from: at(0),
          resourceId: room,
          to: at(1),
        })
      )
    ).toStrictEqual([a, b, c]);
  });

  it("gives an empty list when nothing overlaps", async () => {
    await expect(
      fresh().scheduler.listBookings({
        from: at(0),
        resourceId: room,
        to: at(1),
      })
    ).resolves.toStrictEqual({ ok: true, value: [] });
  });

  it.each([
    ["to at from", [["to"]], "2030-06-03T09:00:00Z", "2030-06-03T09:00:00Z"],
    [
      "to before from",
      [["to"]],
      "2030-06-03T10:00:00Z",
      "2030-06-03T09:00:00Z",
    ],
    [
      "a range within one millisecond",
      [["to"]],
      "2030-06-03T09:00:00Z",
      "2030-06-03T09:00:00.000999Z",
    ],
    [
      "from before year 1",
      [["from"]],
      "0000-12-31T23:59:59Z",
      "2030-06-03T09:00:00Z",
    ],
    [
      "both ends outside the supported years",
      [["from"], ["to"]],
      "0000-12-31T23:59:59Z",
      "+010000-01-01T00:00:00Z",
    ],
  ])(
    "refuses %s as InvalidParams, before any Adapter call",
    async (_label, paths, from, to) => {
      const scheduler = createScheduler({
        adapter: defineAdapter<undefined>(() => ({
          getBooking: refuse,
          listBookings: refuse,
          withResourceLock: refuse,
        })),
        schema,
      });

      const result = await scheduler.listBookings({
        from: Temporal.Instant.from(from),
        resourceId: room,
        to: Temporal.Instant.from(to),
      });

      expect(issuePaths(result)).toStrictEqual(paths);
    }
  );
});
