import { Effect } from "effect";

import type { Adapter, GroupsOf } from "../adapter/contract.js";
import type { AnySchema } from "../schema/define-schema.js";
import type { ErasedError } from "./errors.js";
import { checkHookTargets } from "./hook.js";
import type {
  AnyHookOf,
  Committed,
  DefineHookParams,
  HookEvent,
  HookEventOf,
  HookTargets,
  HookWhen,
} from "./hook.js";

/** An in-transaction handler: it must handle its expected failures, since a failure would have to roll the write back. A defect does. */
export type InTransactionHandler<Event> = (event: Event) => Effect.Effect<void>;

/** An after-commit handler: a failure `E`, a defect or an interrupt is logged, and the next Hook still runs. */
export type AfterCommitHandler<Event, E> = (
  event: Event
) => Effect.Effect<void, E>;

/** The handler a Hook run `W` takes. */
export type HandlerOf<
  S extends AnySchema,
  Tx,
  A extends HookTargets<S>,
  W extends HookWhen,
  E,
> = W extends "inTransaction"
  ? InTransactionHandler<HookEventOf<S, Tx, A, W>>
  : AfterCommitHandler<HookEventOf<S, Tx, A, W>, E>;

/** An Effect-native Hook from {@link defineHook}: `make` builds its handler once per Layer build, needing `R` and failing with `BE`. */
export interface EffectHook<
  S extends AnySchema,
  Tx,
  A extends HookTargets<S>,
  W extends HookWhen,
  E,
  BE,
  R,
> extends DefineHookParams<S, A, W> {
  readonly form: "effect";
  readonly make: Effect.Effect<HandlerOf<S, Tx, A, W, E>, BE, R>;
}

/** `(event: Ev) => Effect<void, E>`, compared bivariantly, so a handler narrowed by `appliesTo` fits the registry. */
type Bivariant<Ev, E> = {
  // oxlint-disable-next-line typescript/method-signature-style -- method syntax is what makes it bivariant.
  handle(event: Ev): Effect.Effect<void, E>;
}["handle"];

/** Any Effect-native Hook over `S` and `Tx`, as the registry holds it. */
export type AnyEffectHookOf<S extends AnySchema, Tx> =
  | {
      readonly form: "effect";
      readonly when: "inTransaction";
      readonly appliesTo: HookTargets<S>;
      readonly make: Effect.Effect<
        Bivariant<HookEvent<S, Tx>, never>,
        unknown,
        unknown
      >;
    }
  | {
      readonly form: "effect";
      readonly when: "afterCommit";
      readonly appliesTo: HookTargets<S>;
      readonly make: Effect.Effect<
        Bivariant<Committed<HookEvent<S, Tx>>, unknown>,
        unknown,
        unknown
      >;
    };

/** An Effect-native Hook once its Layer has built it: `run` is ready to run. */
export interface BuiltEffectHook {
  readonly form: "effect";
  readonly when: HookWhen;
  readonly appliesTo: HookTargets<AnySchema>;
  // oxlint-disable-next-line anti-slop/no-object-parameters -- the Action's event, typed where the Hook is written.
  readonly run: (event: object) => Effect.Effect<void, ErasedError>;
}

/**
 * Define an Effect-native Hook whose handler is built by an Effect: it runs once per Layer build, with the Layer's services, and returns the
 * handler. Its requirements and failures become the Layer's. The handler runs on each write's fiber, so with the caller's Clock, span and log
 * annotations. In the transaction it can't fail (a defect rolls the write back); after the commit a failure is logged.
 *
 * @param make - Obtains stable services and returns the handler.
 * @returns The Hook, to pass in a Scheduler class's `layer`.
 *
 * @example
 * ```ts
 * const confirm = defineHook(schema, adapter, { when: "afterCommit", appliesTo: ["book"] },
 *   Effect.map(Mailer, (mailer) => ({ booking }) => mailer.send(booking.id)));
 * ```
 */
export function defineHook<
  S extends AnySchema,
  Tx,
  const A extends HookTargets<S>,
  const W extends HookWhen,
  E,
  BE,
  R,
>(
  schema: S,
  adapter: Adapter<Tx, GroupsOf<S>>,
  params: DefineHookParams<S, A, W>,
  make: Effect.Effect<HandlerOf<S, Tx, A, W, E>, BE, R>
): EffectHook<S, Tx, A, W, E, BE, R>;
/**
 * Define an Effect-native Hook with a direct handler, run on each write's fiber.
 *
 * @param run - Observes each saved write the Hook applies to.
 * @returns The Hook, to pass in a Scheduler class's `layer`.
 *
 * @example
 * ```ts
 * const logged = defineHook(schema, adapter, { when: "afterCommit", appliesTo: ["book"] },
 *   ({ booking }) => Effect.log(booking.id));
 * ```
 */
export function defineHook<
  S extends AnySchema,
  Tx,
  const A extends HookTargets<S>,
  const W extends HookWhen,
  E,
>(
  schema: S,
  adapter: Adapter<Tx, GroupsOf<S>>,
  params: DefineHookParams<S, A, W>,
  run: HandlerOf<S, Tx, A, W, E>
): EffectHook<S, Tx, A, W, E, never, never>;
export function defineHook(
  schema: AnySchema,
  // oxlint-disable-next-line anti-slop/no-object-parameters -- only typed `tx` in the overloads; never called.
  _adapter: object,
  {
    appliesTo,
    when,
  }: DefineHookParams<AnySchema, HookTargets<AnySchema>, HookWhen>,
  // oxlint-disable-next-line anti-slop/no-object-parameters -- a handler, or an Effect building one, typed in the overloads.
  run: object
): Omit<BuiltEffectHook, "run"> & {
  readonly make: Effect.Effect<unknown, unknown, unknown>;
} {
  checkHookTargets(schema, appliesTo);

  return {
    appliesTo,
    form: "effect",
    // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- the registry holds each definition's setup error and services as `unknown`; `layer`'s type restores them.
    make: Effect.isEffect(run) ? run : Effect.succeed(run),
    when,
  };
}

/**
 * Build a Hook for its Layer: an Effect-native one's `make` runs once, with the Layer's services; a plain one passes through.
 *
 * @returns An Effect of the Hook, ready to bind; it fails as `make` does.
 */
export function buildHook<S extends AnySchema, Tx>(
  hook: AnyHookOf<S, Tx> | AnyEffectHookOf<S, Tx>
): Effect.Effect<AnyHookOf<S, Tx> | BuiltEffectHook, unknown, unknown> {
  if (hook.form !== "effect") {
    return Effect.succeed(hook);
  }

  const { appliesTo, make, when } = hook;

  // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- the registry holds each definition's setup error and services as `unknown`; `layer`'s type restores them.
  return Effect.map(make, (run): BuiltEffectHook => ({
    appliesTo,
    form: "effect",
    // SAFETY: the handler was typed against this Hook's event, which `writeUnit` passes it.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the registry erases each Hook's event.
    run: run as BuiltEffectHook["run"],
    when,
  }));
}
