# ADR 017: Hooks Observe Write Actions, Inside the Transaction or After the Commit

**Status:** Accepted

**Date:** 2026-11-19

## Context

Some code must run on every write, whatever the call site: a confirmation email for every new Booking, a calendar event for every move, an audit row for every change. `also` (ADR 015) runs per call, so each call site would have to remember it, and it runs before the commit, so an email sent from it can describe a Booking that a failed or retried commit never saved. Code written after `await scheduler.book(…)` already runs after the commit, but only at that one call site.

Options considered:

1. **A per-call `afterCommit` param** next to `also`. It does what the code after the `await` already does, and still has to be repeated at every call site.
2. **An onion pipeline** (`wrap(action, next)`, as in files-sdk). A wrapper could change params, skip `next` or replace the result, and so get around the Invariants, `relax`, or the order in which the Resource Lock is taken.
3. **Hooks registered once on the instance that observe write Actions**, inside the transaction or after the commit.

## Decision

We choose option 3.

- **Shape.** `defineHook(schema, { when, appliesTo, run })`, passed as `hooks` on `createScheduler` and `Scheduler.layer`. `hooks` is optional. `run` is a plain function returning `void | Promise<void>` in both forms, as a Policy's `load` and `check` are (ADR 014).
- **Observers only.** A Hook never changes an Action's params, value or errors, and can't Veto. A refusal belongs in a Policy or in `also`. Hooks add nothing to the `Scheduler` types.
- **What a Hook listens to.** `appliesTo` takes write Action names (`"book"`, `"reschedule"`, `"cancel"`, `"availability.set"`, `"blocks.create"`, …) and Transition edges, as a Policy's does, or `"*"` for every write Action. Unlike Policies, which ban a wildcard (ADR 014), Hooks allow one: a Policy applied by surprise refuses Bookings, while an audit log applied by surprise to a new edge is what the developer wants. Reads run no Hooks.
- **Context.** `run` gets what `also` gets for that Action (ADR 015), plus `action`, narrowed by `appliesTo`. After-commit Hooks get no `tx`.
- **Order.** `also` → in-transaction Hooks → commit → after-commit Hooks. Hooks from Plugins run first, in Plugin order, then the app's own, in array order. Each in-transaction Hook sees the earlier ones' writes on the same `tx`. Hooks have no names, and nothing guards against two Hooks doing the same thing.
- **`when: "inTransaction"`.** A throw rolls back the whole unit (fasti's write, `also` and earlier Hooks) and rejects the promise (a defect in the Effect form), like a throw in `also`. When the Adapter retries a unit, the Hook runs again, so it writes only through `tx`.
- **`when: "afterCommit"`.** It runs once, after the final commit, and is awaited before the Action returns. A failure is logged through Effect's logger and never changes the result, because the change is already saved.
- **No Hook runs** when nothing was saved: a Vetoed `also`, a failed check, or a repeat `cancel`.
- **No per-call `afterCommit` param.** Code after the `await` is the per-call form.

## Consequences

- **Positive:** Cross-cutting work is registered once, and Hooks can't weaken any check.
- **Positive:** On serverless platforms, which freeze a function once it responds, after-commit work still runs, and tests know when it has finished.
- **Negative:** Awaited after-commit Hooks add their time to every write's latency. A slow email provider slows `book`.
- **Negative:** After-commit Hooks are best effort. A crash between the commit and the Hook loses it. A Hook that must never be lost writes an outbox row from an in-transaction Hook instead.
- **Negative:** In-transaction Hooks run under the Resource Lock, so a slow one delays every other write to that Resource, as a slow `also` does.

## Amendment (2026-11-20): Hooks as built in checkpoint 9a

- **`defineHook(schema, adapter, { when, appliesTo, run })`.** The `adapter` argument only types an in-transaction Hook's `tx`: it is never called. Without it, `tx` could only be typed by a cast or a type argument the developer writes by hand (ADR 010's amendment rules out the cast). A Hook is typed by its `when`, so an after-commit Hook, which gets no `tx`, fits a scheduler over any Adapter, while an in-transaction one fits only a scheduler over an Adapter with the same `Tx`.
- **An after-commit failure is logged, and the next Hook still runs.** It goes to Effect's logger at error level (`"fasti: an after-commit Hook failed"`, annotated with `action`): the default console logger in the plain form, the caller's own `Logger` in the Effect form. One failing Hook, such as an email provider being down, must not stop an unrelated audit Hook after it. An interrupt isn't a Hook failure, and stops the rest.
- **Hooks are matched per call.** Each saved write filters `hooks` by `appliesTo` against the Action it ran, or the edge it took for a `transition`. Edge Hooks can't be matched ahead of the call, since the edge depends on the stored Status, and the list is small. No behaviour can tell this from matching once in `createScheduler`.

## Amendment (2026-11-24): Hooks outlive an interrupted caller

- **The unit and its after-commit Hooks run on a detached fiber that the caller waits for.** Interrupting the caller stops the wait only, at any point, a running Hook included: the unit still commits or rolls back on its own outcome, and after a commit every Hook runs. Before, the unit committed and its Hooks never ran. This replaces "an interrupt stops the rest" above for an interrupt of the caller.
- **The Hooks keep the caller's services and Logger.** A service scoped to the request may be closed by the time they run.
- **They are still best effort.** Hooks running in the background are lost when the process or a serverless function stops.
- **Rejected:** only documenting the loss, since a timeout is far more common than a crash; and an uninterruptible call, since a timeout would wait for the Hooks, and a Hook that hangs would hang the caller.

## Amendment (2026-12-22): Effect-native Hooks, and the definition before the function (#274)

- **Call shape.** `defineHook(schema, adapter, { when, appliesTo }, run)`: the definition first, then the function. This replaces `{ when, appliesTo, run }` above, in both forms. A clean break before v1: #274 asked to keep plain callers compatible, but the shape now matches `definePolicy`'s (ADR 014), and the returned Hook value is unchanged. A plain `run` that returns an Effect is a type error.
- **An Effect-native form.** `defineHook` from `@fastijs/scheduler/effect` takes a handler returning an Effect, or an Effect that obtains stable services and returns the handler. This replaces "`run` is a plain function in both forms" above. `Scheduler.layer` runs that outer Effect once per build: its requirements and failures become the Layer's, and no handler can leave a service unprovided. The handler runs on the write's fiber, so it sees the caller's Clock, span and log annotations, while the services it captured at build time can't be replaced by the caller's. `createScheduler` refuses native Hooks, by type and at registration.
- **Phase-specific failures.** An in-transaction handler can't fail (`E = never`): a defect or a synchronous throw rolls the write back. An after-commit handler may fail with a typed error. Hook failures never widen an Action's types.
- **A self-interrupt after the commit is logged like a failure.** An after-commit Hook that interrupts itself is logged, and the next Hook runs; the Action succeeds. This replaces "an interrupt stops the rest" for the Hook's own interrupt: it used to fail the Action though the write was saved. A caller's interrupt never reaches the Hooks, which run detached (amendment of 2026-11-24).
- **Rejected:** factories closed over services and built in `Layer.unwrap`, since service types are written by hand; capturing `R` from the handler in `layer`, since the captured context also holds the build-time Clock, span and Scope; a `services` list, since every service is written twice; requirements on every Action call, since a Hook can outlive its caller and a request-scoped service may be closed by then; and a `setup` key, which works but doesn't read like Effect.
- A detached write or Hook could outlive the Layer that owns its services: settled by the amendment of 2026-12-23.

## Amendment (2026-12-23): The Scheduler Layer waits for its writes (#275)

- **A write may outlive its caller, but not the Effect Scheduler that owns it.** Before, releasing the Layer during a detached write released the Hooks' services, and let the host disconnect the database, while the write still used them.
- **Releasing the Layer drains it.** It stops admitting write units, waits for every admitted one, then releases what the Hooks and Policies acquired. A unit is admitted on its own fiber before it takes the Resource Lock, and stays admitted until that fiber exits, so the wait covers the Adapter's retries and the after-commit Hooks. It covers built-in and Plugin writes alike, since all run through `writeUnit`; not reads, nor a Plugin's work outside `lock`. Each Layer build tracks its own.
- **A unit that starts after the release begins dies**, before it takes the Resource Lock. The unlocked read an Action by id makes first isn't part of a unit, and may still run. Using a scheduler past its lifetime is a bug, so no Action gains an error. An after-commit Hook's own write is refused the same way, and logged as that Hook's failure.
- **Interrupting a caller is unchanged** (amendment of 2026-11-24): it stops the wait and neither starts a drain nor ends an admission.
- **The wait is for settlement, not success, and has no limit.** A failed unit doesn't end it early, and a stalled one delays shutdown for as long as it stalls. The host owns the deadline, and disconnecting the database.
- **Still best effort.** A crash or a forced exit loses after-commit work, and a request-scoped service isn't kept open.
- **The plain form is unchanged**: it owns no resources (ADR 010), so its callers await their promises before they disconnect.
- **Negative:** a Layer provided per request now holds that request until its writes settle.
- **Rejected:** a `drain` the host calls, since forgetting it is unsafe and it repeats what Scope does; an opt-in option, since the default would stay unsafe; and forking units into the Scope (`forkScoped`, `FiberSet`), since closing it interrupts them, which loses the Hooks again (#229).

## Amendment (2026-12-23): Write Actions report diagnostics, and a failed Hook's error stays private (#277)

- **A failed after-commit Hook is reported without its error.** The report has the `action` and the kind of failure (`failure`, `defect` or `interrupt`). Before, the whole cause went to the logger, and it could hold a provider's data. This replaces what the amendment of 2026-11-20 logs. A Hook that wants its error logged catches it.
- **One report, in one place.** The Effect form logs it to the caller's `Logger`, as before. The plain form gives it to `onDiagnostic`, from `createScheduler` or the call, and logs it on the console only when there is neither.
- **The same channel reports each transaction**: every entry, then one summary with its times, attempts and outcome. The outcome is read from the Resource Lock's own exit, because work that succeeded may still fail to commit. `writeUnit` reports for built-in and Plugin writes alike.
- **Reports only observe.** They carry no ids, Developer Fields or errors, and a broken handler or Logger can't change the write.
- **Negative:** whoever read the provider's error from the log no longer finds it there.
- **Rejected:** a scheduler-wide handler alone, since one call couldn't pick its own; and `scheduler.withDiagnostics(handler)`, which adds a second scheduler concept and a reserved Plugin name.

## Amendment (2026-12-29): a transaction that times out before its callback (#338)

Prisma's deadline rejects the transaction while its callback still runs. The write used to count as over at that point, so the Layer released the Hooks' services, and then the callback started the next Hook.

- **Three things are now separate.** The caller stops waiting on an interrupt, as before. The Action fails when the Adapter rejects. The admission ends when the callback has stopped too.
- **The failure is delivered at the deadline**, with the Adapter's own error, and once. Waiting for the callback first would let one that hangs hang every caller, which is what the deadline is there to prevent.
- **No stage starts on an ended transaction**: no Plugin's busy time, Policy load or check, Adapter read or write, `also` or in-transaction Hook. The check and the call happen in one synchronous step: Effect can yield between instructions. After-commit Hooks need a commit, so they don't run either.
- **The Layer tracks both fibers.** The detached write delivers the result. The Adapter registers any still-running callback with the same Layer when it starts the fiber, not from inside the callback. Shutdown also drains callbacks started by admitted writes that were still waiting for the lock.
- **A stage already running is left to settle**, and releasing the Layer waits for it. Its result is ignored. A callback that never settles holds shutdown open, as a stalled Hook already did: the host owns that deadline.
- **Rejected: interrupting the callback.** An interrupted fiber leaves at once, but a Promise it was awaiting runs on, so the Layer would release services still in use. Interrupting as well as waiting for the Promises would only work for those fasti makes itself, not for one inside a native handler. For the same reason, a Promise that a native handler abandons itself, for example with `Effect.timeout`, isn't waited for, as before.
- **The plain form** starts no further stage either, but has no Layer to hold open: a failed Action's `also` or Hook may still be running when the app disconnects.
