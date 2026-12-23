---
"@fastijs/scheduler": minor
---

**Breaking:** `defineHook` and `definePolicy` take the definition first, then their functions as arguments, in the order they run: `defineHook(schema, adapter, { when, appliesTo }, run)`, `definePolicy(schema, { name, appliesTo }, check)` and `definePolicy(schema, { name, appliesTo }, load, check)`. Behaviour and the returned values don't change. A plain Hook or `load` that returns an Effect, and a `check` that returns a Promise or an Effect, are now type errors. See [Migrating](https://github.com/duarteplesteves/fasti/blob/main/docs/guides/migrating.md#from-09).

`@fastijs/scheduler/effect` adds Effect-native `defineHook` and `definePolicy`. Their handler, or `load`, returns an Effect; pass it directly, or an Effect that obtains your services and returns it. `Scheduler.layer` builds each once, so the Layer carries their services and setup failures, and a missing service is a type error. Handlers run with the caller's Clock, span and log annotations, with no nested runtime. A native `load` failing with its own error fails the Action as a named `PolicyLoadError`, never a refusal, even under `relax`.

An after-commit Hook that interrupts itself is now logged and the next Hook runs; the Action used to fail although the Booking was saved.
