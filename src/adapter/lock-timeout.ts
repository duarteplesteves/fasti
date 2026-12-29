/** Marks a rejection as a confirmed Resource Lock timeout. A registered symbol, so it crosses two copies of the package. */
const LOCK_TIMEOUT = Symbol.for("@fastijs/scheduler/ResourceLockTimeout");

/**
 * Mark `error` as a confirmed failure to acquire the Resource Lock in time, for the Framework to report as such.
 *
 * @returns The same error.
 */
export function markLockTimeout(error: Error): Error {
  return Object.assign(error, { [LOCK_TIMEOUT]: true });
}

/**
 * Whether an Adapter marked this rejection with {@link markLockTimeout}. Its `cause` chain doesn't count.
 *
 * @returns `true` when `error` itself carries the mark.
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- a rejection reason is whatever was thrown.
export function isLockTimeout(error: unknown): boolean {
  return error instanceof Object && LOCK_TIMEOUT in error;
}
