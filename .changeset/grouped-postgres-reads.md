---
"@fastijs/scheduler": patch
---

On the Drizzle Postgres Adapter, `findSlots({ resourceIds })` and `findFirstSlot` make fewer queries over four or more Resources, and are faster for a staff calendar under load. What they return is unchanged.
