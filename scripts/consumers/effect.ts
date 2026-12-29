import assert from "node:assert/strict";

import { column, defineSchema } from "@fastijs/scheduler";
import { Scheduler } from "@fastijs/scheduler/effect";
import type { TxOf } from "@fastijs/scheduler/effect";
import { memoryAdapter } from "@fastijs/scheduler/memory";
import { Effect } from "effect";

const adapter = memoryAdapter();
const schema = defineSchema({ resource: { idType: column.text() } });

class AppScheduler extends Scheduler<
  AppScheduler,
  typeof schema,
  TxOf<typeof adapter>
>()("consumer/AppScheduler") {}

const slot = {
  end: Temporal.Instant.from("2030-01-01T11:00Z"),
  resourceId: "room",
  start: Temporal.Instant.from("2030-01-01T10:00Z"),
};

const program = Effect.gen(function* bookTwice() {
  const scheduler = yield* AppScheduler;

  const first = yield* scheduler.book({
    ...slot,
    also: () => Effect.succeed("hello"),
  });

  const conflicts = yield* scheduler.book(slot).pipe(
    Effect.map(() => assert.fail("expected a SlotConflict")),
    Effect.catchTag("SlotConflict", (error) => Effect.succeed(error.conflicts))
  );

  return { conflicts, first };
});

const { conflicts, first } = await Effect.runPromise(
  program.pipe(Effect.provide(AppScheduler.layer({ adapter, schema })))
);

const also: string = first.also;
assert.equal(also, "hello");
assert.equal(conflicts.length, 1);
assert.equal(conflicts[0]?.id, first.id);
