---
"@fastijs/scheduler": patch
---

Fixed: `findSlots`, `findFirstSlot` and the Core's `findFreeSlots` could go over the limit of 10,000 Grid times. The limit was checked against an estimate from the search's span, but the Grid restarts at each midnight, so a range that starts late in a day can have more. With many Resources, `findFirstSlot` could do up to twice the allowed work. Such a search is now refused with `InvalidParams`, before any read.
