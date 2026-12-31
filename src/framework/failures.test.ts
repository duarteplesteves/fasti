import { assert, describe, expect, expectTypeOf, it } from "vitest";

import { defineAdapter } from "../adapter/contract.js";
import type { Adapter, LockedAdapter } from "../adapter/contract.js";
import { markLockTimeout } from "../adapter/lock-timeout.js";
import type { BookingId } from "../core/types.js";
import { AdapterError, createScheduler } from "../index.js";
import type { AdapterErrorReason } from "../index.js";
import { memoryAdapter } from "../memory/index.js";
import {
  uuidIdResources,
  uuidIdSchema,
} from "../test-utils/conformance-schemas.js";
import { unwrap } from "../test-utils/results.js";
import { mintBlockId } from "./plugins/blocks.js";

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

/** Monday 3 June 2030, 10:00–11:00 Lisbon: the seeded Booking. */
const seededSlot = {
  end: Temporal.Instant.from("2030-06-03T10:00:00Z"),
  start: Temporal.Instant.from("2030-06-03T09:00:00Z"),
};

/** Monday 3 June 2030, 14:00–15:00 Lisbon: free. */
const freeSlot = {
  end: Temporal.Instant.from("2030-06-03T14:00:00Z"),
  start: Temporal.Instant.from("2030-06-03T13:00:00Z"),
};

/** The original rejection every broken Adapter uses. */
const boom = new Error("boom");

/** A verb that fails with `boom`. */
async function reject(): Promise<never> {
  return await Promise.reject(boom);
}

/** A memory Adapter with `weekdays` and one Booking on `room`. */
async function seeded() {
  const adapter = memoryAdapter();

  unwrap(
    await createScheduler({ policies: [], adapter, schema }).availability.set({
      resourceId: room,
      rules: [weekdays],
    })
  );

  const booking = unwrap(
    await createScheduler({ policies: [], adapter, schema }).book({
      ...seededSlot,
      resourceId: room,
    })
  );

  return { adapter, booking };
}

type Inner = Adapter<undefined, "records">;

/** Every verb rejects, inside and outside the lock; the lock itself works. */
function rejectingVerbs(inner: Inner) {
  return defineAdapter<undefined, "records">((s) => {
    const raw = inner(s);

    return {
      getRecord: reject,
      getBooking: reject,
      listRecords: reject,
      listBookings: reject,
      withResourceLock: async (id, work) =>
        await raw.withResourceLock(
          id,
          async (locked) =>
            await work({
              ...locked,
              getRecord: reject,
              getBooking: reject,
              insertRecord: reject,
              insertBooking: reject,
              listRecords: reject,
              listBookings: reject,
              replaceRecords: reject,
              updateBooking: reject,
            })
        ),
    };
  });
}

/** Taking the lock rejects before the work runs. */
function lockRejects(inner: Inner) {
  return defineAdapter<undefined, "records">((s) => ({
    ...inner(s),
    withResourceLock: reject,
  }));
}

/** The work resolves, then committing rejects. */
function commitRejects(inner: Inner) {
  return defineAdapter<undefined, "records">((s) => {
    const raw = inner(s);

    return {
      ...raw,
      withResourceLock: async (id, work) => {
        await raw.withResourceLock(id, work);

        throw boom;
      },
    };
  });
}

/** One call per Action, each valid enough to reach the Adapter. */
const actions = {
  "availability.get": async (adapter: Inner) =>
    await createScheduler({ policies: [], adapter, schema }).availability.get({
      resourceId: room,
    }),
  "availability.set": async (adapter: Inner) =>
    await createScheduler({ policies: [], adapter, schema }).availability.set({
      resourceId: room,
      rules: [weekdays],
    }),
  "blocks.get": async (adapter: Inner) =>
    await createScheduler({ policies: [], adapter, schema }).blocks.get({
      id: mintBlockId(),
    }),
  book: async (adapter: Inner) =>
    await createScheduler({ policies: [], adapter, schema }).book({
      ...freeSlot,
      resourceId: room,
    }),
  cancel: async (adapter: Inner, id: BookingId) =>
    await createScheduler({ policies: [], adapter, schema }).cancel({ id }),
  findSlots: async (adapter: Inner) =>
    await createScheduler({ policies: [], adapter, schema }).findSlots({
      duration: 60,
      from: freeSlot.start,
      interval: 30,
      resourceId: room,
      timezone: "Europe/Lisbon",
      to: freeSlot.end,
    }),
  getBooking: async (adapter: Inner, id: BookingId) =>
    await createScheduler({ policies: [], adapter, schema }).getBooking({ id }),
  listBookings: async (adapter: Inner) =>
    await createScheduler({ policies: [], adapter, schema }).listBookings({
      from: seededSlot.start,
      resourceId: room,
      to: seededSlot.end,
    }),
};

/** The Actions that take the Resource Lock. */
const locking = ["availability.set", "book", "cancel"] as const;

/** Every Action. */
const allActions = [
  ...locking,
  "availability.get",
  "blocks.get",
  "findSlots",
  "getBooking",
  "listBookings",
] as const;

describe("an AdapterError's reason", () => {
  const marked = markLockTimeout(new Error("lock timeout"));

  it("is Unknown unless given, and narrows by type", () => {
    const error = new AdapterError(boom);

    expect(error.reason).toBe("Unknown");

    expectTypeOf(error.reason).toEqualTypeOf<AdapterErrorReason>();
    expectTypeOf<AdapterErrorReason>().toEqualTypeOf<
      "ResourceLockTimeout" | "Unknown"
    >();
  });

  it.each([
    { error: marked, reason: "ResourceLockTimeout" },
    { error: new Error("wrapped", { cause: marked }), reason: "Unknown" },
    {
      error: Object.assign(new Error("x"), { code: "55P03" }),
      reason: "Unknown",
    },
  ])(
    "is $reason when the lock rejects with $error",
    async ({ error, reason }) => {
      const { adapter } = await seeded();

      const broken = defineAdapter<undefined, "records">((s) => ({
        ...adapter(s),
        withResourceLock: async () => await Promise.reject(error),
      }));

      await expect(actions.book(broken)).resolves.toMatchObject({
        error: { _tag: "AdapterError", cause: error, reason },
        ok: false,
      });
    }
  );

  it("is Unknown for a marked error from a read, and `also` throwing one still rejects", async () => {
    const { adapter } = await seeded();

    const broken = defineAdapter<undefined, "records">((s) => {
      const raw = adapter(s);

      return {
        ...raw,
        withResourceLock: async (id, work) =>
          await raw.withResourceLock(
            id,
            async (locked) =>
              await work({
                ...locked,
                listBookings: async () => await Promise.reject(marked),
              })
          ),
      };
    });

    await expect(actions.book(broken)).resolves.toMatchObject({
      error: { cause: marked, reason: "Unknown" },
      ok: false,
    });
    await expect(
      createScheduler({ policies: [], adapter, schema }).book({
        ...freeSlot,
        also: () => {
          throw marked;
        },
        resourceId: room,
      })
    ).rejects.toBe(marked);
  });
});

describe("failure handling", () => {
  describe.each([
    ["a rejecting verb", rejectingVerbs, allActions],
    ["a lock that rejects before the work", lockRejects, locking],
    ["a commit failure", commitRejects, locking],
  ] as const)("%s", (_, broken, names) => {
    it.each(names)(
      "%s gives AdapterError with the original cause",
      async (name) => {
        const { adapter, booking } = await seeded();
        const result = await actions[name](broken(adapter), booking.id);

        assert(!result.ok, "expected an error");

        expect(result.error).toMatchObject({
          _tag: "AdapterError",
          cause: boom,
        });
      }
    );
  });

  it("a listBookings that breaks the contract makes book reject, and stores nothing", async () => {
    const { adapter } = await seeded();

    const broken = defineAdapter<undefined, "records">((s) => {
      const raw = adapter(s);

      return {
        ...raw,
        withResourceLock: async (id, work) =>
          await raw.withResourceLock(
            id,
            async (locked) =>
              await work({
                ...locked,
                // SAFETY: the contract violation under test.
                listBookings: async () => await Promise.resolve({} as never),
              } satisfies LockedAdapter<typeof s, undefined>)
          ),
      };
    });

    // A defect, not the Adapter failing: `.map` on a non-array throws a TypeError.
    await expect(actions.book(broken)).rejects.toBeInstanceOf(TypeError);
    await expect(
      adapter(schema).listBookings({
        overlapping: { from: freeSlot.start, to: freeSlot.end },
        resourceId: room,
      })
    ).resolves.toStrictEqual([]);
  });

  it("an insertBooking that rejects gives AdapterError, and the slot stays free", async () => {
    const { adapter } = await seeded();

    const broken = defineAdapter<undefined, "records">((s) => {
      const raw = adapter(s);

      return {
        ...raw,
        withResourceLock: async (id, work) =>
          await raw.withResourceLock(
            id,
            async (locked) =>
              await work({
                ...locked,
                // Writes, then fails: only a rollback keeps the slot free.
                insertBooking: async (booking) => {
                  await locked.insertBooking(booking);

                  throw boom;
                },
              })
          ),
      };
    });

    const result = await actions.book(broken);

    assert(!result.ok, "expected an error");

    expect(result.error).toMatchObject({ _tag: "AdapterError", cause: boom });

    const slots = unwrap(await actions.findSlots(adapter));

    expect(slots.map((s) => s.start.toInstant())).toContainEqual(
      freeSlot.start
    );
  });
});
