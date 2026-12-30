---
"@fastijs/scheduler": minor
---

`findSlots` can search several Resources in one call: `findSlots({ ...search, resourceIds: ["room-1", "room-2"] })`, for an "any available" calendar. You get one flat list by start, each slot with its `resourceId`; a tie goes to the Resource listed first. Pass exactly one of `resourceId` and `resourceIds`: both, neither, or an id of the wrong type is a type error, and `InvalidParams` at runtime before any database call. The 10,000 Grid-time limit is shared across the Resources, and going over is `InvalidParams` at `resourceIds`. If one Resource fails, the whole search does. `FindSlotsParams` is now a union type, not an interface: if you extend it with `interface`, use a type alias with `&` instead, and don't use a plain `Omit` or `Pick` on it, which merges the two forms. See [On several Resources](https://github.com/duarteplesteves/fasti/blob/main/docs/guides/actions.md#on-several-resources).
