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

/** What the comment on fasti's own constraint starts with; the statement that added it follows. */
const MARK = "fasti backstop: ";

/** The `like` pattern of every comment `backstopStep` has written, whatever the names and Statuses were. Released databases hold this form. */
const MARKED_PATTERN = `${MARK}alter table "%" add constraint "%" exclude using gist ("%" with =, tstzrange("%", "%", '[)') with &&) where ("%" in (%))`;

const GUIDE =
  "https://github.com/duarteplesteves/fasti/blob/main/docs/guides/databases.md#constraints-backstopstep-refuses-to-touch";

/**
 * Drop the backstop fasti marked as its own on `table`, if there is one. Raises before it drops anything when two are marked,
 * or when something else has `name`. The guidance is in the message: Prisma's runner doesn't show a hint.
 */
function dropOwned(table: string, name: string): string {
  return `do $fasti$ declare
  booking regclass := to_regclass(${sqlLiteral(sqlIdentifier(table))});
  owned oid[];
  names text;
  taken text;
begin
  select coalesce(array_agg(oid), '{}'), string_agg(quote_ident(conname), ', ' order by conname) into owned, names
    from pg_constraint where conrelid = booking and contype = 'x'
      and obj_description(oid, 'pg_constraint') like ${sqlLiteral(MARKED_PATTERN)};
  if cardinality(owned) > 1 then
    raise exception 'More than one constraint on % is marked as fasti''s backstop: %. Nothing was dropped. Remove the comment from any that is not fasti''s. See ${GUIDE}', booking, names;
  end if;

  select object into taken from (
    select 1 as rank, pg_describe_object('pg_constraint'::regclass, oid, 0) as object from pg_constraint
      where conrelid = booking and conname = ${sqlLiteral(name)} and oid <> all (owned)
    union all
    select 2, pg_describe_object('pg_class'::regclass, c.oid, 0) from pg_class c
      where c.relname = ${sqlLiteral(name)} and c.relnamespace = (select relnamespace from pg_class where oid = booking)
        and not exists (select 1 from pg_constraint where conindid = c.oid and oid = any (owned))
  ) named order by rank limit 1;
  if taken is not null then
    raise exception 'fasti''s backstop needs a name that is taken: %, which isn''t marked as fasti''s. Nothing was dropped. If it is an old fasti backstop, drop it in this migration before backstopStep. If it is yours, rename it. See ${GUIDE}', taken;
  end if;

  if cardinality(owned) = 1 then
    execute format('alter table %s drop constraint %s', booking, names);
  end if;
end $fasti$`;
}

/**
 * The backstop (ADR 008) as a step of a migration `prisma migration plan` wrote: add it at the end of
 * `operations`. It replaces the Booking table's earlier backstop, under any name (a renamed table keeps
 * the old one), and is skipped when the constraint already matches `schema`. It knows its own constraint by the
 * comment it leaves on it. It never drops any other, and fails before changing any constraint when it can't tell.
 *
 * @returns The `rawSql` operation, built without importing Prisma at runtime: `rawSql` returns its input.
 */
export function backstopStep(schema: AnySchema): BackstopStep {
  const table = schema.names.tables.booking;
  const name = noOverlapConstraint(schema);
  const [extension, add] = backstopSql(schema);
  // The postcheck compares this, not the definition: Postgres deparses `in (...)` as `= ANY (ARRAY[...])`.
  const fingerprint = `${MARK}${add}`;
  const constraint = `${sqlIdentifier(name)} on ${sqlIdentifier(table)}`;

  return {
    execute: [
      { description: "Create btree_gist", sql: extension },
      {
        description: `Drop fasti's earlier backstop on "${table}"`,
        sql: dropOwned(table, name),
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
