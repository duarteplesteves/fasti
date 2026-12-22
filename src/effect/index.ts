import { Context, Effect, Layer } from "effect";
import type { Scope } from "effect";

import type { Adapter, GroupsOf } from "../adapter/contract.js";
import { buildHook } from "../framework/effect-hook.js";
import type { AnyEffectHookOf } from "../framework/effect-hook.js";
import { buildPolicy } from "../framework/effect-policy.js";
import type { AnyHookOf } from "../framework/hook.js";
import type { AnyPolicyOf, UniqueNames } from "../framework/policy.js";
import {
  checkPolicyNames,
  makeScheduler,
} from "../framework/scheduler-service.js";
import type { SchedulerService } from "../framework/scheduler-service.js";
import type { AnySchema } from "../schema/define-schema.js";
import type { PolicyNamesOf } from "../schema/table.js";

export type { SchedulerService } from "../framework/scheduler-service.js";

export { definePlugin } from "../framework/plugin.js";

export { defineHook } from "../framework/effect-hook.js";

export type {
  AfterCommitHandler,
  EffectHook,
  InTransactionHandler,
} from "../framework/effect-hook.js";

export { definePolicy } from "../framework/effect-policy.js";

export type {
  EffectLoad,
  EffectLoadContext,
  EffectPolicy,
  EffectPolicyReads,
} from "../framework/effect-policy.js";

export type { PolicyLoadError } from "../framework/errors.js";

export type {
  Lock,
  RecordChanges,
  NativeActions,
  NativeRead,
  NativeWrite,
  RecordReadsOf,
  RecordStoreOf,
  TableReads,
  TableWrites,
  Unit,
  Written,
} from "../framework/plugin.js";

export type { Outcome } from "../framework/write-unit.js";

export type {
  Plugin,
  PluginResourceId,
  RecordId,
  RecordOf,
  TableDef,
  Tables,
} from "../schema/table.js";

/** An Adapter's transaction handle, to name the `Tx` of {@link Scheduler}: `TxOf<typeof adapter>`. */
export type TxOf<A> = A extends Adapter<infer Tx, infer _G> ? Tx : never;

/** Any Hook a {@link SchedulerClass}'s `layer` takes: plain, or Effect-native. */
export type AnyLayerHook<S extends AnySchema, Tx> =
  | AnyHookOf<S, Tx>
  | AnyEffectHookOf<S, Tx>;

/** What building the Effect-native definitions in union `X` can fail with; a plain one, or a direct handler, adds nothing. */
export type BuildErrorsOf<X> = X extends {
  readonly form: "effect";
  readonly make: Effect.Effect<unknown, infer E, unknown>;
}
  ? E
  : never;

/** The services building the Effect-native definitions in union `X` needs; a plain one, or a direct handler, needs none. */
export type RequirementsOf<X> = X extends {
  readonly form: "effect";
  readonly make: Effect.Effect<unknown, unknown, infer R>;
}
  ? R
  : never;

/** Params of a {@link SchedulerClass}'s `layer`: `policies` can be left out only when the class declares none, since `P` is fixed by then. */
export type LayerParams<
  S extends AnySchema,
  Tx,
  P extends readonly AnyPolicyOf<S>[],
  H extends readonly AnyLayerHook<S, Tx>[] = readonly [],
> = {
  /** The schema from `defineSchema`. */
  readonly schema: S;
  /** The Adapter over the developer's database. A schema whose Plugins declare tables needs one that implements `records`. */
  readonly adapter: Adapter<Tx, GroupsOf<S>>;
  /** The Hooks, plain or Effect-native, run in this order on every write they apply to; leave out for none. */
  readonly hooks?: H;
} & ([P] extends [readonly []]
  ? {
      /** The Policies the class declares: none. */
      readonly policies?: P;
    }
  : {
      /** The Policies the class declares, plain or Effect-native. The installed Plugins' run first. */
      readonly policies: P &
        UniqueNames<P, PolicyNamesOf<S["plugins"][number]>>;
    });

/** The Layer `layer` returns: Effect-native definitions' setup failures and services are its own; `Layer.effect` supplies `Scope`. */
export type SchedulerLayer<Self, D> = Layer.Layer<
  Self,
  BuildErrorsOf<D>,
  Exclude<RequirementsOf<D>, Scope.Scope>
>;

/** The class {@link Scheduler} returns: a service tag with a static `layer`. */
export type SchedulerClass<
  Self,
  Id extends string,
  S extends AnySchema,
  Tx,
  P extends readonly AnyPolicyOf<S>[],
> = Context.ServiceClass<Self, Id, SchedulerService<S, Tx, P>> & {
  /** Provide the Actions over `schema`, `adapter`, `policies` and `hooks`, building each Effect-native one once. */
  readonly layer: <
    const H extends readonly AnyLayerHook<S, Tx>[] = readonly [],
  >(
    params: LayerParams<S, Tx, P, H>
  ) => SchedulerLayer<Self, P[number] | H[number]>;
};

/**
 * Declare the scheduler as an Effect service. The class you write is the tag; its static
 * `layer` binds the Actions to a schema, an Adapter whose transaction handle is `Tx`
 * (the `tx` an `also` gets; name it with {@link TxOf}), and the Policies tuple `P`.
 *
 * Interrupting the fiber doesn't cancel a unit of work already running in the Adapter: it
 * finishes, then commits or rolls back on its own outcome, and after a commit its
 * after-commit Hooks run.
 *
 * @returns A function taking the service id, which returns the class to extend.
 *
 * @example
 * ```ts
 * const adapter = drizzleAdapter(db);
 * const policies = [maxFourPerDay] as const;
 * class AppScheduler extends Scheduler<AppScheduler, typeof schema, TxOf<typeof adapter>, typeof policies>()("app/Scheduler") {}
 * const live = AppScheduler.layer({ schema, adapter, policies });
 * ```
 */
export function Scheduler<
  Self,
  S extends AnySchema,
  Tx,
  P extends readonly AnyPolicyOf<S>[] = readonly [],
>(): <const Id extends string>(id: Id) => SchedulerClass<Self, Id, S, Tx, P> {
  return (id) => {
    const Tag = Context.Service<Self, SchedulerService<S, Tx, P>>()(id);

    return class extends Tag {
      /**
       * Provide the Actions over `schema` and `adapter`.
       *
       * @returns A Layer providing the scheduler service.
       */
      // Not `this`, so a detached `const { layer } = AppScheduler` still works.
      static layer<
        const H extends readonly AnyLayerHook<S, Tx>[] = readonly [],
      >(
        params: LayerParams<S, Tx, P, H>
      ): SchedulerLayer<Self, P[number] | H[number]> {
        const { adapter, schema } = params;
        const policies: readonly AnyPolicyOf<S>[] = params.policies ?? [];
        const hooks: readonly AnyLayerHook<S, Tx>[] = params.hooks ?? [];

        // Here, as before any build: duplicate names, and an Adapter that refuses the schema, throw at `layer(...)`.
        checkPolicyNames(schema, policies);
        const bound = adapter(schema);

        // SAFETY: only ever called with `schema`, which `bound` is bound to.
        // oxlint-disable-next-line anti-slop/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- an Adapter is generic over the schema it binds.
        const boundAdapter = (() => bound) as unknown as Adapter<
          Tx,
          GroupsOf<S>
        >;

        const layer = Layer.effect(
          Tag,
          Effect.gen(function* buildScheduler() {
            return makeScheduler<S, Tx, P>({
              adapter: boundAdapter,
              hooks: yield* Effect.forEach(hooks, (hook) =>
                // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- the registry holds each definition's setup error and services as `unknown`; `layer`'s type restores them.
                buildHook(hook)
              ),
              policies: yield* Effect.forEach(policies, (policy) =>
                // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- the registry holds each definition's setup error and services as `unknown`; `layer`'s type restores them.
                buildPolicy(policy)
              ),
              schema,
            });
          })
        );

        // SAFETY: each `make` fails with and needs what BuildErrorsOf and RequirementsOf extract from its own type; the registry erases them.
        // oxlint-disable-next-line anti-slop/no-chained-type-assertions, typescript/no-unsafe-type-assertion, effecttsgo/any-unknown-in-error-context -- see above.
        return layer as unknown as SchedulerLayer<Self, P[number] | H[number]>;
      }
    };
  };
}
