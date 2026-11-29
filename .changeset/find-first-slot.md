---
"@fastijs/scheduler": minor
---

New `findFirstSlot` Action: `scheduler.findFirstSlot({ resourceIds, from, to, duration, interval, timezone })` returns the earliest free Slot across the listed Resources, or `null` when none has one. A tie goes to the Resource listed first. Each Resource is judged as `findSlots` judges it, and the 10,000 Grid-time budget is summed across Resources.

`findFirstSlot` is now a reserved scheduler key: a Plugin named `findFirstSlot` is refused by `defineSchema`.
