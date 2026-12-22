import { Effect } from "effect";

import type { ListBookingsQuery } from "../adapter/contract.js";
import type { BookingId } from "../core/types.js";
import type { AnySchema } from "../schema/define-schema.js";
import type { Booking } from "./booking.js";
import type { AdapterError, ErasedError, PolicyLoadError } from "./errors.js";
import { checkPolicyTargets } from "./policy.js";
import type {
  AnyPlainPolicyOf,
  CandidateFor,
  DefinePolicyParams,
  LoadContext,
  Policy,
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

/** An Effect-native `load`: runs on the caller's fiber, so its Clock, span and log annotations; it needs no services. */
export type EffectLoad<S extends AnySchema, Data, E> = (
  ctx: EffectLoadContext<S>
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
> {
  readonly form: "effect";
  readonly name: N;
  readonly appliesTo: readonly [T, ...T[]];
  readonly make: Effect.Effect<EffectLoad<S, Data, LE>, BE, R>;
  readonly check: (candidate: CandidateFor<S, T>, data: Data) => D | null;
}

/** Any Effect-native Policy over `S`, as the registry holds it. */
export interface AnyEffectPolicyOf<S extends AnySchema> {
  readonly form: "effect";
  readonly name: string;
  readonly appliesTo: readonly PolicyTarget<S>[];
  readonly make: Effect.Effect<
    (ctx: EffectLoadContext<S>) => Effect.Effect<unknown, unknown>,
    unknown,
    unknown
  >;
  // oxlint-disable-next-line anti-slop/no-unknown-returns -- each Policy's own `D`, opaque to the registry.
  readonly check: (candidate: never, data: never) => unknown;
}

/** An Effect-native Policy once its Layer has built it: `load` is ready to run. */
export interface BuiltEffectPolicy<S extends AnySchema> extends Omit<
  AnyEffectPolicyOf<S>,
  "make"
> {
  readonly load: (
    ctx: EffectLoadContext<S>
  ) => Effect.Effect<unknown, ErasedError>;
}

/** A Policy's `check`, erased. */
type ErasedCheck = AnyEffectPolicyOf<AnySchema>["check"];

/** An Effect-native `load`, erased. */
type ErasedLoad = BuiltEffectPolicy<AnySchema>["load"];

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
>(
  schema: S,
  params: DefinePolicyParams<S, N, T>,
  check: (candidate: CandidateFor<S, T>) => C & SyncResult<C>
): Policy<S, N, T, Exclude<C, null>, undefined>;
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
>(
  schema: S,
  params: DefinePolicyParams<S, N, T>,
  makeLoad: Effect.Effect<EffectLoad<S, Data, LE>, BE, R>,
  check: (
    candidate: CandidateFor<S, T>,
    data: NoInfer<Data>
  ) => C & SyncResult<C>
): EffectPolicy<S, N, T, Exclude<C, null>, Data, LE, BE, R>;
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
>(
  schema: S,
  params: DefinePolicyParams<S, N, T>,
  load: EffectLoad<S, Data, LE>,
  check: (
    candidate: CandidateFor<S, T>,
    data: NoInfer<Data>
  ) => C & SyncResult<C>
): EffectPolicy<S, N, T, Exclude<C, null>, Data, LE, never, never>;
export function definePolicy(
  schema: AnySchema,
  params: DefinePolicyParams<AnySchema, string, PolicyTarget<AnySchema>>,
  ...fns:
    | readonly [check: ErasedCheck]
    | readonly [
        load: ErasedLoad | Effect.Effect<ErasedLoad, unknown, unknown>,
        check: ErasedCheck,
      ]
): AnyPlainPolicyOf<AnySchema> | AnyEffectPolicyOf<AnySchema> {
  const { appliesTo, name } = params;

  checkPolicyTargets(schema, name, appliesTo);

  if (fns.length === 1) {
    return { appliesTo, check: fns[0], load: null, name };
  }

  const [load, check] = fns;

  return {
    appliesTo,
    check,
    form: "effect",
    // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- the registry holds each definition's setup error and services as `unknown`; `layer`'s type restores them.
    make: Effect.isEffect(load) ? load : Effect.succeed(load),
    name,
  };
}

/**
 * Build a Policy for its Layer: an Effect-native one's `make` runs once, with the Layer's services; a plain one passes through.
 *
 * @returns An Effect of the Policy, ready to bind; it fails as `make` does.
 */
export function buildPolicy<S extends AnySchema>(
  policy: AnyPlainPolicyOf<S> | AnyEffectPolicyOf<S>
): Effect.Effect<AnyPlainPolicyOf<S> | BuiltEffectPolicy<S>, unknown, unknown> {
  if (policy.form !== "effect") {
    return Effect.succeed(policy);
  }

  // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- the registry holds each definition's setup error and services as `unknown`; `layer`'s type restores them.
  const { appliesTo, check, make, name } = policy;

  // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- the registry holds each definition's setup error and services as `unknown`; `layer`'s type restores them.
  return Effect.map(make, (load) => ({
    appliesTo,
    check,
    form: "effect" as const,
    // SAFETY: `load` fails with this Policy's own error, which the registry erases; PolicyLoadError carries it as it came.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see above.
    load: load as BuiltEffectPolicy<S>["load"],
    name,
  }));
}
