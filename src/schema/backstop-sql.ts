import type { AnySchema } from "./define-schema.js";
import { statusCodec } from "./status-codec.js";

/**
 * A SQL string literal, for DDL, where values can't be parameters.
 *
 * @returns `value` in single quotes, its own single quotes doubled.
 */
export function sqlLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/**
 * A quoted SQL identifier.
 *
 * @returns `name` in double quotes, its own double quotes doubled.
 */
export function sqlIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/**
 * The name of the backstop constraint on the Booking table of `schema`.
 *
 * @returns The constraint name.
 */
export function noOverlapConstraint(schema: AnySchema): string {
  return `${schema.names.tables.booking}_no_overlap`;
}

/**
 * The backstop (ADR 008): an `EXCLUDE` constraint so no two Bookings in blocking Statuses overlap on
 * one Resource, even when a write skips fasti's check. drizzle 1.0 can't express `EXCLUDE`, so add these
 * statements to a custom migration (`drizzle-kit generate --custom`); with Prisma 8, add `backstopStep(schema)`
 * to a migration `prisma migration plan` wrote. A clash it catches makes
 * `insertBooking` / `updateBooking` return `conflict`.
 *
 * Correct for capacity 1 only: it forbids any overlap of blocking Bookings on a Resource.
 * drizzle-kit doesn't track the constraint: later generated migrations neither include nor drop it.
 * It lists the blocking Statuses, so when you add, remove or flip a blocking Status, drop the constraint and re-run these statements in a new migration.
 *
 * @returns The SQL statements, in the order to run them.
 */
export function backstopSql(
  schema: AnySchema
): readonly [extension: string, constraint: string] {
  const columns = schema.names.columns.booking;

  const blocking = statusCodec(schema)
    .blockingStored.map(sqlLiteral)
    .join(", ");

  // backstopStep recognises its own constraint by this text: changing its wording needs a second pattern there.
  return [
    "create extension if not exists btree_gist",
    `alter table ${sqlIdentifier(schema.names.tables.booking)} add constraint ${sqlIdentifier(noOverlapConstraint(schema))} exclude using gist (${sqlIdentifier(columns.resourceId)} with =, tstzrange(${sqlIdentifier(columns.start)}, ${sqlIdentifier(columns.end)}, '[)') with &&) where (${sqlIdentifier(columns.status)} in (${blocking}))`,
  ];
}
