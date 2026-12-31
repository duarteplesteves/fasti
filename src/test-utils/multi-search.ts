import { setImmediate } from "node:timers/promises";

import { defineAdapter } from "../adapter/index.js";
import { column, defineSchema } from "../index.js";
import { memoryAdapter } from "../memory/index.js";
import { refuse } from "./refuse.js";

/** An Adapter whose every verb fails the test. */
export const refusing = defineAdapter<undefined, "records">(() => ({
  getRecord: refuse,
  getBooking: refuse,
  listRecords: refuse,
  listBookings: refuse,
  withResourceLock: refuse,
}));

/** 23:59 and 00:00 UTC every day, from 23:59: `2 × days + 2` Grid times, one more than the span's estimate. */
export function midnights(days: number) {
  const from = Temporal.Instant.from("2030-06-03T23:59:00Z");

  return {
    from,
    interval: 1439,
    timezone: "UTC",
    to: from.add({ hours: 24 * days, minutes: 2 }),
  };
}

/** No Plugins: a search reads only Bookings, once per Resource. */
export const plainSchema = defineSchema({
  resource: { idType: column.text() },
});

export const hundredIds = Array.from({ length: 100 }, (_, i) => `r${i}`);

/** A memory Adapter that records its `listBookings` calls, and rejects the one for `failing`. */
export function instrumented(failing?: string) {
  const inner = memoryAdapter();
  const resourceIds: unknown[] = [];
  const reads = { active: 0, peak: 0, resourceIds };

  const adapter = defineAdapter<undefined, "records">((s) => {
    const raw = inner(s);

    return {
      ...raw,
      listBookings: async (q) => {
        reads.active += 1;
        reads.peak = Math.max(reads.peak, reads.active);
        reads.resourceIds.push(q.resourceId);

        try {
          await setImmediate();

          if (q.resourceId === failing) {
            throw new Error("read failed");
          }

          return await raw.listBookings(q);
        } finally {
          reads.active -= 1;
        }
      },
    };
  });

  return { adapter, inner, reads };
}
