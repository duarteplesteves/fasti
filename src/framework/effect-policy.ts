import { Effect } from "effect";

import type { ListBookingsQuery } from "../adapter/contract.js";
import type { BookingId } from "../core/types.js";
import type { AnySchema } from "../schema/define-schema.js";
import type { Booking } from "./booking.js";
import { isAdapterError } from "./errors.js";
import type { AdapterError, PolicyLoadError } from "./errors.js";
import { appPolicy } from "./policy-pass.js";
import type { RunnablePolicy } from "./policy-pass.js";
import { checkPolicyTargets, parseRequiresFields } from "./policy.js";
import type {
  AnyPlainPolicyOf,
  BookingFieldName,
  CandidateFor,
  DefinePolicyParams,
  ErasedFields,
  ErasedPolicyParams,
  LoadContext,
  Policy,
  RequiredFields,
} from "./policy.js";
import type { SyncResult } from "./result-guards.js";
import type { PolicyTarget } from "./target.js";

/** fasti's reads, as Effects: a database failure is `AdapterError`. No `tx` and no record verbs: they run on fasti's unit. */
export interface EffectPolicyReads<S extends AnySchema> {
  readonly getBooking: (
    id: BookingId
  ) => Effect.Effect<Booking<S> | null, AdapterError>;
  readonly listBookings: (
    query: ListBookingsQuery<S>
  ) => Effect.Effect<Booking<S>[], AdapterError>;
}

/** What an Effect-native `load` gets: as {@link LoadContext}, with fasti's reads as Effects. */
export interface EffectLoadContext<S extends AnySchema> extends Omit<
  LoadContext<S>,
  "reads"
> {
  readonly reads: EffectPolicyReads<S>;
}

/** An Effect-native `load`: runs on the caller's fiber, so its Clock, span and log annotations; it needs no services. `K` is the Developer Fields its Policy requires. */
export type EffectLoad<
  S extends AnySchema,
  Data,
  E,
  K extends BookingFieldName<S> = never,
> = (
  ctx: EffectLoadContext<S> & RequiredFields<S, K>
) => Effect.Effect<Data, E>;

/** An Effect-native Policy from {@link definePolicy}: `make` builds its `load` once per Layer build, needing `R` and failing with `BE`; `load` fails with `LE`. */
export interface EffectPolicy<
  S extends AnySchema,
  N extends string,
  T extends PolicyTarget<S>,
  D,
  Data,
  LE,
  BE,
  R,
  K extends BookingFieldName<S> = never,
> {
  readonly form: "effect";
  readonly name: N;
  readonly appliesTo: readonly [T, ...T[]];
  /** The Developer Fields it requires; absent when it requires none. */
  readonly requiresFields?: readonly K[];
  readonly make: Effect.Effect<EffectLoad<S, Data, LE, K>, BE, R>;
  readonly check: (
    candidate: CandidateFor<S, T> & RequiredFields<S, K>,
    data: Data
  ) => D | null;
}

/** An Effect-native `load` over `S`, its Policy's `requiresFields` erased. */
type AnyEffectLoad<S extends AnySchema, LE> = (
  ctx: EffectLoadContext<S> & ErasedFields
) => Effect.Effect<unknown, LE>;

/** Any Effect-native Policy over `S`, as the registry holds it. */
export interface AnyEffectPolicyOf<
  S extends AnySchema,
  LE = unknown,
  BE = unknown,
  R = unknown,
> {
  readonly form: "effect";
  readonly name: string;
  readonly appliesTo: readonly PolicyTarget<S>[];
  readonly requiresFields?: readonly string[];
  readonly make: Effect.Effect<AnyEffectLoad<S, LE>, BE, R>;
  // oxlint-disable-next-line anti-slop/no-unknown-returns -- each Policy's own `D`, opaque to the registry.
  readonly check: (candidate: never, data: never) => unknown;
}

/** A Policy's `check`, erased. */
type ErasedCheck = AnyEffectPolicyOf<AnySchema>["check"];

/** An Effect-native `load`, erased. */
type ErasedLoad = AnyEffectLoad<AnySchema, unknown>;

/** The `PolicyLoadError` Policy `P` can fail with: its name, and what its `load` fails with besides `AdapterError`; `never` for a plain Policy, or one whose `load` fails only with `AdapterError`. */
export type LoadErrorOf<P> = P extends {
  readonly form: "effect";
  readonly name: infer N extends string;
  readonly make: Effect.Effect<
    (ctx: never) => Effect.Effect<unknown, infer LE>,
    unknown,
    unknown
  >;
}
  ? [Exclude<LE, AdapterError>] extends [never]
    ? never
    : PolicyLoadError<N, Exclude<LE, AdapterError>>
  : never;

/**
 * Define a Policy over `schema` with no loader: `check` gets only the candidate. As `definePolicy` from `@fastijs/scheduler`.
 *
 * @param check - Runs once per candidate: `null` passes, anything else is the Violation's `detail`.
 * @returns The Policy, to pass in a Scheduler class's `policies`.
 */
export function definePolicy<
  S extends AnySchema,
  const N extends string,
  const T extends PolicyTarget<S>,
  C,
  const F extends readonly BookingFieldName<S>[] = readonly [],
>(
  schema: S,
  params: DefinePolicyParams<S, N, T, F>,
  check: (
    candidate: CandidateFor<S, T> & RequiredFields<S, NoInfer<F[number]>>
  ) => C & SyncResult<C>
): Policy<S, N, T, Exclude<C, null>, undefined, NoInfer<F[number]>>;
/**
 * Define an Effect-native Policy whose `load` is built by an Effect: it runs once per Layer build, with the Layer's services, and returns `load`.
 * Its requirements and failures become the Layer's. `load` runs on each Action call's fiber, under the Resource Lock; a failure other than
 * `AdapterError` fails the call as `PolicyLoadError`, never a refusal.
 *
 * @param makeLoad - Obtains stable services and returns `load`.
 * @param check - Runs once per candidate, with what `load` returned: `null` passes, anything else is the Violation's `detail`.
 * @returns The Policy, to pass in a Scheduler class's `policies`.
 *
 * @example
 * ```ts
 * const creditLimit = definePolicy(schema, { name: "creditLimit", appliesTo: ["book"] },
 *   Effect.map(Credits, (credits) => ({ resourceId }) => credits.remaining(resourceId)),
 *   (_candidate, left) => (left > 0 ? null : { left }));
 * ```
 */
export function definePolicy<
  S extends AnySchema,
  const N extends string,
  const T extends PolicyTarget<S>,
  Data,
  LE,
  BE,
  R,
  C,
  const F extends readonly BookingFieldName<S>[] = readonly [],
>(
  schema: S,
  params: DefinePolicyParams<S, N, T, F>,
  makeLoad: Effect.Effect<EffectLoad<S, Data, LE, NoInfer<F[number]>>, BE, R>,
  check: (
    candidate: CandidateFor<S, T> & RequiredFields<S, NoInfer<F[number]>>,
    data: NoInfer<Data>
  ) => C & SyncResult<C>
): EffectPolicy<S, N, T, Exclude<C, null>, Data, LE, BE, R, NoInfer<F[number]>>;
/**
 * Define an Effect-native Policy with a direct `load`: an Effect, run on each Action call's fiber, under the Resource Lock.
 *
 * @param load - Runs once per Action call: does the I/O through `reads`, as Effects.
 * @param check - Runs once per candidate, with what `load` returned: `null` passes, anything else is the Violation's `detail`.
 * @returns The Policy, to pass in a Scheduler class's `policies`.
 */
export function definePolicy<
  S extends AnySchema,
  const N extends string,
  const T extends PolicyTarget<S>,
  Data,
  LE,
  C,
  const F extends readonly BookingFieldName<S>[] = readonly [],
>(
  schema: S,
  params: DefinePolicyParams<S, N, T, F>,
  load: EffectLoad<S, Data, LE, NoInfer<F[number]>>,
  check: (
    candidate: CandidateFor<S, T> & RequiredFields<S, NoInfer<F[number]>>,
    data: NoInfer<Data>
  ) => C & SyncResult<C>
): EffectPolicy<
  S,
  N,
  T,
  Exclude<C, null>,
  Data,
  LE,
  never,
  never,
  NoInfer<F[number]>
>;
export function definePolicy(
  schema: AnySchema,
  params: ErasedPolicyParams,
  ...fns:
    | readonly [check: ErasedCheck]
    | readonly [
        load: ErasedLoad | Effect.Effect<ErasedLoad, unknown, unknown>,
        check: ErasedCheck,
      ]
): AnyPlainPolicyOf<AnySchema> | AnyEffectPolicyOf<AnySchema> {
  const { appliesTo, name } = params;

  checkPolicyTargets(schema, name, appliesTo);
  const required = parseRequiresFields(schema, params);

  if (fns.length === 1) {
    return { appliesTo, check: fns[0], load: null, name, ...required };
  }

  const [load, check] = fns;

  return {
    appliesTo,
    check,
    form: "effect",
    // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- the registry holds each definition's setup error and services as `unknown`; `layer`'s type restores them.
    make: Effect.isEffect(load) ? load : Effect.succeed(load),
    name,
    ...required,
  };
}

/**
 * Build a runnable Policy. Native loaders get only the two public reads, and non-Adapter failures carry the Policy name.
 *
 * @returns The runnable Policy, failing only if setup fails.
 */
export function buildPolicy<S extends AnySchema, LE, BE, R>(
  policy: AnyPlainPolicyOf<S> | AnyEffectPolicyOf<S, LE, BE, R>
): Effect.Effect<RunnablePolicy<S>, BE, R> {
  if (policy.form !== "effect") {
    return Effect.succeed(appPolicy(policy));
  }

  const { appliesTo, check, name, requiresFields = [] } = policy;

  return Effect.map(policy.make, (load): RunnablePolicy<S> => ({
    appliesTo,
    check,
    load: ({ getBooking, listBookings }, ctx) =>
      Effect.suspend(() =>
        // SAFETY: the pass adds `fields` to `ctx` exactly when the Policy requires some.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the registry erases which ones.
        load({ ...ctx, reads: { getBooking, listBookings } } as never)
      ).pipe(
        Effect.mapError((failure) =>
          isAdapterError(failure)
            ? failure
            : { _tag: "PolicyLoadError" as const, error: failure, policy: name }
        )
      ),
    name,
    requiresFields,
  }));
}
