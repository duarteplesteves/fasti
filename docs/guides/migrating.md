# Migrating

Every release is in the [changelog](../../CHANGELOG.md). This page covers upgrades that need code changes.

## From `0.9`

`defineHook` and `definePolicy` describe the definition first, then take their functions as arguments, in the order they run. Behaviour doesn't change.

```typescript
// 0.9
defineHook(schema, adapter, { when: "afterCommit", appliesTo: ["book"], run: async ({ booking }) => send(booking) });
definePolicy(schema, { name: "maxTwoHours", appliesTo: ["book"], check: ({ start, end }) => tooLong(start, end) });
definePolicy(schema, { name: "maxFourPerDay", appliesTo: ["book"], load: countToday, check: (_c, count) => (count >= 4 ? { count } : null) });

// 0.10
defineHook(schema, adapter, { when: "afterCommit", appliesTo: ["book"] }, async ({ booking }) => send(booking));
definePolicy(schema, { name: "maxTwoHours", appliesTo: ["book"] }, ({ start, end }) => tooLong(start, end));
definePolicy(schema, { name: "maxFourPerDay", appliesTo: ["book"] }, countToday, (_c, count) => (count >= 4 ? { count } : null));
```

- The returned Hook and Policy values are unchanged, and so are `createScheduler`, `notice`, `buffer` and Plugins.
- A plain Hook's handler or Policy's `load` that returns an Effect, and a `check` that returns a Promise, are now type errors. Use the Effect-native forms from `@fastijs/scheduler/effect` for Effects.
- `DefineHookParams` and `DefinePolicyParams` lost their function keys and type parameters: `DefineHookParams<S, A, W>`, `DefinePolicyParams<S, N, T>`.
- In the Effect form, `Scheduler`'s `layer` is generic over its `hooks`, and its Layer carries the services and setup failures of Effect-native definitions. It is still `Layer<Self>` for plain ones.
- An after-commit Hook that interrupts itself is now logged like a failure; the next Hook runs and the Action succeeds. It used to fail the Action, though the write was saved.
- Releasing the Effect form's Layer now waits for the writes still running on it and their after-commit Hooks, and refuses new ones ([Shutdown](./effect.md#shutdown)). It used to release your Hooks' services under them. If you provide the Layer per request, an `Effect.timeout` on an Action still stops at its deadline, but the request then waits for the write. Provide the Layer at application scope to let writes outlive requests.
- A scheduler taken out of its Layer, as in `const scheduler = await Effect.runPromise(Effect.provide(AppScheduler, live))`, can no longer write: every write dies before it takes the Resource Lock, because `Effect.provide` has already released the Layer. Keep the Layer open with `ManagedRuntime.make(live)`.
- A failed after-commit Hook is still logged at error level, but without the error it failed with, which could hold your provider's data. The entry has the `action` and the kind of failure (`fasti.failure`). If you read the error from the log, catch it in the Hook and log what you need. See [Diagnostics](./actions.md#diagnostics).
- A plain write Action takes an optional second argument, so passing one straight to `map`, as in `list.map(scheduler.cancel)`, is now a type error. Write `list.map((params) => scheduler.cancel(params))`.

## From `0.6`

`availability()` and `blocks()` build the same tables, columns and foreign keys as `0.6`, so no database migration is required. Versions after `0.7` add [indexes](./databases.md#indexes), which your migration tool generates; fasti works without them, only slower. The code changes:

- **Opening hours are a Plugin.** Add `plugins: [availability()]` to keep `scheduler.availability`, the `availability` Policy and `relax: ["availability"]`. Without it, everything outside Bookings and busy time is bookable.
- **`block: { fields }` becomes `blocks({ fields })`** in `plugins`. `scheduler.blocks`, `kind: "block"` and the `blocks.*` Hook targets stay.
- **Drizzle:** `blockTable(schema)` and `availabilityRuleTable(schema)` become `recordTables(schema).block` and `.availabilityRule` (same `references` option). The old names still work in `0.7`, deprecated.
- **Custom Adapters:** replace `getRules`, `replaceRules` and the Block verbs with the [`records` group](./custom-adapter.md#the-records-group), and `"blocks"` with `"records"` in `Adapter<Tx, …>`.
- **Policies:** `load`'s `reads` no longer has `getRules` or `listBlocks`, and nothing replaces them yet: a Plugin's Policies read only its own tables. A Policy of yours that read rules or Blocks has no equivalent in `0.7`. The nearest is a Veto in `also`, reading your own database, which can't be relaxed and doesn't show in `findSlots`.
- **`definePolicy`** no longer reserves the name `availability`; names are unique across your Policies and the installed Plugins'.
- **The Conformance Suite** runs the Blocks cases when your test schema installs `blocks()`, the rule cases (new tag `availability`) when it installs `availability()`, and the new `records` cases when it installs `conformancePlugin`. Rules used to be tested on every schema.
