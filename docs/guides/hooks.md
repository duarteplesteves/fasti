# Hooks

[`also`](./also.md) runs at one call site. A Hook is registered once and runs on every write it applies to, wherever it's called from: a confirmation email for every new Booking, an audit row for every change ([ADR 017](../adr/017-hooks-observe-write-actions.md)). Put side effects in Hooks, so a new call site can't forget them.

A Hook only observes: it can't change an Action's params, value or errors, or refuse one. To refuse, use a [Policy](./policies.md) or `also`.

|                     | `inTransaction`                      | `afterCommit`                       |
| ------------------- | ------------------------------------ | ----------------------------------- |
| Good for            | Audit rows, outbox rows              | Emails, webhooks, cache busting     |
| Gets `tx`           | Yes                                  | No: the transaction is gone         |
| Runs                | Maybe more than once, on a retry     | Once, after the final commit        |
| If it throws        | The whole write rolls back           | It's reported; the write stays saved |
| The Action waits    | Yes, holding the Resource Lock       | Yes, with the lock released         |

## In the transaction

```typescript
import { createScheduler, defineHook } from "@fastijs/scheduler";

const adapter = drizzleAdapter(db);

// Every change to a Booking leaves a row in an audit table of your own.
const audit = defineHook(
  schema,
  adapter,
  { when: "inTransaction", appliesTo: ["book", "reschedule", "cancel"] },
  async ({ action, booking, now, tx }) => {
    await tx.insert(auditLog).values({
      action,
      at: new Date(now.epochMilliseconds),
      bookingId: booking.id,
    });
  },
);
```

- It runs on the Action's `tx`, after `also`, under the Resource Lock: a slow one delays every other write to that Resource.
- A throw rolls the whole write back (fasti's, `also`'s, and the Hooks' before it), and the Action rejects with what was thrown (a defect in the Effect form).
- Like `also`, it may run more than once, so write only through `tx`.

## After the commit

```typescript
const confirm = defineHook(
  schema,
  adapter,
  { when: "afterCommit", appliesTo: ["book"] },
  async ({ booking }) => {
    await sendConfirmation(booking);
  },
);

const scheduler = createScheduler({ adapter, hooks: [audit, confirm], schema });
```

- A failure never changes the result: the write is already saved. It's reported once, and the next Hook still runs: to your [`onDiagnostic`](./actions.md#diagnostics) if you set one, else as an error on the console, or [your own `Logger`](./effect.md#diagnostics) in the Effect form.
- The report says which Action it was and the kind of failure, never the error itself, which may hold your provider's data. To keep the details, catch the error in the Hook and log what is safe.
- The Action waits for it, so a slow email provider slows `book`. In return, on a serverless platform it has finished before you respond, and a test knows when it's done.

### When it must never be lost

An after-commit Hook isn't retried. If the process dies between the commit and the Hook, the email is never sent, though the Booking is saved. Instead, insert an outbox row in the transaction, and send it from a background job:

```typescript
const outbox = defineHook(
  schema,
  adapter,
  { when: "inTransaction", appliesTo: ["book"] },
  async ({ booking, tx }) => {
    await tx.insert(emailOutbox).values({ template: "confirmation", bookingId: booking.id });
  },
);
```

After an interrupt (Effect form), after-commit Hooks run in the background. [Releasing the Layer](./effect.md#shutdown) waits for them, but a crash doesn't, and a serverless platform that freezes the function once it responds loses them.

## `appliesTo`

At least one target, or `"*"`:

| Target                          | Runs on                                                                     |
| ------------------------------- | --------------------------------------------------------------------------- |
| `"book"`, `"reschedule"`, `"cancel"` | that Action                                                       |
| `"availability.set"`, `"blocks.create"`, `"<plugin>.<action>"` | an installed Plugin's write Action           |
| `{ to: "noShow" }`              | every declared Transition into that Status                                  |
| `{ from: "booked", to: "noShow" }` | that one Transition                                                      |
| `"*"`                           | every write Action, Plugins' included, and ones a later schema change adds  |

There is no `"transition"` target: name the edges. Transitions into `cancelled` belong to `"cancel"`. An unknown name, a Plugin that isn't installed, an undeclared Transition or an empty `appliesTo` is a type error, and `defineHook` throws on it.

The handler gets what that Action's [`also` gets](./also.md#what-it-gets), plus `action`. Narrow on `action` when a Hook has several targets:

```typescript
const log = defineHook(
  schema,
  adapter,
  { when: "afterCommit", appliesTo: ["book", "reschedule"] },
  (event) => {
    if (event.action === "reschedule") {
      console.log(`moved from ${event.previous.start} to ${event.booking.start}`);
    } else {
      console.log(`booked at ${event.booking.start}`);
    }
  },
);
```

A Transition's event has `action: "transition"`.

## Order

`also` → in-transaction Hooks → commit → after-commit Hooks.

- Within each kind, Plugins' Hooks run first, in Plugin order, then yours, in `hooks` order. Each in-transaction Hook sees the earlier ones' writes on `tx`.
- A Hook runs only when something was saved: never on a veto, a typed failure such as `SlotConflict`, or a repeat `cancel`. A `blocks.update` that changes nothing still runs them. Reads run no Hooks.
- When the database client ends the transaction on a deadline of its own, as [Prisma's does](./databases.md#when-prismas-transaction-times-out), no further Hook starts, in the transaction or after it. One already running isn't stopped: it runs until it settles, and its result is ignored.
- Hooks run whether or not the call passed `also`, and add nothing to the Action's value or types.

## The `adapter` argument

`defineHook` takes the Adapter only to type `tx`; it never calls it. An in-transaction Hook fits only a scheduler over an Adapter with the same `tx`; an after-commit one fits any.

In the Effect form, pass `hooks` to `layer`: `AppScheduler.layer({ adapter, hooks: [audit, confirm], schema })`. It takes these plain Hooks, and Effect-native ones.

## Effect-native Hooks

`defineHook` from `@fastijs/scheduler/effect` takes the same first three arguments. Its handler returns an Effect, so it can use your services without `runPromise`. Pass the handler directly, or an Effect that obtains stable services and returns it:

```typescript
import { Effect } from "effect";
import { defineHook } from "@fastijs/scheduler/effect";

const confirm = defineHook(
  schema,
  adapter,
  { when: "afterCommit", appliesTo: ["book"] },
  Effect.gen(function* () {
    const mailer = yield* Mailer;
    return ({ booking }) => mailer.send(booking.id);
  }),
);

const logged = defineHook(
  schema,
  adapter,
  { when: "afterCommit", appliesTo: ["book"] },
  ({ booking }) => Effect.log(booking.id),
);
```

- `layer` runs the outer Effect once per build, with the Layer's services. Its requirements and failures become the Layer's: `AppScheduler.layer({ …, hooks: [confirm] })` is a `Layer<AppScheduler, never, Mailer>`, so a missing `Mailer` is a type error where you provide it. A scoped setup is released with the Layer, [once every running write and its Hooks have finished](./effect.md#shutdown).
- The handler runs on the write's fiber: it sees the caller's Clock, span and log annotations. It can't require a service: obtain services in the outer Effect.
- In the transaction, the handler can't fail (handle your expected failures); a defect or a throw rolls the write back. After the commit, a typed failure, a defect or an interrupt is logged, and the next Hook still runs.
- `createScheduler` takes plain Hooks only.
