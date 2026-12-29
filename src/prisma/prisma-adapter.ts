import type { PostgresClient } from "@prisma/orm-postgres/runtime";

import { defineAdapter } from "../adapter/contract.js";
import type {
  Adapter,
  AdapterReads,
  ListBookingsQuery,
  RecordReads,
  RecordWrites,
  SchemaAdapter,
} from "../adapter/contract.js";
import { openTransactionError } from "../adapter/open-transaction.js";
import {
  LOCK_NAMESPACE,
  acquireResourceLock,
  isPgTransient,
  parseLockTimeout,
} from "../adapter/postgres-lock.js";
import type {
  LockStatements,
  PostgresAdapterOptions,
} from "../adapter/postgres-lock.js";
import { retryTransient } from "../adapter/retry.js";
import { noOverlapConstraint } from "../schema/backstop-sql.js";
import type { AnySchema } from "../schema/define-schema.js";
import { statusCodec } from "../schema/status-codec.js";
import {
  allColumns,
  decodeBooking,
  decodeStored,
  encodeBooking,
  encodeColumn,
  encodeStored,
  physical,
  physicalTables,
} from "./codec.js";
import type { PhysicalTable, PrismaRow, PrismaValue } from "./codec.js";

// oxlint-disable-next-line typescript/no-explicit-any -- any client, whatever its contract and collections.
type AnyPostgresClient = PostgresClient<any, any>;

/** The transaction type of `DB`, as its `transaction` callback receives it. */
type PrismaTxOf<DB extends AnyPostgresClient> = Parameters<
  Parameters<DB["transaction"]>[0]
>[0];

/** A client or a transaction: both run plans, and build them over the same contract. */
type Queryable = Pick<AnyPostgresClient, "execute" | "query" | "raw" | "sql">;

/** A transaction: `invalidated` once it has ended, on Prisma's deadline too. */
type Transaction = Queryable & { readonly invalidated: boolean };

/** A plan, as `query` and `execute` take it. */
type Plan = Parameters<Queryable["query"]>[0];

/** A column or a condition of the SQL builder; opaque here. */
interface Expression {
  readonly buildAst: () => object;
}

/** The column proxy of a `where` callback, keyed by physical column name. */
type Fields = Readonly<Partial<Record<string, Expression>>>;

/** The operators of a `where` callback that fasti uses. */
interface Fns {
  readonly and: (...conditions: Expression[]) => Expression;
  readonly eq: (column: Expression, value: PrismaValue) => Expression;
  readonly gt: (column: Expression, value: PrismaValue) => Expression;
  readonly lt: (column: Expression, value: PrismaValue) => Expression;
}

/** Builds a `WHERE` from the column proxy and the operators. */
type Where = (f: Fields, fns: Fns) => Expression;

/** A buildable statement. */
interface Buildable {
  readonly build: () => Plan;
}

/** A statement that can return columns. */
interface Returning extends Buildable {
  readonly returning: (...columns: string[]) => Buildable;
}

/**
 * The part of a `tx.sql` table builder fasti uses. Untyped: a table looked up by a name only known
 * at runtime has no contract type (strategy (a), #140). Columns are addressed by physical name.
 */
interface AnyTable {
  readonly insert: (rows: readonly PrismaRow[]) => Buildable;
  readonly select: (...columns: string[]) => {
    readonly where: (where: Where) => Buildable & {
      readonly orderBy: (
        column: string,
        options: { readonly direction: "asc" }
      ) => Buildable & {
        readonly orderBy: (
          column: string,
          options: { readonly direction: "asc" }
        ) => Buildable;
      };
    };
  };
  readonly update: (set: PrismaRow) => {
    readonly where: (where: Where) => Returning;
  };
  readonly delete: () => { readonly where: (where: Where) => Returning };
}

/**
 * The table builder of physical table `name` on `q`.
 *
 * @returns The table builder.
 */
function tableOf(q: Queryable, name: string): AnyTable {
  // SAFETY: every fasti table is in the contract, from prismaModels, prismaSchema or the app's own models; tx.sql.public is keyed by physical table name.
  // oxlint-disable-next-line anti-slop/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- the typed builder can't be indexed by a runtime string.
  const tables = q.sql["public"] as unknown as Readonly<
    Partial<Record<string, AnyTable>>
  >;

  const table = tables[name];

  if (table === undefined) {
    throw new Error(
      `prismaAdapter: no table "${name}" in the contract; spread prismaModels(schema, helpers) into it`
    );
  }

  return table;
}

/**
 * The column `name` of a `where` callback's column proxy.
 *
 * @returns The column expression.
 */
function ref(f: Fields, name: string): Expression {
  const column = f[name];

  if (column === undefined) {
    throw new Error(`prismaAdapter: no column "${name}" on the table builder`);
  }

  return column;
}

/**
 * Run a verb's queries; a driver failure rejects with Prisma's error as `cause`.
 *
 * @returns A promise of `run`'s value; it rejects with an Error naming `verb` when `run` does.
 */
async function query<T>(verb: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw new Error(`prismaAdapter: ${verb} failed`, { cause: error });
  }
}

/**
 * The rows of a row-returning plan.
 *
 * @returns A promise of the rows.
 */
async function rowsOf(q: Queryable, plan: Plan): Promise<readonly PrismaRow[]> {
  // SAFETY: the plan reads fasti's columns, decoded by the contract's codecs into PrismaValues.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the table is looked up untyped.
  return (await q.query(plan)) as readonly PrismaRow[];
}

/**
 * The rows of `t` on the Resource overlapping the half-open range, sorted by `start`, then `id`.
 *
 * @returns A promise of the overlapping rows.
 */
async function overlapping<S extends AnySchema>(
  q: Queryable,
  t: PhysicalTable,
  { overlapping: { from, to }, resourceId }: ListBookingsQuery<S>
): Promise<readonly PrismaRow[]> {
  const plan = tableOf(q, t.name)
    .select(...allColumns(t))
    .where((f, fns) =>
      fns.and(
        fns.eq(ref(f, physical(t, "resourceId")), resourceId),
        fns.lt(ref(f, physical(t, "start")), encodeColumn(t, "start", to)),
        fns.gt(ref(f, physical(t, "end")), encodeColumn(t, "end", from))
      )
    )
    .orderBy(physical(t, "start"), { direction: "asc" })
    .orderBy(physical(t, "id"), { direction: "asc" })
    .build();

  return await rowsOf(q, plan);
}

/**
 * The row of `t` with this id, if any.
 *
 * @returns A promise of the row, or `undefined` when there is none.
 */
async function byId(
  q: Queryable,
  t: PhysicalTable,
  id: string
): Promise<PrismaRow | undefined> {
  const plan = tableOf(q, t.name)
    .select(...allColumns(t))
    .where((f, fns) => fns.eq(ref(f, physical(t, "id")), id))
    .build();

  const [row] = await rowsOf(q, plan);

  return row;
}

/**
 * Compare-and-set (I4): write `changes` only if every stored column still equals `expected`; `eq` with
 * `null` renders `IS NULL`. `true` when the row was updated; `false` when it changed or is gone.
 *
 * @returns A promise of whether the row was updated.
 */
async function compareAndSet(
  q: Queryable,
  t: PhysicalTable,
  expected: PrismaRow,
  changes: PrismaRow
): Promise<boolean> {
  const id = physical(t, "id");

  const plan = tableOf(q, t.name)
    // `id` never changes; setting it keeps the SET non-empty when `changes` is.
    .update({ ...changes, [id]: expected[id] ?? null })
    .where((f, fns) =>
      fns.and(
        ...Object.entries(expected).map(([column, value]) =>
          fns.eq(ref(f, column), value)
        )
      )
    )
    .returning(id)
    .build();

  const updated = await rowsOf(q, plan);

  return updated.length === 1;
}

/**
 * The record reads over `q`.
 *
 * @returns The record reads.
 */
function recordReads<S extends AnySchema>(
  q: Queryable,
  tableNamed: (table: string) => PhysicalTable
): RecordReads<S> {
  return {
    getRecord: async (table, id) => {
      const t = tableNamed(table);
      const row = await query("getRecord", async () => await byId(q, t, id));

      return row === undefined ? null : decodeStored(t, row);
    },
    listRecords: async (table, { overlapping: range, resourceId }) => {
      const t = tableNamed(table);

      const rows = await query("listRecords", async () => {
        if (t.timed && range !== undefined) {
          return await overlapping(q, t, { overlapping: range, resourceId });
        }

        const select = tableOf(q, t.name)
          .select(...allColumns(t))
          .where((f, fns) =>
            fns.eq(ref(f, physical(t, "resourceId")), resourceId)
          );

        const id = physical(t, "id");

        const plan = t.timed
          ? select
              .orderBy(physical(t, "start"), { direction: "asc" })
              .orderBy(id, { direction: "asc" })
              .build()
          : select.orderBy(id, { direction: "asc" }).build();

        return await rowsOf(q, plan);
      });

      return rows.map((row) => decodeStored(t, row));
    },
  };
}

/**
 * The record writes on `tx`.
 *
 * @returns The record writes.
 */
function recordWrites<S extends AnySchema>(
  tx: Queryable,
  tableNamed: (table: string) => PhysicalTable
): RecordWrites<S> {
  return {
    deleteRecord: async (table, id) => {
      const t = tableNamed(table);

      const deleted = await query("deleteRecord", async () => {
        const plan = tableOf(tx, t.name)
          .delete()
          .where((f, fns) => fns.eq(ref(f, physical(t, "id")), id))
          .returning(physical(t, "id"))
          .build();

        return await rowsOf(tx, plan);
      });

      return deleted.length === 1
        ? { ok: true }
        : { ok: false, reason: "missing" };
    },
    insertRecord: async (table, record) => {
      const t = tableNamed(table);

      await query("insertRecord", async () => {
        await tx.execute(
          tableOf(tx, t.name)
            .insert([encodeStored(t, record)])
            .build()
        );
      });
    },
    replaceRecords: async (table, { records, resourceId }) => {
      const t = tableNamed(table);

      await query("replaceRecords", async () => {
        const builder = tableOf(tx, t.name);

        await tx.execute(
          builder
            .delete()
            .where((f, fns) =>
              fns.eq(ref(f, physical(t, "resourceId")), resourceId)
            )
            .build()
        );

        if (records.length > 0) {
          await tx.execute(
            builder.insert(records.map((r) => encodeStored(t, r))).build()
          );
        }
      });
    },
    updateRecord: async (table, { changes, expected }) => {
      const t = tableNamed(table);

      const updated = await query(
        "updateRecord",
        async () =>
          await compareAndSet(
            tx,
            t,
            encodeStored(t, expected),
            encodeStored(t, changes)
          )
      );

      return updated ? { ok: true } : { ok: false, reason: "changed" };
    },
  };
}

/** The Resource Lock statements on this transaction. */
function lockStatements(
  tx: Queryable,
  id: string,
  uuidIds: boolean
): LockStatements {
  return {
    limitWait: async (ms) =>
      await query("withResourceLock", async () => {
        // The new value is computed from `setting`, so the old one is read first.
        const [row] = await tx.query(
          tx.raw
            .sql`select setting as previous, set_config('lock_timeout', least(nullif(setting::int4, 0), ${ms}::int4)::text, true) as applied from pg_catalog.pg_settings where name = 'lock_timeout'`
            .returnsRow({
              applied: "pg/text@1",
              previous: "pg/text@1",
            })
            .build()
        );

        return row;
      }),
    lock: async () => {
      await query("withResourceLock", async () => {
        // A uuid hashes in Postgres's spelling: `A0EE…` and `a0ee…` are one Resource, so one lock.
        await tx.execute(
          (uuidIds
            ? tx.raw
                .sql`select pg_advisory_xact_lock(${LOCK_NAMESPACE}::int4, hashtext((${id}::uuid)::text))`
            : tx.raw
                .sql`select pg_advisory_xact_lock(${LOCK_NAMESPACE}::int4, hashtext(${id}::text))`
          )
            .affectedCount()
            .build()
        );
      });
    },
    restoreWait: async (previous) => {
      await query("withResourceLock", async () => {
        await tx.execute(
          tx.raw.sql`select set_config('lock_timeout', ${previous}::text, true)`
            .affectedCount()
            .build()
        );
      });
    },
  };
}

/** Params of {@link createPrismaAdapter}. */
export interface CreatePrismaAdapterParams extends PostgresAdapterOptions {
  /** `false` skips the Resource Lock: only for the negative control, never exported publicly. */
  readonly lock: boolean;
}

/**
 * The Prisma Adapter, with the lock switchable for the negative control. Internal: use {@link prismaAdapter}.
 *
 * @returns The Adapter.
 */
export function createPrismaAdapter<DB extends AnyPostgresClient>(
  db: DB,
  { lock, ...options }: CreatePrismaAdapterParams
): Adapter<PrismaTxOf<DB>, "records"> {
  // On Prisma's public TransactionContext only; a root client has a `transaction` method too, so that can't tell them apart.
  if ("invalidated" in db) {
    throw openTransactionError("prismaAdapter");
  }

  const lockTimeoutMs = parseLockTimeout(options);

  return defineAdapter(
    <S extends AnySchema>(
      schema: S
    ): SchemaAdapter<S, PrismaTxOf<DB>, "records"> => {
      const codec = statusCodec(schema);
      const noOverlap = noOverlapConstraint(schema);
      const uuidIds = schema.resource.idType.kind === "uuid";
      // From `db`: a transaction has no `contract`.
      const tables = physicalTables(schema, db);

      /**
       * The table with this logical name.
       *
       * @returns The table; throws on one neither fasti nor a Plugin declares.
       */
      function tableNamed(key: string): PhysicalTable {
        const t = tables.get(key);

        if (t === undefined) {
          throw new Error(`prismaAdapter: no table "${key}" in the schema`);
        }

        return t;
      }

      const bookings = tableNamed("booking");

      function reads(q: Queryable): AdapterReads<S> & RecordReads<S> {
        return {
          ...recordReads<S>(q, tableNamed),
          getBooking: async (id) => {
            const row = await query(
              "getBooking",
              async () => await byId(q, bookings, id)
            );

            return row === undefined
              ? null
              : decodeBooking<S>(codec, bookings, row);
          },
          listBookings: async (range) => {
            const rows = await query(
              "listBookings",
              async () => await overlapping(q, bookings, range)
            );

            return rows.map((row) => decodeBooking<S>(codec, bookings, row));
          },
        };
      }

      const singleAttempt: SchemaAdapter<S, PrismaTxOf<DB>, "records"> = {
        ...reads(db),
        withResourceLock: async (lockedId, work) =>
          await db.transaction(
            async (tx: Transaction) => {
              if (lock) {
                // The Resource Lock (I2, I-lock-pg): before any other work, held until COMMIT or ROLLBACK.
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
                write: () => Promise<T>
              ): Promise<T | "conflict"> {
                return await query(verb, async () => {
                  // Prisma's `tx` has no nested transaction, so the savepoint is raw.
                  await tx.execute(
                    tx.raw.sql`savepoint fasti_backstop`.affectedCount().build()
                  );

                  try {
                    const result = await write();

                    await tx.execute(
                      tx.raw.sql`release savepoint fasti_backstop`
                        .affectedCount()
                        .build()
                    );

                    return result;
                  } catch (error) {
                    // The backstop (I8) refusing an overlap: exclusion_violation on fasti's constraint, which Prisma's SqlQueryError names.
                    if (
                      error instanceof Object &&
                      "sqlState" in error &&
                      error.sqlState === "23P01" &&
                      "constraint" in error &&
                      error.constraint === noOverlap
                    ) {
                      await tx.execute(
                        tx.raw.sql`rollback to savepoint fasti_backstop`
                          .affectedCount()
                          .build()
                      );

                      return "conflict";
                    }

                    throw error;
                  }
                });
              }

              return await work({
                ...reads(tx),
                ...recordWrites<S>(tx, tableNamed),
                expired: () => tx.invalidated,
                insertBooking: async (booking) => {
                  const inserted = await backstopped(
                    "insertBooking",
                    async () => {
                      await tx.execute(
                        tableOf(tx, bookings.name)
                          .insert([encodeBooking(codec, bookings, booking)])
                          .build()
                      );
                    }
                  );

                  return inserted === "conflict"
                    ? { ok: false, reason: "conflict" }
                    : { ok: true };
                },
                // SAFETY: `tx` is what DB's own transaction callback receives, which PrismaTxOf<DB> names.
                // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- TS can't resolve PrismaTxOf<DB> for a generic DB.
                tx: tx as PrismaTxOf<DB>,
                updateBooking: async ({ changes, expected }) => {
                  const updated = await backstopped(
                    "updateBooking",
                    async () =>
                      await compareAndSet(
                        tx,
                        bookings,
                        encodeBooking(codec, bookings, expected),
                        encodeBooking(codec, bookings, changes)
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
            { isolationLevel: "ReadCommitted" }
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
 * The Prisma Adapter, over the fasti tables in your contract, Plugin tables included: from {@link prismaModels},
 * `prismaSchema` or your own models. `tx` is Prisma's own transaction, for your writes in the same unit of work.
 * `db` is the root client: an open transaction throws a `TypeError`.
 *
 * @param options - `resourceLockTimeoutMs` limits the wait for the Resource Lock; an invalid one throws a `RangeError`.
 * @returns The Adapter, to pass in `createScheduler`'s `adapter`.
 */
export function prismaAdapter<DB extends AnyPostgresClient>(
  db: DB,
  options: PostgresAdapterOptions = {}
): Adapter<PrismaTxOf<DB>, "records"> {
  return createPrismaAdapter(db, { ...options, lock: true });
}
