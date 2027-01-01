import {
  and,
  asc,
  eq,
  getColumns,
  getTableName,
  gt,
  lt,
  sql,
} from "drizzle-orm";
import type { ColumnType, SQL, TableConfig } from "drizzle-orm";
import type {
  PgAsyncDatabase,
  PgColumn,
  PgColumnBaseConfig,
  PgTable,
} from "drizzle-orm/pg-core";

import type { ListBookingsQuery } from "../../adapter/contract.js";
import type { AnySchema } from "../../schema/define-schema.js";
import type { RecordRow } from "../codec.js";
import { col, recordTable } from "../query.js";
import type { RecordTable as SharedRecordTable } from "../query.js";

/** Any Postgres database or transaction. */
// oxlint-disable-next-line typescript/no-explicit-any -- any database, whatever its driver and relations.
export type AnyPgDatabase = PgAsyncDatabase<any, any>;

/** A table whose columns hold a {@link RecordRow}'s values, so Drizzle infers its rows. */
type RowTable = PgTable<
  TableConfig<
    Record<
      string,
      PgColumn<ColumnType, PgColumnBaseConfig & { data: RecordRow[string] }>
    >
  >
>;

/** A Booking or Plugin table of this dialect. */
export type RecordTable = SharedRecordTable<RowTable>;

/**
 * A table of the schema, its rows typed.
 *
 * @returns The table, with its columns by logical name.
 */
export function pgRecordTable(table: PgTable): RecordTable {
  // SAFETY: a record table's columns are the schema's, of the kinds RecordRow holds.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the table is typed generically.
  return recordTable(table as RowTable);
}

/** One Resource's rows of a table. */
export interface ListRowsParams {
  /** The table to list. */
  readonly t: RecordTable;
  /** Whether rows have `start` and `end`; they are then sorted by `start`, then `id`, otherwise by `id`. */
  readonly timed: boolean;
  /** The Resource whose rows to list, in the schema's `idType`. */
  readonly resourceId: string | number;
  /** Only the rows overlapping this half-open range; ignored unless `timed`. */
  readonly overlapping: ListBookingsQuery<AnySchema>["overlapping"] | undefined;
}

/** List one Resource's rows, each call a query of its own or not. */
export type ListRows = (params: ListRowsParams) => Promise<RecordRow[]>;

/** What lists must agree on to share a query: the table and the exact range. */
type TableRange = Omit<ListRowsParams, "resourceId">;

function inRange({ overlapping, t, timed }: TableRange): SQL[] {
  return overlapping === undefined || !timed
    ? []
    : [
        lt(col(t, "start"), new Date(overlapping.to.epochMilliseconds)),
        gt(col(t, "end"), new Date(overlapping.from.epochMilliseconds)),
      ];
}

function sorted({ t, timed }: TableRange): SQL[] {
  return [...(timed ? [asc(col(t, "start"))] : []), asc(col(t, "id"))];
}

/**
 * List with one query per call.
 *
 * @returns The list over `q`.
 */
export function listRows(q: AnyPgDatabase): ListRows {
  return async ({ resourceId, ...within }) => {
    const rows = await q
      .select()
      .from(within.t.table)
      .where(
        and(eq(col(within.t, "resourceId"), resourceId), ...inRange(within))
      )
      .orderBy(...sorted(within));

    return rows;
  };
}

/** The list at `position`. A miss is a defect: dropping rows would show a booked time as free. */
function listAt(lists: readonly RecordRow[][], position: number): RecordRow[] {
  const list = lists[position];

  if (list === undefined) {
    throw new Error(`drizzleAdapter: no list at position ${position}`);
  }

  return list;
}

/**
 * The rows of each of `resourceIds` in one query. Postgres matches the ids, and each row carries its id's position:
 * comparing ids here would miss a uuid spelled another way.
 *
 * @returns A promise of one list per id, in the order of `resourceIds`; a repeated id has its own.
 */
async function listEach(
  q: AnyPgDatabase,
  within: TableRange,
  resourceIds: readonly ListRowsParams["resourceId"][]
): Promise<RecordRow[][]> {
  const { t } = within;
  const column = col(t, "resourceId");
  const type = sql.raw(column.getSQLType());

  const ids = resourceIds.map(
    (id, i) => sql`(${sql.raw(String(i))}, ${sql.param(id, column)}::${type})`
  );

  const requested = q
    .select({
      position: sql`"position"`.mapWith(Number).as("position"),
      resourceId: sql`"resource_id"`.as("resource_id"),
    })
    .from(
      sql`(values ${sql.join(ids, sql`, `)}) as "fasti_ids" ("position", "resource_id")`
    )
    .as("fasti_requested");

  // Lateral, and sorted inside, so Postgres can't flatten it: each id is read by the plan of a list alone.
  // A plain join misjudges how many rows overlap the range, and scans a large table whole.
  const each = q
    .select()
    .from(t.table)
    .where(and(eq(column, requested.resourceId), ...inRange(within)))
    .orderBy(...sorted(within))
    .as("fasti_rows");

  const rows = await q
    .select()
    .from(requested)
    .crossJoinLateral(each)
    .orderBy(...sorted({ ...within, t: { ...t, columns: getColumns(each) } }));

  const lists = resourceIds.map((): RecordRow[] => []);

  for (const row of rows) {
    listAt(lists, row.fasti_requested.position).push(row.fasti_rows);
  }

  return lists;
}

/**
 * Resources per shared query; any left over are read alone. One query does in turn what several connections would do at once:
 * on a large table, groups of eight, or of three, made a lone search slower than no grouping (#352).
 */
const GROUP_SIZE = 4;

/** Taken at import, so a test's fake timers don't stop a search. Some edge runtimes have only `setTimeout`. */
// oxlint-disable-next-line anti-slop/no-runtime-typeof -- asks whether the runtime has it, not what a value is.
const nextTurn = typeof setImmediate === "function" ? setImmediate : setTimeout;

/** The lists waiting for the next turn. */
interface Pending {
  readonly resourceIds: ListRowsParams["resourceId"][];
  readonly lists: Promise<RecordRow[][]>;
}

/**
 * List for one search: calls for the same table and exact range, made before the event loop's next turn, share queries, {@link GROUP_SIZE} to each.
 * Nothing is read that wasn't asked for, and nothing is kept once the queries start.
 *
 * @returns The list over `q`, for that search alone.
 */
export function groupedListRows(q: AnyPgDatabase): ListRows {
  const alone = listRows(q);
  const pending = new Map<string, Pending>();

  /** `resourceIds` is the group's own array: calls add to it until the next turn. */
  async function readNextTurn(
    key: string,
    within: TableRange,
    resourceIds: readonly ListRowsParams["resourceId"][]
  ): Promise<RecordRow[][]> {
    // oxlint-disable-next-line promise/avoid-new -- a timer takes only a callback.
    await new Promise<void>((resolve) => {
      nextTurn(resolve);
    });
    pending.delete(key);

    const grouped = resourceIds.length - (resourceIds.length % GROUP_SIZE);

    const queries = Array.from(
      { length: grouped / GROUP_SIZE },
      async (_, i) =>
        await listEach(
          q,
          within,
          resourceIds.slice(i * GROUP_SIZE, (i + 1) * GROUP_SIZE)
        )
    );

    const [shared, rest] = await Promise.all([
      Promise.all(queries),
      Promise.all(
        resourceIds
          .slice(grouped)
          .map(async (resourceId) => await alone({ ...within, resourceId }))
      ),
    ]);

    return [...shared.flat(), ...rest];
  }

  return async ({ resourceId, ...within }) => {
    const { overlapping, t } = within;

    const key = JSON.stringify([
      getTableName(t.table),
      overlapping?.from.epochMilliseconds,
      overlapping?.to.epochMilliseconds,
    ]);

    let group = pending.get(key);

    if (group === undefined) {
      const resourceIds: ListRowsParams["resourceId"][] = [];

      group = { lists: readNextTurn(key, within, resourceIds), resourceIds };
      pending.set(key, group);
    }

    const position = group.resourceIds.push(resourceId) - 1;
    const lists = await group.lists;

    return listAt(lists, position);
  };
}
