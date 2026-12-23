import { Cause, Context, Effect } from "effect";

/** What every {@link Diagnostic} carries. */
interface DiagnosticCommon {
  /** The write Action, by name: `"book"`, `"notes.add"`. */
  readonly action: string;
  /** From 1, and up each time an outside write changed the row and fasti started over. Only on `reschedule`, `cancel`, `transition`, `blocks.update` and `blocks.delete`. */
  readonly rowAttempt?: number;
}

/** Why an after-commit Hook failed: a typed failure, a throw or rejection, or a self-interrupt. */
type HookFailure = "failure" | "defect" | "interrupt";

/** What a write Action reports about its transaction and after-commit Hooks. No ids, Developer Fields, error values or messages. */
export type Diagnostic = DiagnosticCommon &
  (
    | {
        /** The Adapter called into the transaction, holding the Resource Lock. */
        readonly phase: "transactionEntry";
        readonly outcome: "entered";
        /** From 1; more when the Adapter reran the transaction, e.g. after a deadlock. */
        readonly callbackAttempt: number;
        /** Since fasti asked for the Resource Lock, earlier attempts included. */
        readonly elapsedMs: number;
      }
    | {
        /** The transaction is over: exactly one per Resource Lock taken or tried. */
        readonly phase: "transaction";
        /** `noOp`: nothing to change, as on a repeat `cancel` or a Plugin's `NoOp`. `rowChanged`: an outside write changed the row first. */
        readonly outcome: "committed" | "noOp" | "failed" | "rowChanged";
        /** How many times the transaction was entered; 0 when it never was. */
        readonly callbackCount: number;
        /** Adapter reruns included, after-commit Hooks not. */
        readonly durationMs: number;
        /** Until the first entry: waiting for the lock, a connection and the transaction to start. Absent when `callbackCount` is 0. */
        readonly firstEntryMs?: number;
      }
    | {
        /** An after-commit Hook failed. The write is saved: don't retry it. */
        readonly phase: "afterCommit";
        readonly outcome: "failed";
        /** The transaction attempt that committed. */
        readonly callbackAttempt: number;
        readonly failure: HookFailure;
      }
  );

/** Receives each {@link Diagnostic} as it happens, never awaited: some arrive inside the transaction, so return at once. What it throws is ignored. */
export type DiagnosticHandler = (event: Diagnostic) => void;

/** The second argument of a plain-form write Action. */
export interface WriteOptions {
  /** Gets this call's diagnostics, instead of the scheduler's own `onDiagnostic`. */
  readonly onDiagnostic?: DiagnosticHandler;
}

/** The plain form's handler for one call; `null` to log through Effect's Logger. */
export const PlainHandler = Context.Reference<DiagnosticHandler | null>(
  "fasti/PlainHandler",
  { defaultValue: () => null }
);

/**
 * Classify a failed Hook without its values; a mixed cause is its defect first, then its typed failure.
 *
 * @returns The kind of failure.
 */
export function failureKind(cause: Cause.Cause<unknown>): HookFailure {
  if (Cause.hasDies(cause)) {
    return "defect";
  }

  return Cause.hasFails(cause) ? "failure" : "interrupt";
}

const messages = {
  afterCommit: "fasti: an after-commit Hook failed",
  transaction: "fasti: transaction completed",
  transactionEntry: "fasti: transaction entered",
} as const satisfies Record<Diagnostic["phase"], string>;

/**
 * Log `event` through the caller's Logger, each field as a `fasti.*` annotation next to the unit's `action`.
 *
 * @returns An Effect that logs.
 */
function log({ action, ...fields }: Diagnostic): Effect.Effect<void> {
  const message = messages[fields.phase];

  return Effect.annotateLogs(
    fields.phase === "afterCommit"
      ? Effect.logError(message)
      : Effect.logDebug(message),
    {
      action,
      ...Object.fromEntries(
        Object.entries(fields).map(([name, value]) => [`fasti.${name}`, value])
      ),
    }
  );
}

/**
 * Report `event` to the call's handler, or else to the caller's Logger. A broken destination never touches the write.
 *
 * @returns An Effect that never fails or dies.
 */
export function report(event: Diagnostic): Effect.Effect<void> {
  return Effect.flatMap(PlainHandler, (handler) =>
    handler === null
      ? log(event)
      : Effect.sync(() => {
          // An async function fits a `void` return: not awaited, but its rejection ends here.
          const notify: (event: Diagnostic) => void | Promise<void> = handler;

          Promise.resolve(notify(event)).catch(() => null);
        })
  ).pipe(
    // What the handler, or the caller's Logger, throws.
    Effect.catchDefect(() => Effect.void)
  );
}
