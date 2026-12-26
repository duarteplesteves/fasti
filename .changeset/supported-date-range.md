---
"@fastijs/scheduler": patch
---

Fixed: `findSlots`, `findFirstSlot` and the Core's `findFreeSlots` could offer a slot ending after year 9999, which `book` then refused. Such a search is now `InvalidParams` at `duration`, naming the start, before any read. `blocks.list` now refuses a `from` or `to` outside the years 0001–9999, as the other Actions do.
