---
"@fastijs/scheduler": patch
---

On the Drizzle Postgres Adapter, `findSlots({ resourceIds })` and `findFirstSlot` make fewer queries over four or more Resources, and are faster for a staff calendar under load. The slots they return are unchanged. Resources read together also fail together: a Policy `load` that catches its own failed read no longer saves the search.
