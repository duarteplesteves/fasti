import { Predicate } from "effect";

import type { ListBookingsQuery } from "../adapter/contract.js";
import type { FieldValues, ResourceIdOf } from "../adapter/records.js";
import type { BookingId } from "../core/types.js";
import type { AnySchema, TransitionEdge } from "../schema/define-schema.js";
import type { Booking } from "./booking.js";
import type { AnyEffectPolicyOf, LoadErrorOf } from "./effect-policy.js";
import type { PolicyViolation } from "./errors.js";
import type { PlainResult, SyncResult } from "./result-guards.js";
import {
  checkEdgeTargets,
  isNamedTarget,
  isBookingActionName,
} from "./target.js";
import type { BookingActionName, PolicyTarget } from "./target.js";

/** What `book` asks a Policy about. */
export interface BookCandidate<S extends AnySchema> {
  readonly action: "book";
  readonly resourceId: ResourceIdOf<S>;
  readonly start: Temporal.Instant;
  readonly end: Temporal.Instant;
  /** The Clock's time, read once on the unit: `also` sees the same. */
  readonly now: Temporal.Instant;
}

/** What `reschedule` asks a Policy about: the destination Resource and range, and the stored Booking. */
export interface RescheduleCandidate<S extends AnySchema> {
  readonly action: "reschedule";
  /** The Resource the Booking moves to: the stored one when the call names none. */
  readonly resourceId: ResourceIdOf<S>;
  readonly start: Temporal.Instant;
  readonly end: Temporal.Instant;
  /** The Booking as stored, before the move. */
  readonly previous: Booking<S>;
  /** The Clock's time, read once on the unit: `also` sees the same. */
  readonly now: Temporal.Instant;
}

/** What `cancel` asks a Policy about: the stored Booking, before it is cancelled. */
export interface CancelCandidate<S extends AnySchema> {
  readonly action: "cancel";
  readonly booking: Booking<S>;
  /** The Clock's time, read once on the unit: `also` sees the same. */
  readonly now: Temporal.Instant;
}

/** What `transition` asks a Policy about, per edge `E`: the stored Booking, still in `from`. */
export type TransitionCandidate<
  S extends AnySchema,
  E extends TransitionEdge<S> = Edge<S>,
> = E extends unknown
  ? {
      readonly action: "transition";
      readonly booking: Booking<S>;
      readonly from: E["from"];
      readonly to: E["to"];
      /** The Clock's time, read once on the unit: `also` sees the same. */
      readonly now: Temporal.Instant;
    }
  : never;

interface ActionCandidates<S extends AnySchema> {
  readonly book: BookCandidate<S>;
  readonly reschedule: RescheduleCandidate<S>;
  readonly cancel: CancelCandidate<S>;
}

/** One candidate per call, discriminated on `action`. */
export type Candidate<S extends AnySchema> =
  | ActionCandidates<S>[BookingActionName]
  | TransitionCandidate<S>;

/** Each declared edge (never into `cancelled`) on its own: one `{ from, to }` per pair. */
export type Edge<S extends AnySchema> =
  TransitionEdge<S> extends infer E
    ? E extends { readonly from: infer From; readonly to: infer To }
      ? To extends unknown
        ? { readonly from: From; readonly to: To }
        : never
      : never
    : never;

/** The declared edges an edge target `T` names. */
type EdgesOf<S extends AnySchema, T> = T extends {
  readonly to: infer To;
}
  ? Extract<
      Edge<S>,
      T extends { readonly from: infer From }
        ? { readonly from: From; readonly to: To }
        : { readonly to: To }
    >
  : never;

/** The candidates a Policy with targets `T` sees: narrowed to its Actions and edges. */
export type CandidateFor<
  S extends AnySchema,
  T extends PolicyTarget<S>,
> = T extends BookingActionName
  ? ActionCandidates<S>[T]
  : TransitionCandidate<S, EdgesOf<S, T>>;

/** The names of the Booking Developer Fields of `S`: what `requiresFields` takes. */
export type BookingFieldName<S extends AnySchema> =
  keyof S["booking"]["fields"] & string;

/** The proposed values for a Policy's selected Booking Developer Fields. */
export type FieldProjection<
  S extends AnySchema,
  K extends BookingFieldName<S>,
> = Readonly<Pick<FieldValues<S["booking"]["fields"]>, K>>;

/** What `requiresFields: K[]` adds to `load`'s context and `check`'s candidate: the proposed values of those Developer Fields, and no others. Nothing when `K` is `never`. */
export type RequiredFields<
  S extends AnySchema,
  K extends BookingFieldName<S>,
> = [K] extends [never]
  ? unknown
  : {
      /** The values the Booking would have: a nullable field is `null` when unset, never missing. */
      readonly fields: FieldProjection<S, K>;
    };

/** `fields` as an erased Policy sees it: every {@link RequiredFields} accepts it. */
export interface ErasedFields {
  readonly fields: never;
}

/** fasti's reads, as Promises: a database failure rejects with `AdapterError`. No `tx`: they run on fasti's unit. */
export interface PolicyReads<S extends AnySchema> {
  readonly getBooking: (id: BookingId) => Promise<Booking<S> | null>;
  readonly listBookings: (query: ListBookingsQuery<S>) => Promise<Booking<S>[]>;
}

/** What `load` gets: the candidate's Resource and range (on `cancel`, the stored Booking's), the unit's `now`, and fasti's reads. */
export interface LoadContext<S extends AnySchema> {
  readonly resourceId: ResourceIdOf<S>;
  readonly from: Temporal.Instant;
  readonly to: Temporal.Instant;
  readonly now: Temporal.Instant;
  readonly reads: PolicyReads<S>;
}

/** A copy must not be able to change the fields expected by the original callbacks. */
export class PolicyDeclaration<K extends string> {
  readonly #fields: readonly K[] | undefined;

  /** Keep the validated names immutable through registration and Layer setup. */
  constructor(fields: readonly K[] | undefined) {
    this.#fields = fields && Object.freeze(fields);
  }

  /** A spread, even one that drops requiresFields altogether, must not inherit the original callbacks' contract. */
  static check(policy: { readonly name: string }): void {
    if (!(#fields in policy)) {
      throw new TypeError(
        `fasti: pass Policy ${policy.name} directly from definePolicy, not a copy`
      );
    }
  }

  /** The Developer Fields the callbacks require; undefined when they require none. */
  get requiresFields(): readonly K[] | undefined {
    return this.#fields;
  }
}

/** A defined Policy. `load` is `null` when the definition had none, so `Data` is `undefined`. `K` is the Developer Fields it requires. */
export interface Policy<
  S extends AnySchema,
  N extends string,
  T extends PolicyTarget<S>,
  D,
  Data,
  K extends BookingFieldName<S> = never,
> extends PolicyDeclaration<K> {
  readonly name: N;
  readonly appliesTo: readonly [T, ...T[]];
  readonly load:
    | ((ctx: LoadContext<S> & RequiredFields<S, K>) => Data | Promise<Data>)
    | null;
  readonly check: (
    candidate: CandidateFor<S, T> & RequiredFields<S, K>,
    data: Data
  ) => D | null;
}

/** Any plain Policy over schema `S`: what `createScheduler`'s `policies` takes. `form` is absent, so an Effect-native Policy doesn't fit. */
export interface AnyPlainPolicyOf<
  S extends AnySchema,
> extends PolicyDeclaration<string> {
  readonly form?: never;
  readonly name: string;
  readonly appliesTo: readonly PolicyTarget<S>[];
  // oxlint-disable-next-line anti-slop/no-unknown-returns -- each Policy's own `Data`, opaque to the registry.
  readonly load: ((ctx: LoadContext<S> & ErasedFields) => unknown) | null;
  // oxlint-disable-next-line anti-slop/no-unknown-returns -- each Policy's own `D`, opaque to the registry.
  readonly check: (candidate: never, data: never) => unknown;
}

/** Any Policy over schema `S`, plain or Effect-native, as the registry holds it. */
export type AnyPolicyOf<S extends AnySchema> =
  | AnyPlainPolicyOf<S>
  | AnyEffectPolicyOf<S>;

/** What a broken Policy reports. */
export interface Violation<N extends string, D> {
  readonly policy: N;
  readonly detail: D;
}

/** The Violation Policy `P` reports, by its name and `detail`. */
export type ViolationOf<P> = P extends {
  readonly name: infer N extends string;
  readonly check: (candidate: never, data: never) => infer R;
}
  ? Violation<N, Exclude<R, null>>
  : never;

/** Whether a target in union `T` names `A`: an Action by name, an edge by `{ to }` or by `{ from, to }`. */
type Matches<T, A> = A extends string
  ? A extends T
    ? true
    : false
  : A extends { readonly from: infer From; readonly to: infer To }
    ? true extends (
        T extends { readonly to: To }
          ? T extends { readonly from: infer F }
            ? From extends F
              ? true
              : false
            : true
          : false
      )
      ? true
      : false
    : false;

/** The Policies in union `P` that apply to `A`: an Action, or a union of declared edges (any of them). */
type Applies<P, A> = P extends {
  readonly appliesTo: readonly (infer T)[];
}
  ? true extends (A extends unknown ? Matches<T, A> : never)
    ? P
    : never
  : never;

/** Every Violation `A` (an Action, or declared edges) can report: each applicable Policy's in union `P`. */
export type ViolationFor<P, A> = ViolationOf<Applies<P, A>>;

/** Every `PolicyLoadError` `A` (an Action, or declared edges) can fail with: each applicable Effect-native Policy's, relaxed or not. */
export type LoadErrorFor<P, A> = LoadErrorOf<Applies<P, A>>;

/** The Developer Fields the Policies in union `P` require; `string` for a Policy whose own are no longer known. */
type RequiredNamesOf<P> = P extends PolicyDeclaration<infer K> ? K : never;

/** Every Developer Field `A` (an Action) requires: each applicable Policy's in union `P`, relaxed or not. */
export type RequiredNamesFor<P, A> = RequiredNamesOf<Applies<P, A>>;

/** The names a `relax` value `X` may list; `never` without `relax`. */
export type RelaxedNames<X> = X extends readonly (infer N)[] ? N : never;

/**
 * `true` when every tuple in `X` has a required entry, before any optional or rest one, that can only be the name `N`.
 * Otherwise `false`, or `boolean` when only some of the tuples do.
 */
type SurelyIncludes<X, N> = X extends readonly [infer H, ...infer Rest]
  ? [H, N] extends [N, H]
    ? true
    : SurelyIncludes<Rest, N>
  : false;

/** The Violations in union `W` that can still refuse the call: those whose Policy `X` doesn't surely relax. */
type Unrelaxed<W, X> =
  W extends Violation<string, unknown>
    ? [SurelyIncludes<X, W["policy"]>] extends [true]
      ? never
      : W
    : never;

/** `V` with `Waived` added; a repeat cancel ran no Policy, so it never carries it. */
type AddWaived<V, Waived> = V extends { readonly alreadyCancelled: true }
  ? V
  : V & Waived;

/** The value with `waived` added exactly when `relax` was passed (optional when it may be `undefined`): the relaxed Policies' Violations. */
export type WithWaived<V, W extends Violation<string, unknown>, X> = [
  X,
] extends [undefined]
  ? V
  : undefined extends X
    ? AddWaived<
        V,
        {
          readonly waived?: readonly Extract<
            W,
            { readonly policy: RelaxedNames<X> }
          >[];
        }
      >
    : AddWaived<
        V,
        {
          readonly waived: readonly Extract<
            W,
            { readonly policy: RelaxedNames<X> }
          >[];
        }
      >;

/** `PolicyViolation` of the applicable Policies `W` that `X` doesn't surely relax; `never` when it relaxes them all. */
export type PolicyErrorOf<W extends Violation<string, unknown>, X> = [
  Unrelaxed<W, X>,
] extends [never]
  ? never
  : PolicyViolation<Unrelaxed<W, X>>;

/** Duplicate names in a Policy tuple are a type error. */
export type UniqueNames<
  P extends readonly { readonly name: string }[],
  Seen extends string = never,
> = P extends readonly [
  infer H extends { readonly name: string },
  ...infer Rest extends readonly { readonly name: string }[],
]
  ? [H["name"]] extends [Seen]
    ? never
    : UniqueNames<Rest, Seen | H["name"]>
  : unknown;

/** Every key a callback sees must occur in every possible declaration, not just in its element type. */
type DeclaredFields<F extends readonly string[]> = {
  [K in F[number]]: SurelyIncludes<F, K>;
}[F[number]] extends true
  ? F
  : never;

/** Params of {@link definePolicy}: its name and targets. Its `load` and `check` come next, as their own arguments. */
export type DefinePolicyParams<
  S extends AnySchema,
  N extends string,
  T extends PolicyTarget<S>,
  F extends readonly BookingFieldName<S>[] = readonly [],
> = {
  /** Unique per scheduler, across the app's Policies and the installed Plugins'. */
  readonly name: N;
  /** The Actions and declared Transition edges that run it; at least one. */
  readonly appliesTo: readonly [T, ...T[]];
  /**
   * The Booking Developer Fields `load` and `check` get, as `fields`. A search for a new Booking must then pass them.
   * Only when every target is `book` or `reschedule`.
   */
  readonly requiresFields?: [T] extends ["book" | "reschedule"] ? F : never;
} & ([F[number]] extends [never]
  ? unknown
  : { readonly requiresFields: DeclaredFields<F> });

/** {@link DefinePolicyParams}, erased. */
export interface ErasedPolicyParams {
  /** Unique per scheduler. */
  readonly name: string;
  /** The Actions and declared Transition edges that run it. */
  readonly appliesTo: readonly PolicyTarget<AnySchema>[];
  /** The Developer Fields it requires; none when left out. */
  readonly requiresFields?: readonly string[];
}

/**
 * Check a Policy's `requiresFields` against `schema`, for plain-JS callers who get past the types.
 * Throws on a target other than `book` and `reschedule`, or a name that isn't a Booking Developer Field.
 *
 * @returns The `requiresFields` to put on the Policy, each name once; nothing when it requires none.
 */
function parseRequiresFields(
  schema: AnySchema,
  name: string,
  appliesTo: ErasedPolicyParams["appliesTo"],
  requiresFields: readonly string[] | undefined
): readonly string[] | undefined {
  if (requiresFields === undefined) {
    return undefined;
  }

  if (appliesTo.some((t) => t !== "book" && t !== "reschedule")) {
    throw new Error(
      `fasti: Policy ${name} can take requiresFields only when it applies to nothing but book and reschedule`
    );
  }

  if (!Array.isArray(requiresFields)) {
    throw new TypeError(
      `fasti: Policy ${name}'s requiresFields must be an array of Booking Developer Fields`
    );
  }

  const entries: readonly unknown[] = requiresFields;
  const names = new Set<string>();

  for (const field of entries) {
    if (!Predicate.isString(field)) {
      throw new TypeError(
        `fasti: Policy ${name}'s requiresFields must contain only strings`
      );
    }

    if (!Object.hasOwn(schema.booking.fields, field)) {
      throw new Error(
        `fasti: Policy ${name} requires ${field}, which isn't a Booking Developer Field`
      );
    }

    names.add(field);
  }

  return names.size === 0 ? undefined : [...names];
}

/**
 * Check a Policy's `appliesTo` against `schema`, for plain-JS callers who get past the types.
 * Throws on an empty `appliesTo`, an Action a Policy can't apply to, an undeclared edge, or `{ to }` with no declared edge into it.
 */
function checkPolicyTargets(
  schema: AnySchema,
  name: string,
  appliesTo: readonly PolicyTarget<AnySchema>[]
): void {
  if (appliesTo.length === 0) {
    throw new Error(`fasti: Policy ${name} must apply to at least one Action`);
  }

  for (const target of appliesTo) {
    if (isNamedTarget(target) && !isBookingActionName(target)) {
      throw new Error(
        `fasti: Policy ${name} applies to ${String(target)}, which isn't book, reschedule or cancel`
      );
    }
  }

  checkEdgeTargets(schema, `Policy ${name}`, appliesTo);
}

/** Validate and freeze a Policy before it can enter either registry. */
export function declarePolicy<Fns extends object>(
  schema: AnySchema,
  params: ErasedPolicyParams,
  callbacks: Fns
) {
  const { name, requiresFields } = params;
  const appliesTo = Object.freeze([...params.appliesTo]);

  checkPolicyTargets(schema, name, appliesTo);

  const policy = Object.assign(
    new PolicyDeclaration(
      parseRequiresFields(schema, name, appliesTo, requiresFields)
    ),
    { appliesTo, name },
    callbacks
  );

  Object.freeze(policy);

  return policy;
}

// Only the declaration supplies field names, never a callback annotation or the surrounding registry.

/**
 * Define a Policy over `schema`: a rule a booking must keep, reported as `PolicyViolation` when broken.
 * Without a loader, `check` gets only the candidate. With one, `load` runs once per Action call, under the Resource Lock, and
 * `check` gets what it returned. `check` is synchronous; `load` returns its data or a Promise of it, never an Effect (use
 * `definePolicy` from `@fastijs/scheduler/effect` for that).
 * With `requiresFields`, both also get the proposed values of those Developer Fields, as `fields`.
 * Throws on an empty `appliesTo`, an undeclared edge, `{ to }` with no declared edge into it, or a `requiresFields` it can't have.
 *
 * @param check - Runs once per candidate: `null` passes, anything else is the Violation's `detail`.
 * @returns The Policy, to pass in `createScheduler`'s `policies`.
 *
 * @example
 * ```ts
 * const maxDuration = definePolicy(schema, { name: "maxDuration", appliesTo: ["book", "reschedule"] },
 *   ({ start, end }) => (exceedsLimit(start, end) ? { start, end } : null));
 * ```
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
 * Define a Policy over `schema` whose `check` reads data: `load` fetches it once per Action call, under the Resource Lock.
 *
 * @param load - Runs once per Action call: does the I/O through `reads`, and returns the data or a Promise of it.
 * @param check - Runs once per candidate, with what `load` returned: `null` passes, anything else is the Violation's `detail`.
 * @returns The Policy, to pass in `createScheduler`'s `policies`.
 *
 * @example
 * ```ts
 * const maxFourPerDay = definePolicy(schema, { name: "maxFourPerDay", appliesTo: ["book"] },
 *   async ({ from, reads, resourceId }) => (await reads.listBookings({ overlapping: day(from), resourceId })).length,
 *   (_candidate, count) => (count >= 4 ? { count } : null));
 * ```
 */
export function definePolicy<
  S extends AnySchema,
  const N extends string,
  const T extends PolicyTarget<S>,
  L,
  C,
  const F extends readonly BookingFieldName<S>[] = readonly [],
>(
  schema: S,
  params: DefinePolicyParams<S, N, T, F>,
  load: (
    ctx: LoadContext<S> & RequiredFields<S, NoInfer<F[number]>>
  ) => L & PlainResult<L>,
  check: (
    candidate: CandidateFor<S, T> & RequiredFields<S, NoInfer<F[number]>>,
    data: NoInfer<Awaited<L>>
  ) => C & SyncResult<C>
): Policy<S, N, T, Exclude<C, null>, Awaited<L>, NoInfer<F[number]>>;
export function definePolicy(
  schema: AnySchema,
  params: ErasedPolicyParams,
  ...fns:
    | readonly [check: AnyPlainPolicyOf<AnySchema>["check"]]
    | readonly [
        load: NonNullable<AnyPlainPolicyOf<AnySchema>["load"]>,
        check: AnyPlainPolicyOf<AnySchema>["check"],
      ]
): AnyPlainPolicyOf<AnySchema> {
  return fns.length === 1
    ? declarePolicy(schema, params, { check: fns[0], load: null })
    : declarePolicy(schema, params, { check: fns[1], load: fns[0] });
}
