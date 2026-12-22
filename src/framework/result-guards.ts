// Type-only guards on what a developer's function returns: never exported from the package, and never checked at runtime.
import type { Effect } from "effect";

/** Any Effect. */
// oxlint-disable-next-line typescript/no-explicit-any -- any Effect, whatever its channels.
type AnyEffect = Effect.Effect<any, any, any>;

/** `R`, unless it is, or awaits to, an Effect (in any union branch): then `never`, so a plain function can't return one. Nested data isn't inspected. */
export type PlainResult<R> = [Extract<Awaited<R>, AnyEffect>] extends [never]
  ? R
  : never;

/** `R`, unless it is an Effect or a Promise-like (in any union branch): then `never`, so `check` stays synchronous. */
export type SyncResult<R> = [
  Extract<R, AnyEffect | PromiseLike<unknown>>,
] extends [never]
  ? R
  : never;
