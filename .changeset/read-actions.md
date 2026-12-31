---
"@fastijs/scheduler": minor
---

Read stored records through the scheduler, in both forms: `getBooking({ id })`, `listBookings({ resourceId, from, to })` and, with `blocks()`, `blocks.get({ id })`. They return the same records as the write Actions, with your Developer Fields and logical Statuses. A missing one is `BookingNotFound` or `BlockNotFound`. `listBookings` returns every Booking overlapping `[from, to)` on one Resource, `cancelled` ones too, by start and then id. It has no row limit, so pass a calendar-sized range. These reads don't authorize access: check the caller first. **A Plugin can no longer be named `getBooking` or `listBookings`**: `defineSchema` throws, so rename yours. See [Actions](https://github.com/duarteplesteves/fasti/blob/main/docs/guides/actions.md#getbooking).
