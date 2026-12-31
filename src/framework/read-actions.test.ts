import { describe, expect, it } from "vitest";

import { defineAdapter } from "../adapter/contract.js";
import {
  blocks,
  createScheduler,
  defineHook,
  definePolicy,
  defineSchema,
} from "../index.js";
import { memoryAdapter } from "../memory/index.js";
import { refuse } from "../test-utils/refuse.js";
import { unwrap } from "../test-utils/results.js";

const schema = defineSchema({ plugins: [blocks({ fields: {} })] });

const slot = {
  end: Temporal.Instant.from("2030-06-03T10:00:00Z"),
  resourceId: "room-a",
  start: Temporal.Instant.from("2030-06-03T09:00:00Z"),
};

describe("getBooking, listBookings and blocks.get", () => {
  it("only read: no Resource Lock, Policy, Hook or diagnostic", async () => {
    const adapter = memoryAdapter();
    const seed = createScheduler({ adapter, schema });
    const booking = unwrap(await seed.book(slot));

    const block = unwrap(
      await seed.blocks.create({ ...slot, resourceId: "room-b" })
    );

    const seen: string[] = [];

    const scheduler = createScheduler({
      adapter: defineAdapter<undefined, "records">((s) => ({
        ...adapter(s),
        withResourceLock: refuse,
      })),
      hooks: (["inTransaction", "afterCommit"] as const).map((when) =>
        defineHook(schema, adapter, { appliesTo: "*", when }, () => {
          seen.push(when);
        })
      ),
      onDiagnostic: ({ phase }) => {
        seen.push(phase);
      },
      policies: [
        definePolicy(
          schema,
          { appliesTo: ["book", "reschedule", "cancel"], name: "spy" },
          () => {
            seen.push("policy");

            return null;
          }
        ),
      ],
      schema,
    });

    const { end: to, resourceId, start: from } = slot;

    expect(
      unwrap(await scheduler.getBooking({ id: booking.id }))
    ).toStrictEqual(booking);
    expect(
      unwrap(await scheduler.listBookings({ from, resourceId, to }))
    ).toStrictEqual([booking]);
    expect(unwrap(await scheduler.blocks.get({ id: block.id }))).toStrictEqual(
      block
    );
    expect(seen).toStrictEqual([]);
  });
});
