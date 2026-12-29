import {
  Cause,
  Clock,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Result as EffectResult,
  pipe,
} from "effect";

import type { ResourceIdOf } from "../adapter/records.js";
import type { AnySchema } from "../schema/define-schema.js";
import type { ChangeAlso } from "./booking.js";
import type { EffectLocked } from "./effect-adapter.js";
import type { AdapterError, ErasedError, Vetoed } from "./errors.js";
import { hookApplies } from "./hook.js";
import type { AnyHookOf, Committed, HookEvent } from "./hook.js";
import { RowAttempt, isRetry } from "./row-retry.js";
import type { ActionContext } from "./scheduler-service.js";
import type { CalledTarget } from "./target.js";
import { failureKind, report } from "./write-diagnostics.js";
import type { Diagnostic } from "./write-diagnostics.js";

/** What a write unit did. Done: run `also` with `context`. NoOp: skip `also` (a repeat cancel; a no-op update still returns Done, by ADR 015). */
export type Outcome<V, C> =
  | { readonly _tag: "Done"; readonly value: V; readonly context: C }
  | { readonly _tag: "NoOp"; readonly value: V };

/** An `also` context without the `tx` and `now` that `writeUnit` adds. */
export type AlsoContext<T> = Omit<T, "tx" | "now">;

/** The `also` an Action receives, in Effect form: the plain form's is adapted in `createScheduler`. */
export type EffectAlso<C, Tx, R> = (
  ctx: C & { readonly tx: Tx; readonly now: Temporal.Instant }
) => Effect.Effect<unknown, ErasedError, R>;

/** The `also` key on an Action implementation's params; the overloads in `WriteAction` type it for callers. */
export interface AlsoParam<C, Tx, R> {
  readonly also?: EffectAlso<C, Tx, R>;
}

/** What a write Action's implementation returns: its value, with `also` merged in (or wrapping a void one) when one ran. `WithAlso` types it for callers. */
export type WriteEffect<V, E, R> = Effect.Effect<
  V | { readonly also: unknown },
  E | Vetoed<unknown> | AdapterError,
  R
>;

/**
 * Which write Action a unit runs, and the Resource it locks. `action` is a name from `writeActionNames`, or `transition`.
 * A string: `WriteActionName<S>` can't be checked inside an Action generic over `S`. Names are checked where they're chosen: Hook targets by type, `defineHook` against `writeActionNames`.
 */
export interface WriteSite<S extends AnySchema> {
  readonly action: string;
  readonly resourceId: ResourceIdOf<S>;
}

/** A Hook as `writeUnit` runs it, app or Plugin: `event` is the Action's Done context with `action` and `now`. In the transaction it can't fail; after the commit its failure is reported. */
export type RunnableHook<S extends AnySchema, Tx> =
  | {
      readonly when: "inTransaction";
      readonly applies: (called: CalledTarget) => boolean;
      readonly run: (
        // oxlint-disable-next-line anti-slop/no-object-parameters -- the Action's event, typed where the Hook is written.
        event: object,
        locked: EffectLocked<S, Tx>
      ) => Effect.Effect<void>;
    }
  | {
      readonly when: "afterCommit";
      readonly applies: (called: CalledTarget) => boolean;
      // oxlint-disable-next-line anti-slop/no-object-parameters -- as above.
      readonly run: (event: object) => Effect.Effect<void, ErasedError>;
    };

/**
 * A plain Hook's throw or rejection is a defect.
 *
 * @returns The Hook in the form `writeUnit` runs.
 */
export function appHook<S extends AnySchema, Tx>(
  hook: AnyHookOf<S, Tx>
): RunnableHook<S, Tx> {
  const applies = hookApplies(hook);

  if (hook.when === "inTransaction") {
    return {
      applies,
      run: (event, locked) =>
        Effect.promise(async () => {
          // SAFETY: `event` with `tx` is the Action's HookEvent; the generic C in writeUnit can't be tied to the Action's name.
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see above.
          await hook.run({ ...event, tx: locked.tx } as HookEvent<S, Tx>);
        }),
      when: hook.when,
    };
  }

  return {
    applies,
    run: (event) =>
      Effect.promise(async () => {
        // SAFETY: `event` is the Action's HookEvent without `tx` (see above).
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see above.
        await hook.run(event as Committed<HookEvent<S, Tx>>);
      }),
    when: hook.when,
  };
}

/**
 * The target a call matches: its Action, or for a `transition` the edge it moved along.
 *
 * @returns The matched target.
 */
function calledTarget(
  action: WriteSite<AnySchema>["action"],
  // oxlint-disable-next-line anti-slop/no-object-parameters -- an Action's own Done context.
  context: object
): CalledTarget {
  if (action !== "transition") {
    return action;
  }

  // SAFETY: a `transition`'s Done context is a ChangeAlso without `tx`/`now`.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see above.
  const { booking, previous } = context as AlsoContext<
    ChangeAlso<AnySchema, unknown>
  >;

  return { from: previous.status, to: booking.status };
}

/** What the Resource Lock resolves with: the {@link Outcome}'s tag, the Action's value, and the after-commit Hooks to run once the unit has committed. */
interface CompletedUnit<V> {
  readonly _tag: Outcome<unknown, unknown>["_tag"];
  readonly value: V;
  readonly afterCommit: Effect.Effect<void>;
}

/** How a transaction can end. */
type TransactionOutcome = Extract<
  Diagnostic,
  { readonly phase: "transaction" }
>["outcome"];

/**
 * How the unit ended, from the Exit of the Resource Lock itself: work that succeeded may still fail to commit.
 *
 * @returns The outcome to report.
 */
function transactionOutcome(
  exit: Exit.Exit<CompletedUnit<unknown>, unknown>
): TransactionOutcome {
  if (Exit.isSuccess(exit)) {
    return exit.value._tag === "Done" ? "committed" : "noOp";
  }

  const found = Cause.findError(exit.cause);

  return EffectResult.isSuccess(found) && isRetry(found.success)
    ? "rowChanged"
    : "failed";
}

/**
 * Milliseconds since `startedAt`, on the caller's Clock: its monotonic time, which a system clock change can't move.
 *
 * @returns An Effect of the elapsed time.
 */
function msSince(startedAt: bigint): Effect.Effect<number> {
  return Effect.map(
    Clock.monotonicTimeNanos,
    (now) => Number(now - startedAt) / 1e6
  );
}

/**
 * Run `work` under the Resource Lock, then `also` and the in-transaction Hooks on the same unit when something changed, then the after-commit Hooks: the one place `also` and Hooks run (ADR 015, ADR 017), and the one place a write reports its {@link Diagnostic}s.
 *
 * @returns An Effect of `work`'s value, with `also`'s value merged in when one ran; it fails with `work`'s failure, `Vetoed` or `AdapterError`.
 */
export function writeUnit<S extends AnySchema, Tx, V, C extends object, E, R>(
  ctx: ActionContext<S, Tx>,
  site: WriteSite<S>,
  work: (
    locked: EffectLocked<S, Tx>,
    now: Temporal.Instant
  ) => Effect.Effect<Outcome<V, C>, E>,
  also: EffectAlso<C, Tx, R> | undefined
): WriteEffect<V, E, R> {
  // `callbacks` collects the fibers that run the Adapter's callback, one per attempt.
  const observed = Effect.fnUntraced(function* writeUnitObserved(
    callbacks: Set<Fiber.Fiber<unknown, unknown>>
  ) {
    yield* ctx.admitWrite;

    const rowAttempt = yield* RowAttempt;

    const common = {
      action: site.action,
      ...(rowAttempt !== null && { rowAttempt }),
    };

    const startedAt = yield* Clock.monotonicTimeNanos;
    let callbackCount = 0;
    let firstEntryMs: number | undefined;

    const unit = ctx.adapter.withResourceLock(site.resourceId, (locked) =>
      Effect.gen(function* writeUnitRun() {
        callbacks.add(yield* Effect.fiber);

        // Read once, first: the work, `also` and the Hooks see the same `now`.
        const now = Temporal.Instant.fromEpochMilliseconds(
          yield* Clock.currentTimeMillis
        );

        const elapsedMs = yield* msSince(startedAt);

        callbackCount += 1;
        firstEntryMs ??= elapsedMs;

        // By value: a rerun counts up before the committed attempt's Hooks run.
        const callbackAttempt = callbackCount;

        yield* report({
          ...common,
          callbackAttempt,
          elapsedMs,
          outcome: "entered",
          phase: "transactionEntry",
        });

        const outcome = yield* work(locked, now);

        if (outcome._tag === "NoOp") {
          return {
            _tag: "NoOp",
            afterCommit: Effect.void,
            value: outcome.value,
          } as const;
        }

        yield* locked.ensureOpen;

        const value =
          also === undefined
            ? outcome.value
            : yield* also({ ...outcome.context, now, tx: locked.tx }).pipe(
                // A failure fails the unit, so the Adapter rolls fasti's write back.
                Effect.mapError((reason): Vetoed<unknown> => ({
                  _tag: "Vetoed",
                  reason,
                })),
                Effect.map((alsoValue) =>
                  outcome.value === undefined
                    ? { also: alsoValue }
                    : { ...outcome.value, also: alsoValue }
                )
              );

        const called = calledTarget(site.action, outcome.context);
        // The Plugins' Hooks come first in ctx.hooks.
        const applying = ctx.hooks.filter((hook) => hook.applies(called));

        // Each Action's Done context is its `also` context without `tx`/`now`: with these, its HookEvent minus `tx`.
        const event = { ...outcome.context, action: site.action, now };

        // A throw is a defect: it rolls the unit back, and the Action rejects with it. `run` is called only once `ensureOpen` passes: a Plugin's Hook starts on the call.
        yield* pipe(
          applying,
          Effect.forEach((hook) =>
            hook.when === "inTransaction"
              ? Effect.flatMap(locked.ensureOpen, () => hook.run(event, locked))
              : Effect.void
          )
        );

        // Built here, run once the unit has committed: a failure is reported, and the next Hook still runs.
        const afterCommit = pipe(
          applying,
          Effect.forEach((hook) =>
            hook.when === "afterCommit"
              ? hook.run(event).pipe(
                  // A failure, defect or self-interrupt: the unit runs detached, so a caller's interrupt never gets here. Only its kind is reported: the cause may hold a provider's data.
                  Effect.catchCause((cause) =>
                    report({
                      ...common,
                      callbackAttempt,
                      failure: failureKind(cause),
                      outcome: "failed",
                      phase: "afterCommit",
                    })
                  )
                )
              : Effect.void
          ),
          Effect.asVoid
        );

        return { _tag: "Done", afterCommit, value } as const;
      })
    );

    const { afterCommit, value } = yield* unit.pipe(
      Effect.onExit((exit) =>
        Effect.flatMap(msSince(startedAt), (durationMs) =>
          report({
            ...common,
            callbackCount,
            durationMs,
            ...(firstEntryMs !== undefined && { firstEntryMs }),
            outcome: transactionOutcome(exit),
            phase: "transaction",
          })
        )
      ),
      // A write that `also` or a Hook makes isn't an attempt at this row.
      Effect.provideService(RowAttempt, null)
    );

    yield* Effect.provideService(afterCommit, RowAttempt, null);

    return value;
  });

  return Effect.gen(function* writeUnitDetached() {
    const callbacks = new Set<Fiber.Fiber<unknown, unknown>>();

    const result = yield* Deferred.make<
      V | { readonly also: unknown },
      E | Vetoed<unknown> | AdapterError
    >();

    // Detached: interrupting the caller stops the wait, not the unit or its after-commit Hooks (ADR 017). Admitted on this fiber, so only its exit ends the admission.
    yield* observed(callbacks).pipe(
      Effect.annotateLogs({ action: site.action }),
      Deferred.into(result),
      // The caller has its answer. A callback the transaction ended without still uses the Hooks' services, so the admission lasts until it stops.
      Effect.flatMap(() => Fiber.awaitAll(callbacks)),
      Effect.forkDetach
    );

    return yield* Deferred.await(result);
  });
}
