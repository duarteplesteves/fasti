---
"@fastijs/scheduler": minor
---

A Policy can judge the Booking's own Developer Fields, such as which customer or service it is for: `definePolicy(schema, { name, appliesTo: ["book", "reschedule"], requiresFields: ["customerId"] }, load, check)`, in the plain and the Effect form. `load` and `check` get those fields, and only those, as `fields`, with the values the write would store. `findSlots` and `findFirstSlot` then need them too, as a type error when missing: `findSlots({ ...search, fields: { customerId } })`, so a search hides exactly the slots `book` would refuse for that customer. With `excludeBookingId` they come from the Booking, and `fields` is an optional patch. A missing or wrongly typed value is `InvalidParams` before any database call. Nothing changes for Policies without `requiresFields`. See [Using the Booking's own fields](https://github.com/duarteplesteves/fasti/blob/main/docs/guides/policies.md#using-the-bookings-own-fields).
