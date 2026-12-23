---
"@fastijs/scheduler": minor
---

Releasing the Effect form's Scheduler Layer now waits for every write still running on it, its after-commit Hooks included, before it releases the services your Hooks and Policies acquired. A write whose caller was interrupted could until now find its Mailer or database closed under it. After `runtime.dispose()`, or once a program with `Effect.provide` returns, no write is still using the database. There is nothing to configure, and interrupting an Action still returns at once. See [Shutdown](https://github.com/duarteplesteves/fasti/blob/main/docs/guides/effect.md#shutdown).

**Behaviour change:** a Layer provided per request now holds that request until its writes settle, even after an `Effect.timeout` on the Action, and a Hook that never settles holds shutdown open. Provide the Layer at application scope, and set timeouts on what your Hooks call. A write started once the release has begun dies before it takes the Resource Lock and saves nothing, so a scheduler returned out of `Effect.provide(AppScheduler, live)` no longer writes: use `ManagedRuntime.make(live)`. See [Migrating](https://github.com/duarteplesteves/fasti/blob/main/docs/guides/migrating.md#from-09).
