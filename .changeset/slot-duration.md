---
"@fastijs/scheduler": minor
---

`duration` in `findSlots`, `findFirstSlot` and the Core's `findFreeSlots` can now be a function that chooses the length for each start: `duration: (start) => (start.dayOfWeek === 1 ? 60 : 30)`. `start` is a `Temporal.ZonedDateTime` in the search's `timezone`. The function must be pure and synchronous, since every length is chosen before anything is read. A start whose length doesn't fit has no slot, and a bad value is `InvalidParams` naming the start. A number works as before. The new `SlotDuration` type is exported from `@fastijs/scheduler` and `@fastijs/scheduler/core`.

**Type change:** code that reads `FindSlotsParams["duration"]`, `FindFirstSlotParams["duration"]` or `FindFreeSlotsParams["duration"]` as a `number` stops compiling, because it can now be a function. Type your own value as `number`, or narrow it first.
