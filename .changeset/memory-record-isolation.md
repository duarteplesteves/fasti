---
"@fastijs/scheduler": patch
---

Fixed: on the memory Adapter, changing a value you had passed in or read back could change the stored one, even after a veto rolled the write back. For example, editing a rule in the `previous` that `availability.set` gives `also` changed the stored rule. Values are now copied on the way in and out, as a database does.
