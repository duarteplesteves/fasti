import { markLockTimeout } from "./lock-timeout.js";
import { someCause } from "./retry.js";

/**
 * The first key of every fasti advisory lock ("fsti" in ASCII), so other advisory locks in the database don't collide.
 * Every Postgres Adapter locks with this key, so units through different Adapters on one Resource exclude each other.
 */
export const LOCK_NAMESPACE = 0x66_73_74_69;

/**
 * Whether a Postgres error with one of these SQLSTATEs is anywhere on the `cause` chain, on `code` (node-postgres) or `sqlState`.
 *
 * @returns `true` when `error` or a link of its `cause` chain carries one of `states`.
 */
export function hasSqlState(
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- a rejection reason is whatever was thrown.
  error: unknown,
  states: readonly string[]
): boolean {
  return someCause(error, (e) =>
    states.some(
      (state) =>
        ("code" in e && e.code === state) ||
        ("sqlState" in e && e.sqlState === state)
    )
  );
}

/**
 * A transient Postgres error: 40001 serialization_failure or 40P01 deadlock_detected.
 *
 * @returns `true` when `error` or a link of its `cause` chain carries a transient SQLSTATE.
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- a rejection reason is whatever was thrown.
export function isPgTransient(error: unknown): boolean {
  return hasSqlState(error, ["40001", "40P01"]);
}

/** The largest `lock_timeout` Postgres takes, in milliseconds. */
const MAX_LOCK_TIMEOUT_MS = 2_147_483_647;

declare const timeoutBrand: unique symbol;

type LockTimeoutMs = number & { readonly [timeoutBrand]: true };

function isLockTimeoutMs(ms: number): ms is LockTimeoutMs {
  return Number.isInteger(ms) && ms >= 1 && ms <= MAX_LOCK_TIMEOUT_MS;
}

/** Options of the Postgres Adapters. */
export interface PostgresAdapterOptions {
  /**
   * The longest to wait for the Resource Lock, in whole milliseconds, each time a unit of work asks for it.
   * Your database's own `lock_timeout` still applies when it is shorter. Past it, the Action fails with an
   * `AdapterError` whose `reason` is `"ResourceLockTimeout"`. Without it, only your database's settings limit the wait.
   */
  readonly resourceLockTimeoutMs?: number;
}

/**
 * The wait limit in `options`, checked.
 *
 * @returns The limit, or `undefined` when there is none; throws a `RangeError` on one Postgres can't take.
 */
export function parseLockTimeout({
  resourceLockTimeoutMs: ms,
}: PostgresAdapterOptions): LockTimeoutMs | undefined {
  if (ms !== undefined && !isLockTimeoutMs(ms)) {
    throw new RangeError(
      `resourceLockTimeoutMs must be a whole number of milliseconds from 1 to ${MAX_LOCK_TIMEOUT_MS}, got ${String(ms)}.`
    );
  }

  return ms;
}

/** The statements that take the Resource Lock, as one Adapter runs them in the unit's transaction. */
export interface LockStatements {
  /** Wait for the advisory lock. */
  readonly lock: () => Promise<void>;
  /** Lower the transaction's `lock_timeout` to `ms`, unless it is already shorter; resolves to the previous value, in milliseconds. */
  readonly limitWait: (
    ms: LockTimeoutMs
  ) => Promise<{ readonly previous: string } | undefined>;
  /** Set the transaction's `lock_timeout` back to `previous`. */
  readonly restoreWait: (previous: string) => Promise<void>;
}

/**
 * Take the Resource Lock, waiting at most `timeoutMs` when there is one. `lock_timeout` is back to its previous value
 * before this resolves, so it never limits the locked work. Only the lock statement timing out is marked as a lock timeout.
 *
 * @returns A promise that resolves once the lock is held; when it rejects, the transaction must roll back.
 */
export async function acquireResourceLock(
  timeoutMs: LockTimeoutMs | undefined,
  { limitWait, lock, restoreWait }: LockStatements
): Promise<void> {
  let previous: string | undefined;

  if (timeoutMs !== undefined) {
    const setting = await limitWait(timeoutMs);
    previous = setting?.previous;

    if (previous === undefined) {
      throw new Error("no lock_timeout in pg_catalog.pg_settings");
    }
  }

  try {
    await lock();
  } catch (error) {
    // 55P03 lock_not_available: `lock_timeout` ran out, whether fasti or the database set it.
    if (error instanceof Error && hasSqlState(error, ["55P03"])) {
      throw markLockTimeout(error);
    }

    throw error;
  }

  if (previous !== undefined) {
    await restoreWait(previous);
  }
}
