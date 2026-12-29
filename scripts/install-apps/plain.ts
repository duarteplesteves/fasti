import assert from "node:assert/strict";

import { column, createScheduler, defineSchema } from "@fastijs/scheduler";
import { memoryAdapter } from "@fastijs/scheduler/memory";

const scheduler = createScheduler({
  adapter: memoryAdapter(),
  schema: defineSchema({ resource: { idType: column.text() } }),
});

const result = await scheduler.book({
  end: Temporal.Instant.from("2030-01-01T11:00Z"),
  resourceId: "room",
  start: Temporal.Instant.from("2030-01-01T10:00Z"),
});

assert.ok(result.ok);
