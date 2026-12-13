import type { rawSql } from "@prisma/orm-postgres/migration";

import {
  backstopSql,
  noOverlapConstraint,
  sqlIdentifier,
  sqlLiteral,
} from "../schema/backstop-sql.js";
import type { AnySchema } from "../schema/define-schema.js";

/** One operation of a Prisma 8 migration, as `migration.ts` lists them. */
export type BackstopStep = Parameters<typeof rawSql>[0];

/**
 * The backstop (ADR 008) as a step of a migration `prisma migration plan` wrote: add it at the end of
 * `operations`. It replaces an earlier backstop on the Booking table, under any name (a renamed table keeps
 * the old one), and is skipped when the constraint already matches `schema`.
 *
 * @returns The `rawSql` operation, built without importing Prisma at runtime: `rawSql` returns its input.
 */
export function backstopStep(schema: AnySchema): BackstopStep {
  const table = schema.names.tables.booking;
  const name = noOverlapConstraint(schema);
  const [extension, add] = backstopSql(schema);
  // The postcheck compares this, not the definition: Postgres deparses `in (...)` as `= ANY (ARRAY[...])`.
  const fingerprint = `fasti backstop: ${add}`;
  const constraint = `${sqlIdentifier(name)} on ${sqlIdentifier(table)}`;

  return {
    execute: [
      { description: "Create btree_gist", sql: extension },
      {
        description: `Drop every earlier backstop on "${table}"`,
        sql: `do $fasti$ declare c record; begin
  for c in select conrelid::regclass as tbl, conname from pg_constraint
    where conrelid = to_regclass(${sqlLiteral(sqlIdentifier(table))}) and contype = 'x' and conname like '%\\_no\\_overlap'
  loop
    execute format('alter table %s drop constraint %I', c.tbl, c.conname);
  end loop;
end $fasti$`,
      },
      { description: `Add "${name}"`, sql: add },
      {
        description: `Comment "${name}" with its definition`,
        sql: `comment on constraint ${constraint} is ${sqlLiteral(fingerprint)}`,
      },
    ],
    id: `fasti.backstop.${table}`,
    label: `Add fasti's backstop "${name}" on "${table}"`,
    // The planner classes adding a constraint `additive` and dropping one `widening`: this step may do both.
    operationClass: "widening",
    postcheck: [
      {
        description: `"${name}" matches the schema`,
        params: [name, sqlIdentifier(table), fingerprint],
        sql: `select exists (
  select 1 from pg_constraint c
  where c.conname = $1 and c.conrelid = to_regclass($2) and c.contype = 'x'
    and obj_description(c.oid, 'pg_constraint') = $3
) as "result"`,
      },
    ],
    precheck: [],
    target: { id: "postgres" },
  };
}
