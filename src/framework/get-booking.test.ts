import { describe, expect, it } from "vitest";

import { column, createScheduler, defineSchema } from "../index.js";
import { memoryAdapter } from "../memory/index.js";
import { unwrap } from "../test-utils/results.js";
import { mintBookingId } from "./booking-id.js";

const schema = defineSchema({
  booking: {
    fields: {
      customer: { required: true, type: column.text() },
      note: { required: false, type: column.text() },
    },
  },
});

const slot = {
  end: Temporal.Instant.from("2030-06-03T10:00:00Z"),
  resourceId: "room-a",
  start: Temporal.Instant.from("2030-06-03T09:00:00Z"),
};

function fresh() {
  return createScheduler({ adapter: memoryAdapter(), schema });
}

describe("getBooking", () => {
  it("returns the Booking with its Developer Fields, in any Status", async () => {
    const scheduler = fresh();

    const { id } = unwrap(
      await scheduler.book({ ...slot, fields: { customer: "Ann" } })
    );

    const stored = { ...slot, customer: "Ann", id, note: null };

    await expect(scheduler.getBooking({ id })).resolves.toStrictEqual({
      ok: true,
      value: { ...stored, status: "booked" },
    });

    unwrap(await scheduler.cancel({ id }));

    await expect(scheduler.getBooking({ id })).resolves.toStrictEqual({
      ok: true,
      value: { ...stored, status: "cancelled" },
    });
  });

  it("fails with BookingNotFound for an unknown id", async () => {
    const id = mintBookingId();

    await expect(fresh().getBooking({ id })).resolves.toStrictEqual({
      error: { _tag: "BookingNotFound", id },
      ok: false,
    });
  });
});
