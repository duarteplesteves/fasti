import { Effect, Predicate } from "effect";
import type { Context } from "effect";

import { checked } from "../core/result.js";
import type { InvalidParams, Issue, Result } from "../core/result.js";
import type { AnyColumn } from "../schema/column.js";
import type { AnySchema } from "../schema/define-schema.js";
import type { FieldValue } from "./booking.js";
import type { EffectReads } from "./effect-adapter.js";
import type {
  AdapterError,
  PolicyLoadError,
  PolicyViolation,
} from "./errors.js";
import type {
  AnyPlainPolicyOf,
  Candidate,
  LoadContext,
  PolicyReads,
  Violation,
  ViolationOf,
} from "./policy.js";
import { attempt, promisedVerb } from "./promise-crossing.js";
import type { ActionContext } from "./scheduler-service.js";
import { isNamedTarget, matchesTarget } from "./target.js";
import type { CalledTarget, PolicyTarget } from "./target.js";

/** What a Policy's `load` gets besides fasti's reads: the candidate's Resource and range, and the unit's `now`. */
export interface LoadArgs<S extends AnySchema> {
  readonly resourceId: LoadContext<S>["resourceId"];
  readonly from: Temporal.Instant;
  readonly to: Temporal.Instant;
  readonly now: Temporal.Instant;
}

/** Developer Field values by name. */
type Values = Readonly<Record<string, FieldValue>>;

/** How a `load` fails: a read's `AdapterError`, or an Effect-native `load`'s own failure, named. */
export type LoadError = AdapterError | PolicyLoadError;

/** A Policy as the pass runs it, the app's and the Plugins' alike: `load` is an Effect over the unit's reads. */
export interface RunnablePolicy<S extends AnySchema> {
  readonly name: string;
  readonly appliesTo: readonly PolicyTarget<S>[];
  /** The Developer Fields it gets as `fields`, in `load` and `check`; with none, neither gets `fields`. */
  readonly requiresFields: readonly string[];
  readonly load:
    | ((
        reads: EffectReads<S>,
        ctx: LoadArgs<S>
      ) => Effect.Effect<unknown, LoadError>)
    | null;
  // oxlint-disable-next-line anti-slop/no-unknown-returns -- each Policy's own `D`, opaque to the registry.
  readonly check: (candidate: never, data: never) => unknown;
}

/**
 * `target` as `relax` issues name it.
 *
 * @returns The target's name, or `<from> → <to>` for a Transition edge.
 */
function label(target: CalledTarget): string {
  return isNamedTarget(target) ? target : `${target.from} → ${target.to}`;
}

/**
 * The Policies `target` runs: the Plugins' first, then the developer's, in registration order.
 *
 * @returns The Policies, in run order.
 */
export function applicable<S extends AnySchema, Tx>(
  ctx: ActionContext<S, Tx>,
  target: CalledTarget
): readonly RunnablePolicy<S>[] {
  return [...ctx.pluginPolicies, ...ctx.policies].filter((policy) =>
    policy.appliesTo.some((t) => matchesTarget(t, target))
  );
}

/**
 * fasti's Effect reads as the Promises `load` gets, run with the caller's services.
 *
 * @returns The reads in Promise form.
 */
function promiseReads<S extends AnySchema>(
  reads: EffectReads<S>,
  services: Context.Context<never>,
  signal: AbortSignal
): PolicyReads<S> {
  return {
    getBooking: promisedVerb(reads.getBooking, services, signal),
    listBookings: promisedVerb(reads.listBookings, services, signal),
  };
}

/**
 * Run a plain Policy on fasti's reads. An AdapterError rejection stays a failure; any other rejection is a defect.
 *
 * @returns The Policy in the form the Policy pass runs.
 */
export function appPolicy<S extends AnySchema>(
  policy: AnyPlainPolicyOf<S>
): RunnablePolicy<S> {
  const { appliesTo, check, load, name, requiresFields = [] } = policy;

  return {
    appliesTo,
    check,
    load:
      load &&
      ((reads, ctx) =>
        Effect.flatMap(Effect.context(), (services) =>
          attempt(
            async (signal) =>
              await load(
                // SAFETY: the pass adds `fields` to `ctx` exactly when the Policy requires some.
                // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the registry erases which ones.
                {
                  ...ctx,
                  reads: promiseReads(reads, services, signal),
                } as never
              )
          )
        )),
    name,
    requiresFields,
  };
}

/** A Policy with what its `load` returned. */
interface Loaded<S extends AnySchema> {
  readonly policy: RunnablePolicy<S>;
  readonly data: unknown;
  /** The proposed values of the fields it requires; `null` when it requires none. */
  readonly fields: Values | null;
}

/**
 * The part of `proposed` that `policy` may see. Frozen: `load` and every `check` share it.
 *
 * @returns The values of the fields it requires, or `null` when it requires none.
 */
function requiredOf<S extends AnySchema>(
  { requiresFields }: RunnablePolicy<S>,
  proposed: Values
): Values | null {
  return requiresFields.length === 0
    ? null
    : Object.freeze(
        Object.fromEntries(
          requiresFields.map((name) => [name, proposed[name] ?? null])
        )
      );
}

/**
 * `base` as a Policy sees it.
 *
 * @returns `base`, with `fields` added when the Policy requires some.
 */
function withFields<T extends object>(base: T, fields: Values | null): T {
  return fields === null ? base : { ...base, fields };
}

/**
 * Run each Policy's `load` once, in order, on the fields of `proposed` it requires. A failing read is `AdapterError`, an Effect-native `load`'s own failure `PolicyLoadError`; any other throw is a defect.
 *
 * @returns An Effect of each Policy with its loaded data, in order; it fails with `AdapterError` or `PolicyLoadError`.
 */
export function loadPolicies<S extends AnySchema>(
  reads: EffectReads<S>,
  policies: readonly RunnablePolicy<S>[],
  ctx: LoadArgs<S>,
  proposed: Values
): Effect.Effect<readonly Loaded<S>[], LoadError> {
  // Effect.forEach runs them in order, one at a time.
  return Effect.forEach(policies, (policy) => {
    const fields = requiredOf(policy, proposed);

    return policy.load === null
      ? Effect.succeed({ data: undefined, fields, policy })
      : Effect.map(policy.load(reads, withFields(ctx, fields)), (data) => ({
          data,
          fields,
          policy,
        }));
  });
}

/** `relax` as an Action's implementation receives it: typed for callers by the Action, unparsed here, since plain-JS callers get past the types. */
export interface UnparsedRelax {
  readonly relax?: unknown;
}

/**
 * `params.relax`, parsed: `undefined` when absent, else names of Policies in `policies`; issues at `relax` or each bad index otherwise. Runs before any Adapter call.
 *
 * @returns The Policy names, `undefined` when `relax` is absent, or `InvalidParams` when it isn't an array of names that apply to `target`.
 */
export function parseRelax<S extends AnySchema>(
  policies: readonly RunnablePolicy<S>[],
  target: CalledTarget,
  { relax }: UnparsedRelax
): Result<readonly string[] | undefined, InvalidParams> {
  if (relax === undefined) {
    return { ok: true, value: undefined };
  }

  if (!Array.isArray(relax)) {
    return {
      error: {
        _tag: "InvalidParams",
        issues: [
          {
            message: "relax must be an array of Policy names",
            path: ["relax"],
          },
        ],
      },
      ok: false,
    };
  }

  const entries: readonly unknown[] = relax;

  const named = entries.map(
    (entry) => policies.find((p) => p.name === entry)?.name
  );

  return checked(
    named.flatMap((name, i) =>
      name === undefined
        ? [
            {
              message: `relax: ${String(entries[i])} is not a Policy that applies to ${label(target)}`,
              path: ["relax", i],
            },
          ]
        : []
    ),
    () => named.filter((name) => name !== undefined)
  );
}

/** Each Developer Field kind: whether a value is one, and how a message names it. */
const kinds: Readonly<
  Record<
    AnyColumn["kind"],
    { readonly name: string; readonly is: (value: FieldValue) => boolean }
  >
> = {
  boolean: { is: Predicate.isBoolean, name: "a boolean" },
  instant: {
    is: (value) => value instanceof Temporal.Instant,
    name: "a Temporal.Instant",
  },
  integer: { is: Number.isSafeInteger, name: "a whole number" },
  text: { is: Predicate.isString, name: "a string" },
  uuid: { is: Predicate.isString, name: "a string" },
};

/**
 * Check `values` for the Developer Fields `policies` require, relaxed ones included, before any Adapter call. Messages never carry a value.
 *
 * @param missing - What a required name absent from `values` is: an issue, or `stored` when the Booking has it.
 * @returns One issue at `["fields", name]` per field that is missing or has the wrong type.
 */
export function checkRequiredFields<S extends AnySchema>(
  schema: S,
  policies: readonly RunnablePolicy<S>[],
  values: Readonly<Record<string, FieldValue>>,
  missing: "issue" | "stored"
): Issue[] {
  const names = new Set(policies.flatMap((p) => p.requiresFields));

  return [...names].flatMap((name) => {
    const field = schema.booking.fields[name];
    const value = values[name];

    if (value === undefined) {
      return missing === "stored"
        ? []
        : [
            {
              message: `fields.${name} is required by a Policy`,
              path: ["fields", name],
            },
          ];
    }

    // `undefined` only on a hand-built Policy: definePolicy checks the names.
    return field === undefined ||
      (value === null ? !field.required : kinds[field.type.kind].is(value))
      ? []
      : [
          {
            message: `fields.${name} must be ${kinds[field.type.kind].name}${field.required ? "" : " or null"}`,
            path: ["fields", name],
          },
        ];
  });
}

/** The broken Policies, split by `relax`. */
interface Judged {
  readonly violations: Violation<string, unknown>[];
  readonly waived: Violation<string, unknown>[];
}

/**
 * Every loaded Policy's Violation for `candidate`, in order, split by `relax`. A throw in `check` is a defect.
 *
 * @returns The broken Policies' Violations, split into unrelaxed and relaxed.
 */
export function judge<S extends AnySchema>(
  loaded: readonly Loaded<S>[],
  candidate: Candidate<S>,
  relax: readonly string[]
): Judged {
  const broken = loaded.flatMap(({ data, fields, policy }) => {
    const seen = withFields(candidate, fields);
    // SAFETY: `applicable` picked this Policy for `candidate.action`, so it takes this candidate; `data` came from its own `load`.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the registry erases each Policy's candidate and Data types.
    const detail = policy.check(seen as never, data as never);

    return detail === null ? [] : [{ detail, policy: policy.name }];
  });

  return {
    violations: broken.filter((v) => !relax.includes(v.policy)),
    waived: broken.filter((v) => relax.includes(v.policy)),
  };
}

/**
 * Load and check every Policy in `policies` for `candidate`, under the lock, after the Invariants (ADR 014). Every one runs, relaxed ones too: fails `PolicyViolation` with the unrelaxed broken ones, else succeeds with the relaxed broken ones (`waived`).
 *
 * @param proposed - The Developer Field values the write would store; each Policy sees only the ones it requires.
 * @returns An Effect of the relaxed Violations; it fails with `PolicyViolation`, `AdapterError` or `PolicyLoadError`.
 */
export function enforcePolicies<
  S extends AnySchema,
  P extends RunnablePolicy<S>,
>(
  reads: EffectReads<S>,
  policies: readonly P[],
  candidate: Candidate<S>,
  relax: readonly string[],
  proposed: Values
): Effect.Effect<
  ViolationOf<P>[],
  PolicyViolation<ViolationOf<P>> | LoadError
> {
  const { now } = candidate;

  // `load` gets the candidate's range, or on `cancel` and a Transition the stored Booking's.
  const { end, resourceId, start } =
    candidate.action === "cancel" || candidate.action === "transition"
      ? candidate.booking
      : candidate;

  return Effect.flatMap(
    loadPolicies(
      reads,
      policies,
      { from: start, now, resourceId, to: end },
      proposed
    ),
    (loaded) => {
      // SAFETY: each Violation carries the name and `check` result of one of `policies`.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- judge works over the erased registry.
      const { violations, waived } = judge(loaded, candidate, relax) as {
        readonly violations: ViolationOf<P>[];
        readonly waived: ViolationOf<P>[];
      };

      const [first, ...rest] = violations;

      return first === undefined
        ? Effect.succeed(waived)
        : Effect.fail<PolicyViolation<ViolationOf<P>>>({
            _tag: "PolicyViolation",
            violations: [first, ...rest],
          });
    }
  );
}
