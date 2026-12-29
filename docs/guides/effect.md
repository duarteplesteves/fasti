# Effect

The same Actions, with the same params, values and errors, as Effects. Declare your own service class and provide its `layer`:

```typescript
import { Scheduler } from "@fastijs/scheduler/effect";
import type { TxOf } from "@fastijs/scheduler/effect";
import { Effect } from "effect";

const adapter = drizzleAdapter(db);

class AppScheduler extends Scheduler<AppScheduler, typeof schema, TxOf<typeof adapter>>()(
  "app/Scheduler"
) {}

const program = Effect.gen(function* bookOne() {
  const scheduler = yield* AppScheduler;

  return yield* scheduler
    .book({ resourceId: "room-1", start, end, fields: { customerName: "Ada" } })
    .pipe(Effect.catchTag("SlotConflict", (error) => Effect.succeed(error.conflicts)));
});

await Effect.runPromise(program.pipe(Effect.provide(AppScheduler.layer({ adapter, schema }))));
```

Expected failures go to the error channel, tagged for `Effect.catchTag`. A bug in fasti dies.

An `AdapterError` has the same `reason` as in the plain form, so you can tell [a Resource Lock timeout](./actions.md#when-the-resource-lock-times-out) from other database failures:

```typescript
const adapter = drizzleAdapter(db, { resourceLockTimeoutMs: 2000 }); // or prismaAdapter

const booked = scheduler.book(params).pipe(
  Effect.catchTag("AdapterError", (error) =>
    error.reason === "ResourceLockTimeout" ? Effect.fail(new LockTimedOut()) : Effect.fail(error)
  ),
);
```

`LockTimedOut` is your own error. fasti doesn't retry a lock timeout, and `book` isn't idempotent, so think before adding `Effect.retry`.

## Install

Declare Effect in the package that imports it. In a monorepo, that is the app's own `package.json`, not only the root's:

```bash
npm install @fastijs/scheduler effect@^4.1
```

`effect` is a peer dependency of fasti, so fasti uses your app's version. Other packages in the workspace can use another one.

If `yield*` on an Action gives `Type 'never' must have a '[Symbol.iterator]()' method`, or a type error names `[NodeInspectSymbol]`, your app and fasti resolve different versions of Effect. `skipLibCheck` doesn't help. Check that the app declares `effect@^4.1` itself, then reinstall.

## Type parameters

`Scheduler<Self, Schema, Tx, Policies>()(key)`:

- **`Tx`** is your Adapter's transaction handle, the `tx` an `also` gets. Leave it out if you don't use one.
- **`Policies`** is your [Policies](./policies.md) tuple. Leave it out for none.

```typescript
const policies = [notice(schema, { appliesTo: ["book"], minimum: 120 })] as const;

class StrictScheduler extends Scheduler<
  StrictScheduler,
  typeof schema,
  TxOf<typeof adapter>,
  typeof policies
>()("app/StrictScheduler") {}

const StrictLive = StrictScheduler.layer({ adapter, policies, schema });
```

## `also`

`also` returns an Effect. It may require your own services, which join the Action's requirements, and its `now` comes from Effect's `Clock`, so `TestClock` controls it. `Effect.fail` vetoes:

```typescript
const paid = Effect.gen(function* bookPaid() {
  const scheduler = yield* AppScheduler;

  return yield* scheduler.book({
    resourceId: "room-1",
    start,
    end,
    fields: { customerName: "Ada" },
    also: ({ booking, tx }) =>
      Effect.gen(function* spend() {
        const spent = yield* Effect.promise(() => spendCredit(tx, booking.id));

        return spent ? "paid" : yield* Effect.fail("no credits left" as const);
      }),
  });
});
// Fails with { _tag: "Vetoed", reason: "no credits left" } when the pack is empty.
```

A defect in `also` rolls everything back too, but stays a defect: `catchTag("Vetoed", …)` doesn't see it. On Postgres, a deadlock or serialization failure reruns the whole `also`, [up to 3 attempts](./also.md#what-to-watch-for), so write only through `tx`, and send emails from an after-commit Hook.

[`examples/basic/credits.ts`](../../examples/basic/credits.ts) runs all of this on Postgres: a credit and a history row saved with the Booking through an injected service, a late veto, a defect, a retry, and [an email that fails after the commit](../../examples/basic/README.md#credits-and-history-in-one-transaction).

## Hooks and Policies with your services

`defineHook` and `definePolicy` from `@fastijs/scheduler/effect` take a handler, or a Policy's `load`, that returns an Effect. Pass it directly, or an Effect that obtains stable services and returns it. `layer` runs that outer Effect once per build, so its services and failures become the Layer's; the handler runs on the call's fiber, with its Clock, span and log annotations, and no nested runtime:

```typescript
import { Effect, Layer } from "effect";
import { Scheduler, defineHook, definePolicy } from "@fastijs/scheduler/effect";

const creditLimit = definePolicy(
  schema,
  { name: "creditLimit", appliesTo: ["book"] },
  Effect.gen(function* () {
    const credits = yield* Credits;
    return ({ resourceId }) => credits.remaining(resourceId);
  }),
  (_candidate, left) => (left > 0 ? null : { left }),
);

const confirm = defineHook(
  schema,
  adapter,
  { when: "afterCommit", appliesTo: ["book"] },
  Effect.gen(function* () {
    const mailer = yield* Mailer;
    return ({ booking }) => mailer.send(booking.id);
  }),
);

const policies = [creditLimit] as const;

class AppScheduler extends Scheduler<AppScheduler, typeof schema, TxOf<typeof adapter>, typeof policies>()(
  "app/Scheduler"
) {}

// Layer<AppScheduler, never, Credits | Mailer>: leaving either unprovided is a type error.
const live = AppScheduler.layer({ adapter, schema, policies, hooks: [confirm] });
```

A `load` that depends on the customer or service being booked names those Developer Fields in [`requiresFields`](./policies.md#using-the-bookings-own-fields), and both `load` and `check` get their values:

```typescript
const customerCredit = definePolicy(
  schema,
  { name: "customerCredit", appliesTo: ["book"], requiresFields: ["customerId"] },
  Effect.gen(function* () {
    const credits = yield* Credits;
    return ({ fields }) => credits.remaining(fields.customerId);
  }),
  (_candidate, left) => (left > 0 ? null : { left }),
);

// scheduler.findSlots({ ...search, fields: { customerId } })
```

A failure of `creditLimit`'s `load` other than `AdapterError` fails `book` as `PolicyLoadError`, never a refusal: see [Effect-native Policies](./policies.md#effect-native-policies) and [Effect-native Hooks](./hooks.md#effect-native-hooks).

## Diagnostics

Write Actions log [the same events as `onDiagnostic`](./actions.md#diagnostics) through your own `Logger`, with your annotations, span and Clock. There is nothing to pass or register:

| Message                                | Level | `fasti.phase`      |
| -------------------------------------- | ----- | ------------------ |
| `fasti: transaction entered`           | Debug | `transactionEntry` |
| `fasti: transaction completed`         | Debug | `transaction`      |
| `fasti: an after-commit Hook failed`   | Error | `afterCommit`      |

Each field is an annotation: `action`, then `fasti.phase`, `fasti.outcome`, `fasti.durationMs` and so on. The Debug ones are filtered out until you lower the level:

```typescript
import { Layer, References } from "effect";

const live = Layer.merge(
  AppScheduler.layer({ adapter, schema }),
  Layer.succeed(References.MinimumLogLevel, "Debug"),
);
```

fasti logs no cause: an error may hold your provider's data. To log its details, catch it in the Hook and choose what is safe. What your own `also` and Hooks log is also annotated with `action`.

After an [interrupt](#interruption), the write still reports how it really ended, possibly after the request's logger has closed.

## Interruption

Interrupting the fiber doesn't cancel a unit of work already running in the Adapter: it finishes, then commits or rolls back. After a commit, its after-commit [Hooks](./hooks.md) run in the background, and [releasing the Layer](#shutdown) waits for them.

## Shutdown

A write may outlive the request that started it, but not the Scheduler Layer it runs on. Releasing the Layer:

1. refuses new writes: one started from then on dies, before it takes the Resource Lock. That includes a write an after-commit Hook makes;
2. waits for every write already running to commit or roll back, and for its after-commit Hooks. That includes a write that already failed on [Prisma's transaction deadline](./databases.md#when-prismas-transaction-times-out) while its Policy, `also` or Hook was still running: the Action fails at the deadline, but the Layer waits for that code to settle;
3. releases what your Hooks and Policies acquired, and the Layers you provided to them.

There is nothing to call or configure. The wait covers writes only: finish your own reads and other queries before you disconnect the database.

### A server

Build the Layer once, for the life of the application, and dispose of it after the last request:

```typescript
import { Layer, ManagedRuntime } from "effect";

const runtime = ManagedRuntime.make(
  AppScheduler.layer({ adapter, schema, hooks: [confirm] }).pipe(Layer.provide(MailerLive))
);

// In a request handler:
await runtime.runPromise(AppScheduler.use((scheduler) => scheduler.book(params)));

async function shutdown() {
  await server.close(); // Yours: stop accepting requests, and finish the active ones.
  await runtime.dispose(); // Every write has settled, and the Mailer is released.
  await pool.end();
}
```

Provide what a Hook uses to the Scheduler's Layer, as `MailerLive` is here. A resource released on its own, such as one in a sibling Layer or a request's Scope, isn't kept open for the writes.

### A one-shot command

`Effect.provide` releases the Layer before the program returns, so disconnect after it:

```typescript
try {
  await Effect.runPromise(program.pipe(Effect.provide(AppScheduler.layer({ adapter, schema }))));
} finally {
  await pool.end();
}
```

For the same reason, a Layer provided per request makes that request wait for its writes, even after an `Effect.timeout` on the Action. If writes should outlive a request, provide the Layer at application scope.

### Work that never finishes

The wait has no time limit: a Hook that never settles holds shutdown open, even after its transaction timed out. Set timeouts on your database and on the services your Hooks call, and let your host kill the process at its own deadline. Don't await the release of the Layer from inside a Hook: each would wait for the other.

Waiting isn't durability: a crash or a kill still loses after-commit Hooks. See [When it must never be lost](./hooks.md#when-it-must-never-be-lost).

The plain form has no Layer: await your Action promises before you disconnect.

## Writing Plugins

`definePlugin` from `@fastijs/scheduler/effect` is the native form: see [Plugins in Effect](./plugins.md#in-effect).
