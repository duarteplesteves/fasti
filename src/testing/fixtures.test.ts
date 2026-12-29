import { describe, expect, it } from "vitest";

import {
  textIdResources,
  textIdSchema,
} from "../test-utils/conformance-schemas.js";
import { newBooking } from "./fixtures.js";

describe(newBooking, () => {
  it("never overlaps another Booking by chance", () => {
    const bookings = Array.from({ length: 1000 }, () =>
      newBooking(textIdSchema, {
        optionalFields: "null",
        resourceId: textIdResources[0],
        status: "booked",
      })
    ).toSorted((a, b) => Temporal.Instant.compare(a.start, b.start));

    const overlapping = bookings.filter((b, i) => {
      const next = bookings[i + 1];

      return (
        next !== undefined && Temporal.Instant.compare(b.end, next.start) > 0
      );
    });

    expect(overlapping).toStrictEqual([]);
  });
});
