---
"@fastijs/scheduler": patch
---

Fixed: `expandRules` threw a `RangeError` when `from` and `to` were in different calendars, such as an ISO start and a Gregorian end. It now counts the days between them whatever their calendars, and the windows stay in `from`'s calendar.
