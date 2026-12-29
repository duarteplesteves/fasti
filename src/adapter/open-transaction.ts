/**
 * The error for an Adapter constructed over an open ORM transaction. A unit inside one ends in a savepoint, so the caller could still undo what an after-commit Hook announced.
 *
 * @returns The error, to throw.
 */
export function openTransactionError(
  adapter: "drizzleAdapter" | "prismaAdapter"
): TypeError {
  return new TypeError(
    `${adapter}: got an open transaction, but fasti commits its own. Pass the root database client; for your own writes in an Action's transaction, use its \`also\``
  );
}
