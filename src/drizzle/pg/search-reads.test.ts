import { setImmediate } from "node:timers/promises";

import { drizzle } from "drizzle-orm/node-postgres";
import { Effect, Fiber } from "effect";
import { Pool } from "pg";
import { assert, afterAll, beforeAll, describe, expect, it } from "vitest";

import { defineAdapter } from "../../adapter/index.js";
import type { BookingId } from "../../core/types.js";
import { Scheduler } from "../../effect/index.js";
import type { TxOf } from "../../effect/index.js";
import {
  availability,
  blocks,
  buffer,
  column,
  createScheduler,
  definePolicy,
  defineSchema,
} from "../../index.js";
import { postgresUrl, testDatabase } from "../../test-utils/postgres.js";
import type { TestDatabase } from "../../test-utils/postgres.js";
import { unwrap } from "../../test-utils/results.js";
import { bookingTable, drizzleAdapter, recordTables } from "./index.js";

const schema = defineSchema({
  plugins: [availability(), blocks({ fields: {} })],
  resource: { idType: column.uuid() },
});

const tables = { booking: bookingTable(schema), ...recordTables(schema) };
const url = postgresUrl();

/** Monday 3 June 2030, 00:00 UTC. */
const monday = Temporal.Instant.from("2030-06-03T00:00:00Z");

const ids = Array.from(
  { length: 20 },
  (_, i) => `a0000000-0000-4000-8000-${String(i).padStart(12, "0")}`
);

const [first = "", second = "", third = ""] = ids;
const missing = "b0000000-0000-4000-8000-000000000000";

/** Hourly slots on Monday. */
const day = {
  duration: 60,
  from: monday,
  interval: 60,
  timezone: "Europe/Lisbon",
  to: monday.add({ hours: 24 }),
};

const policies = [
  buffer(schema, { appliesTo: ["book", "reschedule"], minimum: 15 }),
];

let database: TestDatabase;
let pool: Pool;

/** The SQL this file's database ran since the last `take`, in order. */
let statements: string[] = [];

function take(): string[] {
  const taken = statements;

  statements = [];

  return taken;
}

function grouped() {
  return drizzleAdapter(
    drizzle({
      client: pool,
      logger: {
        logQuery: (text) => {
          statements.push(text);
        },
      },
    })
  );
}

/** The same Adapter wrapped as an app might: its reads stay one per Resource. */
function ungrouped() {
  const inner = grouped();

  return defineAdapter<
    Parameters<Parameters<TestDatabase["db"]["transaction"]>[0]>[0],
    "records"
  >((s) => ({ ...inner(s) }));
}

/** Waives, for every slot, all the rows `reads` gave it: the searched Resource's, then always `third`'s. */
const seen = definePolicy(
  schema,
  { appliesTo: ["book", "reschedule"], name: "seen" },
  async ({ from, reads, resourceId, to }) => [
    await reads.listBookings({ overlapping: { from, to }, resourceId }),
    await reads.listBookings({ overlapping: { from, to }, resourceId: third }),
  ],
  (_candidate, rows) => ({ rows })
);

/** The same search through both Adapters, by both Actions. */
async function compare(
  input: typeof day & { readonly resourceIds: readonly string[] },
  excludeBookingId?: BookingId
) {
  const params = { ...input, relax: ["seen"] as const };

  async function search(adapter: ReturnType<typeof grouped>) {
    const app = createScheduler({
      adapter,
      policies: [...policies, seen],
      schema,
    });

    return excludeBookingId === undefined
      ? {
          earliest: unwrap(await app.findFirstSlot(params)),
          slots: unwrap(await app.findSlots(params)),
        }
      : {
          earliest: unwrap(
            await app.findFirstSlot({ ...params, excludeBookingId })
          ),
          slots: unwrap(await app.findSlots({ ...params, excludeBookingId })),
        };
  }

  const { earliest, slots } = await search(grouped());

  expect({ earliest, slots }).toStrictEqual(await search(ungrouped()));
  expect(earliest).toStrictEqual(slots[0] ?? null);

  return slots;
}

describe.skipIf(url === undefined)("multi-Resource reads on Postgres", () => {
  beforeAll(async () => {
    // SAFETY: skipIf leaves this block unrun when url is undefined.
    database = await testDatabase(url ?? "", tables);

    pool = new Pool({ connectionString: database.url });

    const app = createScheduler({ adapter: grouped(), policies: [], schema });

    for (const [i, resourceId] of ids.entries()) {
      unwrap(
        await app.availability.set({
          resourceId,
          rules: [
            {
              exceptions: [],
              recurrence: {
                daysOfWeek: [1, 2, 3, 4, 5],
                frequency: "weekly",
                interval: 1,
              },
              timeWindow: {
                end: Temporal.PlainTime.from("17:00"),
                start: Temporal.PlainTime.from(i % 2 === 0 ? "09:00" : "10:00"),
              },
              timezone: "Europe/Lisbon",
            },
          ],
        })
      );

      // Two Bookings out of start order, and a Block, at times that differ by Resource.
      for (const hour of [14, 10 + (i % 2)]) {
        const start = monday.add({ hours: hour });

        unwrap(
          await app.book({
            end: start.add({ minutes: 30 }),
            resourceId,
            start,
          })
        );
      }

      unwrap(
        await app.blocks.create({
          end: monday.add({ hours: 13 }),
          resourceId,
          start: monday.add({ hours: 12, minutes: i }),
        })
      );
    }
  });

  afterAll(async () => {
    await pool?.end();
    await database?.drop();
  });

  it("reads the Resources searched at once together, per table and range, with the slots of a search each", async () => {
    const app = createScheduler({ adapter: grouped(), policies, schema });
    const apart = createScheduler({ adapter: ungrouped(), policies, schema });
    const input = { ...day, resourceIds: ids };

    take();

    const slots = unwrap(await app.findSlots(input));
    const together = take();

    expect(slots).not.toHaveLength(0);
    expect(slots).toStrictEqual(unwrap(await apart.findSlots(input)));
    // Bookings, Blocks, rules and the buffer's wider Bookings, each per Resource.
    expect(take()).toHaveLength(4 * ids.length);
    // The same four, for every four Resources.
    expect(together).toHaveLength(4 * 5);
  });

  it("gives each Resource its own rows: repeated, missing and respelled ids, and a Policy reading another's", async () => {
    const resourceIds = [
      second,
      missing,
      first,
      second,
      first.toUpperCase(),
      ...ids.slice(2),
    ];

    const slots = await compare({ ...day, resourceIds });
    const ofFirst = slots.filter((s) => s.resourceId === first);

    expect(ofFirst).not.toHaveLength(0);
    expect(
      slots
        .filter((s) => s.resourceId === first.toUpperCase())
        .map((s) => s.start)
    ).toStrictEqual(ofFirst.map((s) => s.start));
    // No rule, so no free slot.
    expect(slots.some((s) => s.resourceId === missing)).toBeFalsy();
  });

  it("moves a Booking, and finds nothing on a closed day, as a search per Resource does", async () => {
    const app = createScheduler({ adapter: grouped(), policies: [], schema });

    const [booking] = unwrap(
      await app.listBookings({
        from: day.from,
        resourceId: first,
        to: day.to,
      })
    );

    assert(booking !== undefined, "the first Resource has a Booking");

    const free = await compare({ ...day, resourceIds: ids });
    const moves = await compare({ ...day, resourceIds: ids }, booking.id);

    expect(moves.length).toBeGreaterThan(free.length);

    const saturday = monday.add({ hours: 5 * 24 });

    await expect(
      compare({
        ...day,
        from: saturday,
        resourceIds: ids,
        to: saturday.add({ hours: 24 }),
      })
    ).resolves.toStrictEqual([]);
  });

  it("searches across a DST change as a search per Resource does", async () => {
    // Lisbon leaves summer time on Sunday 27 October 2030.
    const from = Temporal.Instant.from("2030-10-25T00:00:00Z");

    const slots = await compare({
      ...day,
      from,
      resourceIds: ids,
      to: from.add({ hours: 5 * 24 }),
    });

    expect(new Set(slots.map((s) => s.start.offset))).toStrictEqual(
      new Set(["+01:00", "+00:00"])
    );
  });

  it.each([
    // Lisbon skips 01:00 on 31 March 2030, and repeats it on 27 October.
    { change: "gap", from: "2030-03-30T22:00:00Z", starts: 8 },
    { change: "fold", from: "2030-10-26T22:00:00Z", starts: 7 },
  ])(
    "chooses durations and loads Policies as a search per Resource does, across a DST $change",
    async ({ from: start, starts }) => {
      // The same Booking table without Plugins, so nights are open.
      const open = defineSchema({
        plugins: [],
        resource: { idType: column.uuid() },
      });

      const from = Temporal.Instant.from(start);

      async function search(adapter: ReturnType<typeof grouped>) {
        const chosen: string[] = [];
        const loads: string[] = [];

        const noting = ["one", "two"].map((name) =>
          definePolicy(
            open,
            { appliesTo: ["book"], name },
            async ({ reads, resourceId, ...range }) => {
              loads.push(`${resourceId} ${name} ${range.to.toString()}`);

              return await reads.listBookings({
                overlapping: range,
                resourceId,
              });
            },
            () => null
          )
        );

        const app = createScheduler({
          adapter,
          policies: noting,
          schema: open,
        });

        const slots = unwrap(
          await app.findSlots({
            ...day,
            duration: (at) => {
              chosen.push(at.toString());

              return at.hour % 2 === 0 ? 90 : 30;
            },
            from,
            resourceIds: ids,
            to: from.add({ hours: 8 }),
          })
        );

        return {
          chosen,
          loads: ids.map((id) => loads.filter((load) => load.startsWith(id))),
          slots,
        };
      }

      const together = await search(grouped());

      // Every Grid time of each Resource is free.
      expect(together.chosen).toHaveLength(starts * ids.length);
      expect(together.slots).toHaveLength(starts * ids.length);
      // Each Policy once per Resource, in order, as far as the longest duration.
      expect(together.loads[0]).toStrictEqual(
        ["one", "two"].map(
          (name) =>
            `${first} ${name} ${from.add({ hours: 8, minutes: 90 }).toString()}`
        )
      );

      const apart = await search(ungrouped());

      expect({
        ...together,
        chosen: together.chosen.toSorted(),
      }).toStrictEqual({ ...apart, chosen: apart.chosen.toSorted() });
    }
  );

  it("shares no query between simultaneous searches, whatever their ranges", async () => {
    const app = createScheduler({ adapter: grouped(), policies, schema });
    const apart = createScheduler({ adapter: ungrouped(), policies, schema });

    const inputs = [0, 0, 1, 2].map((days) => ({
      ...day,
      from: day.from.add({ hours: 24 * days }),
      resourceIds: ids.slice(0, 8),
      to: day.to.add({ hours: 24 * days }),
    }));

    take();

    const found = await Promise.all(
      inputs.map(async (input) => unwrap(await app.findSlots(input)))
    );

    expect(take()).toHaveLength(4 * 2 * inputs.length);

    for (const [i, input] of inputs.entries()) {
      expect(found[i]).toStrictEqual(unwrap(await apart.findSlots(input)));
    }
  });

  it("reads the Resources left over from a group alone", async () => {
    const app = createScheduler({ adapter: grouped(), policies, schema });

    take();
    unwrap(await app.findSlots({ ...day, resourceIds: ids.slice(0, 6) }));

    expect(take()).toHaveLength(4 * (1 + 2));

    await compare({ ...day, resourceIds: ids.slice(0, 6) });
  });

  it("keeps a read for one Resource as it was", async () => {
    const app = createScheduler({ adapter: grouped(), policies, schema });

    take();
    unwrap(await app.findSlots({ ...day, resourceId: first }));

    const alone = take().toSorted();

    unwrap(await app.findSlots({ ...day, resourceIds: [first] }));

    expect(alone).toHaveLength(4);
    expect(take().toSorted()).toStrictEqual(alone);
  });

  it.each([
    { count: 2, successful: 1 },
    { count: 6, successful: 5 },
    { count: 8, successful: 4 },
  ])(
    "isolates a failed Policy query from other queries in the same range ($count reads)",
    async ({ count, successful }) => {
      const outcomes: string[] = [];

      const probe = definePolicy(
        schema,
        { appliesTo: ["book"], name: "probe" },
        async ({ reads, resourceId }) => {
          if (resourceId === first) {
            const overlapping = { from: monday, to: monday.add({ hours: 20 }) };

            const results = await Promise.allSettled(
              [...ids.slice(0, count - 1), "not-a-uuid"].map(
                async (id) =>
                  await reads.listBookings({ overlapping, resourceId: id })
              )
            );

            outcomes.push(...results.map((result) => result.status));
          }

          return null;
        },
        () => null
      );

      const app = createScheduler({
        adapter: grouped(),
        policies: [probe],
        schema,
      });

      unwrap(await app.findSlots({ ...day, resourceIds: [first, second] }));

      expect(outcomes).toStrictEqual(
        ids
          .slice(0, count)
          .map((_, i) => (i < successful ? "fulfilled" : "rejected"))
      );
    }
  );

  it("fails only the search whose read fails, with the driver's error, even after an early match", async () => {
    const resourceIds = [...ids, "not-a-uuid"];

    for (const adapter of [grouped(), ungrouped()]) {
      const app = createScheduler({ adapter, policies, schema });

      const [failed, first_, healthy] = await Promise.all([
        app.findSlots({ ...day, resourceIds }),
        app.findFirstSlot({ ...day, resourceIds }),
        app.findSlots({ ...day, resourceIds: ids }),
      ]);

      for (const result of [failed, first_]) {
        assert(!result.ok, "expected a failure");

        assert(result.error._tag === "AdapterError", "expected AdapterError");

        expect(result.error.cause).toMatchObject({ cause: { code: "22P02" } });
        expect(String(result.error.cause)).toMatch(
          /^Error: drizzleAdapter: (?:listBookings|listRecords) failed$/u
        );
      }

      expect(unwrap(healthy)).not.toHaveLength(0);
    }
  });

  it("leaves nothing behind when a search is interrupted", async () => {
    const input = { ...day, resourceIds: ids };

    const adapter = grouped();

    class Interrupted extends Scheduler<
      Interrupted,
      typeof schema,
      TxOf<typeof adapter>
    >()("test/Interrupted") {}

    const slots = await Effect.gen(function* run() {
      const app = yield* Interrupted;

      // Interrupted both while its lists wait for the query and while the query runs.
      for (const turns of [0, 1, 2]) {
        const fiber = yield* Effect.forkChild(app.findSlots(input), {
          startImmediately: true,
        });

        for (let i = 0; i < turns; i += 1) {
          yield* Effect.promise(async () => {
            await setImmediate();
          });
        }

        yield* Fiber.interrupt(fiber);
      }

      return yield* app.findSlots(input);
    }).pipe(
      Effect.provide(Interrupted.layer({ adapter, schema })),
      Effect.runPromise
    );

    const app = createScheduler({ adapter: ungrouped(), policies: [], schema });

    expect(slots).toStrictEqual(unwrap(await app.findSlots(input)));
    await expect.poll(() => pool.idleCount).toBe(pool.totalCount);
  });

  it.each([
    { idType: column.text(), resourceIds: ["a", "A", "it's", "a "] },
    { idType: column.integer(), resourceIds: [3, 1, 2, -1] },
  ])("matches $idType.kind ids", async ({ idType, resourceIds }) => {
    const plain = defineSchema({
      names: { tables: { booking: `booking_${idType.kind}` } },
      plugins: [],
      resource: { idType },
    });

    const other = await testDatabase(url ?? "", {
      booking: bookingTable(plain),
    });

    try {
      const app = createScheduler({
        adapter: drizzleAdapter(other.db),
        policies: [],
        schema: plain,
      });

      // Each Resource is booked from midnight for as many hours as its position, so only later starts are free.
      for (const [i, resourceId] of resourceIds.entries()) {
        unwrap(
          await app.book({
            end: day.from.add({ hours: i + 1 }),
            resourceId,
            start: day.from,
          })
        );
      }

      const slots = unwrap(
        await app.findSlots({ ...day, resourceIds, timezone: "UTC" })
      );

      expect(
        resourceIds.map(
          (id) => slots.find((s) => s.resourceId === id)?.start.hour
        )
      ).toStrictEqual([1, 2, 3, 4]);
    } finally {
      await other.drop();
    }
  });
});
