---
"@fastijs/scheduler": patch
---

Fixed: on Drizzle SQLite and the memory Adapter, a `column.uuid()` Resource id in another letter case named a different Resource, so one Resource could be double-booked. UUID Resource ids now ignore letter case there too, as on Postgres. Stored ids aren't rewritten, and `text` ids stay case-sensitive.

**Drizzle SQLite with UUID Resource ids:** generate a migration after upgrading. It replaces fasti's Resource indexes with ones that ignore case, named `<table>_resource_nocase_start_idx` and `<table>_resource_nocase_idx`. Until you apply it, lookups are correct but scan the whole table. First check for Resources whose ids differ only in case. With foreign keys on, deleting a Resource now scans the tables that reference it. See [Upgrading a database with UUID Resource ids](https://github.com/duarteplesteves/fasti/blob/main/docs/guides/databases.md#upgrading-a-database-with-uuid-resource-ids).

The conformance suite checks this for UUID schemas, so a custom Adapter that compares UUID Resource ids exactly now fails it.
