import { assert, describe, expect, it } from "vitest";

import type { StoredRecord, StoredValue } from "../adapter/contract.js";
import type { BookingId } from "../core/types.js";
import { recordsSchema } from "../test-utils/conformance-schemas.js";
import { memoryAdapter } from "./index.js";

const table = "conformanceTimed";
const resourceId = "staff-a";
const id = "record-1";

const range = {
  from: Temporal.Instant.from("2030-06-03T00:00:00Z"),
  to: Temporal.Instant.from("2030-06-04T00:00:00Z"),
};

/** A record with JSON, dates and every Temporal kind. Fresh each time and typed mutable, so a test can mutate it, then compare the store to another. */
function fresh() {
  return {
    date: Temporal.PlainDate.from("2030-06-03"),
    dates: [
      Temporal.PlainDate.from("2030-06-08"),
      Temporal.PlainDate.from("2030-06-09"),
    ],
    end: Temporal.Instant.from("2030-06-03T10:00:00Z"),
    id,
    json: { list: [1, { deep: [2] }], nested: { on: true } },
    jsonOpt: [[1], { a: 1 }],
    resourceId,
    start: Temporal.Instant.from("2030-06-03T09:00:00Z"),
    text: "original",
    time: Temporal.PlainTime.from("09:30"),
  };
}

/** Empty `value` at every depth, lists and JSON objects alike. */
function wreck(
  value: StoredValue | Readonly<Record<string, StoredValue>>
): void {
  if (
    !(value instanceof Object) ||
    value instanceof Temporal.Instant ||
    value instanceof Temporal.PlainDate ||
    value instanceof Temporal.PlainTime
  ) {
    return;
  }

  for (const [key, child] of Object.entries<StoredValue>(value)) {
    wreck(child);
    Reflect.deleteProperty(value, key);
  }
}

/** `{ a: 1 }` with no prototype, fresh each time. */
function bare(): Record<string, number> {
  // SAFETY: a new object with no keys yet fits any record type.
  const json = Object.create(null) as Record<string, number>;

  json["a"] = 1;

  return json;
}

function setup() {
  return memoryAdapter()(recordsSchema);
}

type Bound = ReturnType<typeof setup>;

async function insert(adapter: Bound, record: StoredRecord): Promise<void> {
  await adapter.withResourceLock(resourceId, async (locked) => {
    await locked.insertRecord(table, record);
  });
}

/** Every way to read the record back. */
const reads = [
  ["getRecord", async (from) => await from.getRecord(table, id)],
  [
    "listRecords",
    async (from) => {
      const [first] = await from.listRecords(table, { resourceId });

      return first ?? null;
    },
  ],
  [
    "listRecords with overlapping",
    async (from) => {
      const [first] = await from.listRecords(table, {
        overlapping: range,
        resourceId,
      });

      return first ?? null;
    },
  ],
] as const satisfies readonly (readonly [
  string,
  (
    from: Pick<Bound, "getRecord" | "listRecords">
  ) => Promise<StoredRecord | null>,
])[];

describe("memoryAdapter keeps stored values apart from its callers'", () => {
  it("mutating an inserted record leaves the stored one", async () => {
    const adapter = setup();
    const input = fresh();

    await insert(adapter, input);
    wreck(input);

    await expect(adapter.getRecord(table, id)).resolves.toStrictEqual(fresh());
  });

  it("copies a JSON object without a prototype too, and compares it by value", async () => {
    const adapter = setup();

    const json = bare();

    await insert(adapter, { ...fresh(), json });
    json["a"] = 2;

    await expect(adapter.getRecord(table, id)).resolves.toStrictEqual({
      ...fresh(),
      json: { a: 1 },
    });
    await expect(
      adapter.withResourceLock(
        resourceId,
        async (locked) =>
          await locked.updateRecord(table, {
            changes: { text: "changed" },
            expected: { ...fresh(), json: bare() },
          })
      )
    ).resolves.toStrictEqual({ ok: true });
  });

  it("mutating a replacement record leaves the stored one", async () => {
    const adapter = setup();
    const input = fresh();

    await adapter.withResourceLock(resourceId, async (locked) => {
      await locked.replaceRecords(table, { records: [input], resourceId });
    });
    wreck(input);

    await expect(adapter.getRecord(table, id)).resolves.toStrictEqual(fresh());
  });

  it.each(reads)(
    "mutating what %s returns leaves the stored record",
    async (_name, read) => {
      const adapter = setup();

      await insert(adapter, fresh());

      const got = await read(adapter);

      expect(got).toStrictEqual(fresh());

      wreck(got);

      await expect(read(adapter)).resolves.toStrictEqual(fresh());
    }
  );

  it.each(reads)(
    "mutating what a locked %s returns, then rejecting, leaves the stored record",
    async (_name, read) => {
      const adapter = setup();
      const reason = new Error("work failed");

      await insert(adapter, fresh());

      await expect(
        adapter.withResourceLock(resourceId, async (locked) => {
          wreck(await read(locked));

          await expect(read(locked)).resolves.toStrictEqual(fresh());

          throw reason;
        })
      ).rejects.toBe(reason);

      await expect(read(adapter)).resolves.toStrictEqual(fresh());
    }
  );

  it("mutating updateRecord's changes leaves the stored record; the update itself still applies", async () => {
    const adapter = setup();

    const changes = {
      dates: [Temporal.PlainDate.from("2030-07-01")],
      json: { list: [{ deep: [3] }] },
    };

    await insert(adapter, fresh());

    await expect(
      adapter.withResourceLock(
        resourceId,
        async (locked) =>
          await locked.updateRecord(table, { changes, expected: fresh() })
      )
    ).resolves.toStrictEqual({ ok: true });

    wreck(changes);

    await expect(adapter.getRecord(table, id)).resolves.toStrictEqual({
      ...fresh(),
      dates: [Temporal.PlainDate.from("2030-07-01")],
      json: { list: [{ deep: [3] }] },
    });
  });

  it("Temporal values read back still work", async () => {
    const adapter = setup();

    await insert(adapter, fresh());

    const got = await adapter.getRecord(table, id);

    assert(got?.["date"] instanceof Temporal.PlainDate);
    assert(got["time"] instanceof Temporal.PlainTime);
    assert(got["start"] instanceof Temporal.Instant);

    expect(got["date"].add({ days: 1 }).toString()).toBe("2030-06-04");
    expect(got["time"].add({ hours: 1 }).toString()).toBe("10:30:00");
    expect(got["start"].add({ hours: 1 }).toString()).toBe(
      "2030-06-03T10:00:00Z"
    );
  });

  it("mutating a Booking, given or read, leaves the stored one", async () => {
    const adapter = setup();

    // SAFETY: any string can be an id here; the Adapter never mints one.
    const bookingId = "booking-1" as BookingId;

    /** A Booking, fresh each time. */
    function booking() {
      return {
        end: Temporal.Instant.from("2030-06-03T10:00:00Z"),
        id: bookingId,
        resourceId,
        start: Temporal.Instant.from("2030-06-03T09:00:00Z"),
        status: "booked" as const,
      };
    }

    const input = booking();

    await adapter.withResourceLock(resourceId, async (locked) => {
      await locked.insertBooking(input);
    });
    wreck(input);
    wreck(await adapter.getBooking(bookingId));

    for (const b of await adapter.listBookings({
      overlapping: range,
      resourceId,
    })) {
      wreck(b);
    }

    await expect(adapter.getBooking(bookingId)).resolves.toStrictEqual(
      booking()
    );
  });
});
