---
"@fastijs/scheduler": minor
---

New prebuilt `buffer` Policy: `buffer(schema, { minimum, appliesTo })` refuses a Booking closer than `minimum` minutes to a blocking Booking on the same Resource, on either side. The Booking being moved never counts against itself, and `findSlots` hides the slots that break it.
