import { Effect, Predicate } from "effect";

import type { Adapter, GroupsOf } from "../adapter/contract.js";
import type { Result } from "../core/result.js";
import type { AnySchema } from "../schema/define-schema.js";
import type { PolicyNamesOf } from "../schema/table.js";
import type { ErasedError } from "./errors.js";
import type { AnyHookOf } from "./hook.js";
import { appPolicy } from "./policy-pass.js";
import type { AnyPlainPolicyOf, UniqueNames } from "./policy.js";
import { exitToResult } from "./promise-crossing.js";
import { bindActions, prepareScheduler } from "./scheduler-service.js";
import type { SchedulerActions } from "./scheduler-service.js";
import { transactionPromise } from "./transaction-stage.js";
import { PlainHandler } from "./write-diagnostics.js";
import type { DiagnosticHandler, WriteOptions } from "./write-diagnostics.js";
import { appHook } from "./write-unit.js";

/** Params of {@link createScheduler}. */
export interface CreateSchedulerParams<
  S extends AnySchema,
  Tx,
  P extends readonly AnyPlainPolicyOf<S>[],
> {
  /** The schema from `defineSchema`. */
  readonly schema: S;
  /** The Adapter over the developer's database, e.g. `drizzleAdapter(db)`. A schema whose Plugins declare tables needs one that implements `records`. */
  readonly adapter: Adapter<Tx, GroupsOf<S>>;
  /** The Policies from `definePolicy`, names unique, and not an installed Plugin's Policy's; leave out for none. The installed Plugins' run first; without `notice`, past starts are bookable. */
  readonly policies?: P & UniqueNames<P, PolicyNamesOf<S["plugins"][number]>>;
  /** The Hooks from `defineHook`, run in this order on every write they apply to; leave out for none. */
  readonly hooks?: readonly AnyHookOf<S, NoInfer<Tx>>[];
  /** Gets every write's diagnostics, unless the call passes its own; leave out to log only failed after-commit Hooks, on the console. */
  readonly onDiagnostic?: DiagnosticHandler;
}

/** The Actions, plain form: no Effect in sight; expected failures are values, defects reject. */
export type Scheduler<
  S extends AnySchema,
  Tx,
  P extends readonly AnyPlainPolicyOf<S>[],
> = SchedulerActions<S, Tx, P, "plain">;

/** A plain `also`: sync or async, a {@link Result} either way. SchedulerActions types its context and Result at the call site. */
type PlainAlso = (
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- see above.
  ctx: unknown
) => Result<unknown, ErasedError> | Promise<Result<unknown, ErasedError>>;

/**
 * `params` with a plain `also` swapped for its Effect form, typed as they came: the Action's own type, not this swap, owns the params'. A throw or rejection inside `also` becomes a defect.
 *
 * @returns `params`, or a copy with the Effect form of `also`.
 */
function effectParams<P>(params: P): P {
  // Plain-JS callers may pass anything as params.
  if (!Predicate.hasProperty(params, "also") || params.also === undefined) {
    return params;
  }

  // SAFETY: a write Action's `also` is a PlainAlso in the plain form, by WriteAction's type.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see above.
  const also = params.also as PlainAlso;

  return {
    ...params,
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- as in PlainAlso.
    also: (ctx: unknown) =>
      Effect.flatMap(
        transactionPromise(async () => await also(ctx)),
        (result) =>
          result.ok ? Effect.succeed(result.value) : Effect.fail(result.error)
      ),
  };
}

/**
 * `action` in plain form: runs its Effect, with a plain `also` swapped in, and maps the Exit. Its diagnostics go to the call's handler, or else to `fallback`.
 *
 * @returns The plain-form Action, resolving to a `Result`.
 */
function plain<P, A, E>(
  action: (params: P) => Effect.Effect<A, E>,
  fallback: DiagnosticHandler | null
): (params: P, options?: WriteOptions) => Promise<Result<A, E>> {
  return async (params, options) =>
    exitToResult(
      await Effect.runPromiseExit(
        Effect.provideService(
          action(effectParams(params)),
          PlainHandler,
          options?.onDiagnostic ?? fallback
        )
      )
    );
}

/**
 * The scheduler over the developer's schema and Adapter, plain form.
 *
 * @returns The scheduler: its Actions, including each installed Plugin's under the Plugin's name, resolve to a `Result`.
 *
 * @example
 * ```ts
 * const scheduler = createScheduler({ schema, adapter: drizzleAdapter(db) });
 * const result = await scheduler.book({ resourceId, start, end });
 * ```
 */
export function createScheduler<
  S extends AnySchema,
  Tx,
  const P extends readonly AnyPlainPolicyOf<S>[] = readonly [],
>(params: CreateSchedulerParams<S, Tx, P>): Scheduler<S, Tx, P> {
  const { hooks = [], onDiagnostic = null } = params;
  const policies = [...(params.policies ?? [])];

  const native = [...policies, ...hooks].some(
    // Plain-JS callers can get past the types.
    (definition) => Predicate.hasProperty(definition, "form")
  );

  if (native) {
    throw new Error(
      "fasti: createScheduler takes plain Hooks and Policies: pass an Effect-native one, from @fastijs/scheduler/effect, to a Scheduler class's layer"
    );
  }

  const context = prepareScheduler(params.schema, params.adapter, policies);

  const { base, plugins } = bindActions(
    context(
      hooks.map(appHook<S, Tx>),
      policies.map(appPolicy<S>),
      Effect.succeed({})
    )
  );

  const actions = {
    book: plain(base.book, onDiagnostic),
    cancel: plain(base.cancel, onDiagnostic),
    findSlots: plain(base.findSlots, onDiagnostic),
    findFirstSlot: plain(base.findFirstSlot, onDiagnostic),
    getBooking: plain(base.getBooking, onDiagnostic),
    listBookings: plain(base.listBookings, onDiagnostic),
    reschedule: plain(base.reschedule, onDiagnostic),
    transition: plain(base.transition, onDiagnostic),
    ...Object.fromEntries(
      Object.entries(plugins).map(([name, group]) => [
        name,
        Object.fromEntries(
          // A plain `also` runs as an Effect that needs no services.
          Object.entries(group).map(([action, run]) => [
            action,
            plain(run<never>, onDiagnostic),
          ])
        ),
      ])
    ),
  };

  // SAFETY: SchedulerActions<S, Tx, P, "plain"> is the "effect" form, which makeScheduler returns, with each Run mapped by `plain`.
  // oxlint-disable-next-line anti-slop/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- an overloaded interface can't be implemented by a single-signature arrow.
  return actions as unknown as Scheduler<S, Tx, P>;
}
