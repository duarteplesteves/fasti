import { Context, Effect, Layer } from "effect";
import type { Scope } from "effect";

import type { Adapter, GroupsOf } from "../adapter/contract.js";
import { buildHook } from "../framework/effect-hook.js";
import type { AnyEffectHookOf } from "../framework/effect-hook.js";
import type { AnyEffectPolicyOf } from "../framework/effect-policy.js";
import { buildPolicy } from "../framework/effect-policy.js";
import type { AnyHookOf } from "../framework/hook.js";
import type {
  AnyPlainPolicyOf,
  AnyPolicyOf,
  UniqueNames,
} from "../framework/policy.js";
import {
  prepareScheduler,
  makeScheduler,
} from "../framework/scheduler-service.js";
import type { SchedulerService } from "../framework/scheduler-service.js";
import { makeWriteAdmission } from "../framework/write-lifecycle.js";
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
 * Releasing the Layer waits for every such unit and its after-commit Hooks, with no time limit,
 * then releases what the Hooks and Policies acquired. A write started after that begins dies.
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

        type Definitions = P[number] | H[number];

        type E = BuildErrorsOf<Definitions>;

        type R = RequirementsOf<Definitions>;

        // SAFETY: every setup contributes its own error and services to these unions; plain definitions contribute neither.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the registry forgets individual tuple members.
        const { hooks = [], policies: declared = [] } = params as {
          readonly hooks?: readonly (
            | AnyHookOf<S, Tx>
            | AnyEffectHookOf<S, Tx, E, R>
          )[];
          readonly policies?: readonly (
            | AnyPlainPolicyOf<S>
            | AnyEffectPolicyOf<S, unknown, E, R>
          )[];
        };

        // Layer setup may run later; build exactly the definitions checked at registration.
        const policies = [...declared];
        const context = prepareScheduler(schema, adapter, policies);

        return Layer.effect(
          Tag,
          Effect.gen(function* buildScheduler() {
            const runnableHooks = yield* Effect.forEach(hooks, buildHook);

            const runnablePolicies = yield* Effect.forEach(
              policies,
              buildPolicy
            );

            // After the setups, so closing waits for the writes before it releases them.
            const admitWrite = yield* makeWriteAdmission;

            return makeScheduler<S, Tx, P>(
              context(runnableHooks, runnablePolicies, admitWrite)
            );
          })
        );
      }
    };
  };
}
