---
"@fastijs/scheduler": patch
---

`findFirstSlot` now searches at most eight Resources at a time. It used to search all of them at once, so one call over many Resources could use up the database's connection pool. It still searches every Resource, and a tie still goes to the one listed first.
