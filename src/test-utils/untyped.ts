/** `value` past the types, as a plain-JS caller passes it. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- the point is to pass anything.
export function untyped(value: unknown): never {
  // SAFETY: only for calls that must be refused at runtime.
  return value as never;
}
