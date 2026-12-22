import type { Effect } from "effect";

import type { Adapter, GroupsOf } from "../adapter/contract.js";
import type { ResourceIdOf } from "../adapter/records.js";
import type { AnySchema } from "../schema/define-schema.js";
import type { BookAlso } from "./book.js";
import type { ChangeAlso } from "./booking.js";
import type { Fill, Written } from "./plugin.js";
import type { PlainResult } from "./result-guards.js";
import { checkEdgeTargets, matchesTarget, writeActionNames } from "./target.js";
import type { CalledTarget, HookTarget, WriteNamesOf } from "./target.js";

/** The context write Action `Ac` hands `also`, as its Plugin writes it. */
export type WrittenContext<Ac> = Ac extends {
  readonly run: (
    params: never,
    tools: never
  ) => Effect.Effect<Written<unknown, infer C>, unknown>;
}
  ? C
  : never;

/** One event per installed Plugin's write Action: `action` is `<plugin>.<action>`, the rest its `also` context, the schema's Resource id filled in. */
type PluginWriteEvent<
  S extends AnySchema,
  Tx,
> = S["plugins"][number] extends infer Pl
  ? Pl extends {
      readonly name: infer N extends string;
      readonly actions: infer A;
    }
    ? {
        [K in WriteNamesOf<A>]: { readonly action: `${N}.${K}` } & Fill<
          ResourceIdOf<S>,
          WrittenContext<A[K]>
        > & { readonly tx: Tx; readonly now: Temporal.Instant };
      }[WriteNamesOf<A>]
    : never
  : never;

/** What one saved write tells its Hooks: `also`'s context plus `action`. One variant per write Action. */
export type HookEvent<S extends AnySchema, Tx> =
  | ({ readonly action: "book" } & BookAlso<S, Tx>)
  | ({ readonly action: "reschedule" } & ChangeAlso<S, Tx>)
  | ({ readonly action: "cancel" } & ChangeAlso<S, Tx>)
  | ({ readonly action: "transition" } & ChangeAlso<S, Tx>)
  | PluginWriteEvent<S, Tx>;

/** The events a Hook with targets `T` sees: names by `action`, edges as `"transition"`. */
type EventFor<
  S extends AnySchema,
  Tx,
  T extends HookTarget<S>,
> = T extends string
  ? Extract<HookEvent<S, Tx>, { readonly action: T }>
  : Extract<HookEvent<S, Tx>, { readonly action: "transition" }>;

/** An after-commit event: no `tx`, since the transaction is gone. */
export type Committed<E> = E extends unknown ? Omit<E, "tx"> : never;

/** What `appliesTo` takes: `"*"` for every write Action, or at least one target. */
export type HookTargets<S extends AnySchema> =
  | "*"
  | readonly [HookTarget<S>, ...HookTarget<S>[]];

/** The targets in `A`: `"*"` is every one. */
type TargetsOf<S extends AnySchema, A extends HookTargets<S>> = A extends "*"
  ? HookTarget<S>
  : A extends readonly (infer T extends HookTarget<S>)[]
    ? T
    : never;

/** When a Hook runs: in the Action's transaction, or once after the commit. */
export type HookWhen = "inTransaction" | "afterCommit";

/** Params of {@link defineHook}: when the Hook runs and what it applies to. Its handler comes next, as its own argument. */
export interface DefineHookParams<
  S extends AnySchema,
  A extends HookTargets<S>,
  W extends HookWhen,
> {
  /**
   * `"inTransaction"`: on the Action's transaction, after `also`; a throw rolls the whole write back, and the Action rejects with it.
   * `"afterCommit"`: once, after the commit, awaited; a failure is logged and never changes the result.
   */
  readonly when: W;
  /** Write Action names, Transition edges, or `"*"` for every write Action. Reads never run Hooks. */
  readonly appliesTo: A;
}

/** The event a Hook with targets `A`, run `W`, gets: `tx` in the transaction, none after the commit. */
export type HookEventOf<
  S extends AnySchema,
  Tx,
  A extends HookTargets<S>,
  W extends HookWhen,
> = W extends "inTransaction"
  ? EventFor<S, Tx, TargetsOf<S, A>>
  : Committed<EventFor<S, Tx, TargetsOf<S, A>>>;

/** A Hook from {@link defineHook}, over a schema `S` and an Adapter whose transaction handle is `Tx`, with `appliesTo` `A`, run `W`. An after-commit one never mentions `Tx`, so it fits a scheduler over any Adapter. */
export interface Hook<
  S extends AnySchema,
  Tx,
  A extends HookTargets<S>,
  W extends HookWhen,
> extends DefineHookParams<S, A, W> {
  readonly run: (event: HookEventOf<S, Tx, A, W>) => void | Promise<void>;
}

/** Any plain Hook over `S` and `Tx`: what `createScheduler`'s `hooks` takes. `run` is a method so a Hook narrowed by `appliesTo` fits; `form` is absent, so an Effect-native Hook doesn't. */
export type AnyHookOf<S extends AnySchema, Tx> =
  | {
      readonly form?: never;
      readonly when: "inTransaction";
      readonly appliesTo: HookTargets<S>;
      // oxlint-disable-next-line typescript/method-signature-style -- method syntax is bivariant, so a narrowed `run` is assignable.
      run(event: HookEvent<S, Tx>): void | Promise<void>;
    }
  | {
      readonly form?: never;
      readonly when: "afterCommit";
      readonly appliesTo: HookTargets<S>;
      // oxlint-disable-next-line typescript/method-signature-style -- as above.
      run(event: Committed<HookEvent<S, Tx>>): void | Promise<void>;
    };

/**
 * Check a Hook's `appliesTo` against `schema`, for plain-JS callers who get past the types.
 * Throws on an empty `appliesTo`, an unknown name, a name in a group the schema lacks, an undeclared edge, or an edge into `cancelled`.
 */
export function checkHookTargets(
  schema: AnySchema,
  appliesTo: HookTargets<AnySchema>
): void {
  if (appliesTo === "*") {
    return;
  }

  if (appliesTo.length === 0) {
    throw new Error(
      'fasti: a Hook applies to nothing: name at least one target, or "*"'
    );
  }

  const names: readonly string[] = writeActionNames(schema);
  const groups = new Set(names.map((n) => n.split(".")[0]));

  for (const target of appliesTo) {
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- an unknown name is a string too; checkEdgeTargets checks the edges.
    if (typeof target !== "string" || names.includes(target)) {
      continue;
    }

    const [group = target, action] = target.split(".");

    // A name in a group the schema lacks, e.g. `blocks.*` without the Plugin.
    throw new Error(
      action === undefined || groups.has(group)
        ? `fasti: a Hook applies to ${target}, which isn't a write Action`
        : `fasti: a Hook applies to ${target}, but the schema has no ${group}`
    );
  }

  checkEdgeTargets(schema, "a Hook", appliesTo);
}

/**
 * A Hook: `run` observes every saved write it applies to, in the Action's transaction or after the commit.
 * The `adapter` only types `tx`; it is never called. `run` returns nothing or a Promise of nothing; an Effect is refused, so use `defineHook` from `@fastijs/scheduler/effect` for one.
 * Throws on an empty `appliesTo`, an unknown name, a name in a group the schema lacks (`blocks.*` without `blocks()`), an undeclared edge, or an edge into `cancelled`.
 *
 * @param run - Observes each saved write the Hook applies to.
 * @returns The Hook, to pass in `createScheduler`'s `hooks`.
 *
 * @example
 * ```ts
 * const confirm = defineHook(schema, adapter, { when: "afterCommit", appliesTo: ["book"] },
 *   async ({ booking }) => { await sendConfirmation(booking); });
 * const scheduler = createScheduler({ schema, adapter, hooks: [confirm] });
 * ```
 */
export function defineHook<
  S extends AnySchema,
  Tx,
  const A extends HookTargets<S>,
  const W extends HookWhen,
  Ret,
>(
  schema: S,
  _adapter: Adapter<Tx, GroupsOf<S>>,
  params: DefineHookParams<S, A, W>,
  run: (event: HookEventOf<S, Tx, A, W>) => Ret & PlainResult<Ret>
): Hook<S, Tx, A, W>;
export function defineHook(
  schema: AnySchema,
  // oxlint-disable-next-line anti-slop/no-object-parameters -- only typed `tx` in the overloads; never called.
  _adapter: object,
  {
    appliesTo,
    when,
  }: DefineHookParams<AnySchema, HookTargets<AnySchema>, HookWhen>,
  run: (event: never) => void | Promise<void>
): DefineHookParams<AnySchema, HookTargets<AnySchema>, HookWhen> & {
  readonly run: (event: never) => void | Promise<void>;
} {
  checkHookTargets(schema, appliesTo);

  return { appliesTo, run, when };
}

/**
 * Whether a Hook with targets `appliesTo` runs on a call to `called`.
 *
 * @returns `true` when the Hook runs on `called`.
 */
export function hookApplies(
  { appliesTo }: { readonly appliesTo: HookTargets<AnySchema> },
  called: CalledTarget
): boolean {
  return appliesTo === "*" || appliesTo.some((t) => matchesTarget(t, called));
}
