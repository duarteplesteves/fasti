import { DrizzleQueryError, and, asc, eq, gt, is, lt, sql } from "drizzle-orm";
import { PgAsyncTransaction } from "drizzle-orm/pg-core";
import type { PgAsyncDatabase, PgTable } from "drizzle-orm/pg-core";

import { defineAdapter } from "../../adapter/contract.js";
import type {
  Adapter,
  AdapterReads,
  ListBookingsQuery,
  RecordReads,
  RecordWrites,
  SchemaAdapter,
} from "../../adapter/contract.js";
import { openTransactionError } from "../../adapter/open-transaction.js";
import {
  LOCK_NAMESPACE,
  acquireResourceLock,
  isPgTransient,
  parseLockTimeout,
} from "../../adapter/postgres-lock.js";
import type {
  LockStatements,
  PostgresAdapterOptions,
} from "../../adapter/postgres-lock.js";
import { retryTransient } from "../../adapter/retry.js";
import { noOverlapConstraint } from "../../schema/backstop-sql.js";
import type { AnySchema } from "../../schema/define-schema.js";
import { statusCodec } from "../../schema/status-codec.js";
import { tablesOf } from "../../schema/table.js";
import type { TableDef } from "../../schema/table.js";
import {
  decodeBooking,
  decodeRecord,
  encodeBooking,
  encodeRecord,
} from "../codec.js";
import type { RecordRow, Row } from "../codec.js";
import { col, query, recordTable } from "../query.js";
import type { RecordTable as SharedRecordTable } from "../query.js";
import { bookingTable, recordTables } from "./tables.js";

// oxlint-disable-next-line typescript/no-explicit-any -- any database, whatever its driver and relations.
type AnyPgDatabase = PgAsyncDatabase<any, any>;

/** A root client: every Drizzle transaction has a `rollback`, and no root client does. */
type RootPgDatabase = AnyPgDatabase & { readonly rollback?: never };

/** The transaction type of `DB`, as its `transaction` callback receives it. */
type TxOf<DB extends AnyPgDatabase> = Parameters<
  Parameters<DB["transaction"]>[0]
>[0];

/** A Booking or Plugin table of this dialect. */
type RecordTable = SharedRecordTable<PgTable>;

/**
 * The rows of `t` on the Resource overlapping the half-open range, sorted by `start`, then `id`.
 *
 * @returns A promise of the overlapping rows.
 */
async function overlapping<S extends AnySchema>(
  q: AnyPgDatabase,
  t: RecordTable,
  { overlapping: { from, to }, resourceId }: ListBookingsQuery<S>
): Promise<Row[]> {
  const rows = await q
    .select()
    .from(t.table)
    .where(
      and(
        eq(col(t, "resourceId"), resourceId),
        lt(col(t, "start"), new Date(to.epochMilliseconds)),
        gt(col(t, "end"), new Date(from.epochMilliseconds))
      )
    )
    .orderBy(asc(col(t, "start")), asc(col(t, "id")));

  // SAFETY: a record table's columns are the schema's, of the kinds Row holds.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the table is typed generically.
  return rows as Row[];
}

/**
 * The row of `t` with this id, if any.
 *
 * @returns A promise of the row, or `undefined` when there is none.
 */
async function byId(
  q: AnyPgDatabase,
  t: RecordTable,
  id: string
): Promise<Row | undefined> {
  const [row] = await q
    .select()
    .from(t.table)
    .where(eq(col(t, "id"), id))
    .limit(1);

  // SAFETY: as in overlapping.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the table is typed generically.
  return row as Row | undefined;
}

/**
 * Compare-and-set (I4): write `changes` only if every stored column still equals `expected`, nulls included.
 * `true` when the row was updated; `false` when it changed or is gone.
 *
 * @returns A promise of whether the row was updated.
 */
async function compareAndSet(
  q: AnyPgDatabase,
  t: RecordTable,
  expected: RecordRow,
  changes: RecordRow
): Promise<boolean> {
  const unchanged = Object.entries(expected).map(([key, value]) => {
    const c = col(t, key);

    return sql`${c} is not distinct from ${sql.param(value, c)}`;
  });

  const updated = await q
    .update(t.table)
    // `id` never changes; setting it keeps the SET non-empty when `changes` is.
    .set({ ...changes, id: expected["id"] })
    .where(and(...unchanged))
    .returning({ id: col(t, "id") });

  return updated.length === 1;
}

/** The Resource Lock statements on this transaction. */
function lockStatements(
  tx: AnyPgDatabase,
  id: string,
  uuidIds: boolean
): LockStatements {
  return {
    limitWait: async (ms) =>
      await query("withResourceLock", async () => {
        // The new value is computed from `setting`, so the old one is read first.
        const [row] = await tx
          .select({
            previous: sql<string>`setting`,
            applied: sql<string>`set_config('lock_timeout', least(nullif(setting::int4, 0), ${ms}::int4)::text, true)`,
          })
          .from(sql`pg_catalog.pg_settings`)
          .where(sql`name = 'lock_timeout'`);

        return row;
      }),
    lock: async () => {
      await query("withResourceLock", async () => {
        // A uuid hashes in Postgres's spelling: `A0EE…` and `a0ee…` are one Resource, so one lock.
        const key = uuidIds ? sql`(${id}::uuid)::text` : sql`${id}::text`;

        await tx.execute(
          sql`select pg_advisory_xact_lock(${LOCK_NAMESPACE}::int4, hashtext(${key}))`
        );
      });
    },
    restoreWait: async (previous) => {
      await query("withResourceLock", async () => {
        await tx.execute(
          sql`select set_config('lock_timeout', ${previous}::text, true)`
        );
      });
    },
  };
}

/** Params of {@link createDrizzleAdapter}. */
export interface CreateDrizzleAdapterParams extends PostgresAdapterOptions {
  /** `false` skips the Resource Lock: only for the negative control, never exported publicly. */
  readonly lock: boolean;
}

/** A Plugin table: its definition and its Drizzle table. */
interface PluginTable {
  readonly def: TableDef;
  readonly t: RecordTable;
}

/**
 * The Plugin tables of `schema`, by logical name; `table` looks one up, and throws on a table no Plugin declares.
 *
 * @returns The lookup from a logical table name to its Plugin table.
 */
function pluginTablesOf(schema: AnySchema): (table: string) => PluginTable {
  const defs = tablesOf(schema.plugins);
  const tables: Readonly<Record<string, PgTable>> = recordTables(schema);

  return (table) => {
    const def = defs[table];
    const t = tables[table];

    if (def === undefined || t === undefined) {
      throw new Error(`drizzleAdapter: no Plugin table "${table}"`);
    }

    return { def, t: recordTable(t) };
  };
}

/**
 * The record reads over `q`.
 *
 * @returns The record reads.
 */
function recordReads<S extends AnySchema>(
  q: AnyPgDatabase,
  pluginTable: (table: string) => PluginTable
): RecordReads<S> {
  return {
    getRecord: async (table, id) => {
      const { def, t } = pluginTable(table);
      const row = await query("getRecord", async () => await byId(q, t, id));

      return row === undefined ? null : decodeRecord(def, row);
    },
    listRecords: async (table, { overlapping: range, resourceId }) => {
      const { def, t } = pluginTable(table);

      const rows = await query(
        "listRecords",
        async () =>
          await q
            .select()
            .from(t.table)
            .where(
              and(
                eq(col(t, "resourceId"), resourceId),
                ...(range === undefined || !def.timed
                  ? []
                  : [
                      lt(col(t, "start"), new Date(range.to.epochMilliseconds)),
                      gt(col(t, "end"), new Date(range.from.epochMilliseconds)),
                    ])
              )
            )
            .orderBy(
              ...(def.timed ? [asc(col(t, "start"))] : []),
              asc(col(t, "id"))
            )
      );

      // SAFETY: a record table's columns are the schema's, of the kinds RecordRow holds.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the table is typed generically.
      return (rows as RecordRow[]).map((row) => decodeRecord(def, row));
    },
  };
}

/**
 * The record writes on `tx`.
 *
 * @returns The record writes.
 */
function recordWrites<S extends AnySchema>(
  tx: AnyPgDatabase,
  pluginTable: (table: string) => PluginTable
): RecordWrites<S> {
  return {
    deleteRecord: async (table, id) => {
      const { t } = pluginTable(table);

      const deleted = await query(
        "deleteRecord",
        async () =>
          await tx
            .delete(t.table)
            .where(eq(col(t, "id"), id))
            .returning({ id: col(t, "id") })
      );

      return deleted.length === 1
        ? { ok: true }
        : { ok: false, reason: "missing" };
    },
    insertRecord: async (table, record) => {
      const { t } = pluginTable(table);

      await query("insertRecord", async () => {
        await tx.insert(t.table).values(encodeRecord(record));
      });
    },
    replaceRecords: async (table, { records, resourceId }) => {
      const { t } = pluginTable(table);

      await query("replaceRecords", async () => {
        await tx.delete(t.table).where(eq(col(t, "resourceId"), resourceId));

        // Drizzle refuses an insert of no rows.
        if (records.length > 0) {
          await tx.insert(t.table).values(records.map(encodeRecord));
        }
      });
    },
    updateRecord: async (table, { changes, expected }) => {
      const { t } = pluginTable(table);

      const updated = await query(
        "updateRecord",
        async () =>
          await compareAndSet(
            tx,
            t,
            encodeRecord(expected),
            encodeRecord(changes)
          )
      );

      return updated ? { ok: true } : { ok: false, reason: "changed" };
    },
  };
}

/**
 * The Drizzle Postgres Adapter, with the lock switchable for the negative control. Internal: use {@link drizzleAdapter}.
 *
 * @returns The Adapter.
 */
export function createDrizzleAdapter<DB extends RootPgDatabase>(
  db: DB,
  { lock, ...options }: CreateDrizzleAdapterParams
): Adapter<TxOf<DB>, "records"> {
  if (is(db, PgAsyncTransaction)) {
    throw openTransactionError("drizzleAdapter");
  }

  const lockTimeoutMs = parseLockTimeout(options);

  return defineAdapter(
    <S extends AnySchema>(schema: S): SchemaAdapter<S, TxOf<DB>, "records"> => {
      const table = bookingTable(schema);
      const bookings = recordTable(table);
      const codec = statusCodec(schema);
      const noOverlap = noOverlapConstraint(schema);
      const pluginTable = pluginTablesOf(schema);
      const uuidIds = schema.resource.idType.kind === "uuid";

      function reads(q: AnyPgDatabase): AdapterReads<S> & RecordReads<S> {
        return {
          ...recordReads<S>(q, pluginTable),
          getBooking: async (id) => {
            const row = await query(
              "getBooking",
              async () => await byId(q, bookings, id)
            );

            return row === undefined ? null : decodeBooking<S>(codec, row);
          },
          listBookings: async (range) => {
            const rows = await query(
              "listBookings",
              async () => await overlapping(q, bookings, range)
            );

            return rows.map((row) => decodeBooking<S>(codec, row));
          },
        };
      }

      const singleAttempt: SchemaAdapter<S, TxOf<DB>, "records"> = {
        ...reads(db),
        withResourceLock: async (lockedId, work) =>
          await db.transaction(
            async (tx) => {
              if (lock) {
                // The Resource Lock (I2): held until COMMIT or ROLLBACK, so the transaction ending releases it.
                await acquireResourceLock(
                  lockTimeoutMs,
                  lockStatements(tx, String(lockedId), uuidIds)
                );
              }

              /**
               * Run a write in a savepoint, so a backstop overlap undoes only the write and `tx` stays usable.
               *
               * @returns A promise of the write's value, or `"conflict"` when the backstop refused it.
               */
              async function backstopped<T>(
                verb: string,
                write: (sp: typeof tx) => Promise<T>
              ): Promise<T | "conflict"> {
                return await query(verb, async () => {
                  try {
                    return await tx.transaction(async (sp) => await write(sp));
                  } catch (error) {
                    // The backstop (I8) refusing an overlap: Postgres's exclusion_violation on fasti's constraint.
                    if (
                      error instanceof DrizzleQueryError &&
                      error.cause !== undefined &&
                      "code" in error.cause &&
                      error.cause.code === "23P01" &&
                      "constraint" in error.cause &&
                      error.cause.constraint === noOverlap
                    ) {
                      return "conflict";
                    }

                    throw error;
                  }
                });
              }

              return await work({
                ...reads(tx),
                ...recordWrites<S>(tx, pluginTable),
                insertBooking: async (booking) => {
                  // SAFETY: encodeBooking writes one value per column of bookingTable(schema).
                  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the row is built from the schema at runtime.
                  const row = encodeBooking(
                    codec,
                    booking
                  ) as typeof table.$inferInsert;

                  const inserted = await backstopped(
                    "insertBooking",
                    async (sp) => {
                      await sp.insert(table).values(row);
                    }
                  );

                  return inserted === "conflict"
                    ? { ok: false, reason: "conflict" }
                    : { ok: true };
                },
                // SAFETY: `tx` is what DB's own transaction callback receives, which TxOf<DB> names.
                tx: tx as TxOf<DB>,
                updateBooking: async ({ changes, expected }) => {
                  const updated = await backstopped(
                    "updateBooking",
                    async (sp) =>
                      await compareAndSet(
                        sp,
                        bookings,
                        encodeBooking(codec, expected),
                        encodeBooking(codec, changes)
                      )
                  );

                  if (updated === "conflict") {
                    return { ok: false, reason: "conflict" };
                  }

                  return updated
                    ? { ok: true }
                    : { ok: false, reason: "changed" };
                },
              });
            },
            // The lock statement must not fix the snapshot: at REPEATABLE READ the reads after it would miss what the last holder committed.
            { isolationLevel: "read committed" }
          ),
      };

      return {
        ...singleAttempt,
        // The whole unit reruns on a transient error, `work` and the developer's writes in `tx` included.
        withResourceLock: async (lockedId, work) =>
          await retryTransient(
            async () => await singleAttempt.withResourceLock(lockedId, work),
            isPgTransient
          ),
      };
    }
  );
}

/**
 * The Drizzle Postgres Adapter, over your tables made with {@link bookingTable},
 * and {@link recordTables} if its Plugins declare tables (`availability()`'s and `blocks()`'s among them).
 * `tx` is Drizzle's own transaction, for your writes in the same unit of work.
 * `db` is the root client: an open transaction throws a `TypeError`.
 *
 * @param options - `resourceLockTimeoutMs` limits the wait for the Resource Lock; an invalid one throws a `RangeError`.
 * @returns The Adapter, to pass in `createScheduler`'s `adapter`.
 */
export function drizzleAdapter<DB extends RootPgDatabase>(
  db: DB,
  options: PostgresAdapterOptions = {}
): Adapter<TxOf<DB>, "records"> {
  return createDrizzleAdapter(db, { ...options, lock: true });
}
