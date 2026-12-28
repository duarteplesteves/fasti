import { decodeValue, encodeValue } from "../adapter/column-value.js";
import type { ColumnValue } from "../adapter/column-value.js";
import type { StoredRecord, StoredValue } from "../adapter/contract.js";
import type { BookingChanges, BookingRecord } from "../adapter/records.js";
import type { ColumnKind } from "../schema/column.js";
import type { AnySchema } from "../schema/define-schema.js";
import type { StatusCodec } from "../schema/status-codec.js";
import { prismaTables } from "./tables.js";

/** A value as the contract's codecs read and write it: an Instant is a `Date` on a column with Prisma's `Date` codec. */
export type PrismaValue = ColumnValue | Date;

/** A row of a fasti table, keyed by physical column name, as the SQL builder reads and writes it. */
export type PrismaRow = Readonly<Record<string, PrismaValue>>;

/** A column of the client's contract. */
interface ContractColumn {
  readonly codecId: string;
  readonly typeParams?: { readonly precision?: unknown };
}

/** A table of the client's contract, its columns by physical name. */
interface ContractTable {
  readonly columns: Readonly<Partial<Record<string, ContractColumn>>>;
}

/** A Postgres schema of the client's contract, its tables by physical name. */
interface ContractNamespace {
  readonly entries: {
    readonly table?: Readonly<Partial<Record<string, ContractTable>>>;
  };
}

/** What fasti reads of a Prisma client: the storage its contract declares. */
interface ContractSource {
  readonly contract: {
    readonly storage: {
      readonly namespaces: Readonly<Partial<Record<string, ContractNamespace>>>;
    };
  };
}

/** What Prisma reads and writes an instant column as; `found` is what the contract has where fasti can't use it. */
type InstantCodec =
  | { readonly as: "Date" | "Instant" }
  | { readonly as: "missing" | "unsupported"; readonly found: string };

/** An instant column of a fasti table. */
interface InstantColumn {
  /** The physical column name. */
  readonly name: string;
  readonly kind: "instant";
  readonly codec: InstantCodec;
}

/** A column of a fasti table. */
type PhysicalColumn =
  | InstantColumn
  | {
      /** The physical column name. */
      readonly name: string;
      readonly kind: Exclude<ColumnKind, "instant">;
    };

/** A fasti table, as the Adapter addresses it. */
export interface PhysicalTable {
  /** The physical table name. */
  readonly name: string;
  /** Its columns by logical name, `id` included. */
  readonly columns: Readonly<Partial<Record<string, PhysicalColumn>>>;
  /** Whether it has `start` and `end`. */
  readonly timed: boolean;
}

/**
 * How Prisma reads and writes the instant column the contract declares as `declared`.
 *
 * @returns The codec; not an error when fasti can't use it, as the column may never be.
 */
function instantCodec(declared: ContractColumn | undefined): InstantCodec {
  if (declared === undefined) {
    return { as: "missing", found: "missing" };
  }

  const { codecId, typeParams } = declared;

  switch (codecId) {
    case "pg/timestamptz-date@1": {
      const precision = typeParams?.precision;

      // A Date drops a finer column's microseconds, so compare-and-set would never match a row that has them.
      return precision === 3
        ? { as: "Date" }
        : {
            as: "unsupported",
            found: `${codecId} with ${precision === undefined ? "no precision" : `precision ${JSON.stringify(precision)}`}`,
          };
    }

    // `timestamp` is unsupported storage (it can't have the backstop), but Actions work on its Instants.
    case "pg/timestamptz-temporal@1":
    case "pg/timestamp-instant@1": {
      return { as: "Instant" };
    }

    default: {
      return { as: "unsupported", found: codecId };
    }
  }
}

/**
 * The fasti tables of `schema`, by logical name: `booking`, and each Plugin table.
 * A table or column the contract lacks fails when it's used, not here.
 *
 * @returns The tables.
 */
export function physicalTables(
  schema: AnySchema,
  { contract }: ContractSource
): ReadonlyMap<string, PhysicalTable> {
  // The namespace the Adapter's queries address, `sql.public`.
  const declared = contract.storage.namespaces["public"]?.entries.table;

  return new Map(
    prismaTables(schema).map(({ columns, id, key, table, timed }) => [
      key,
      {
        columns: Object.fromEntries(
          [
            { column: id.column, field: "id", kind: "uuid" } as const,
            ...columns,
          ].map(({ column, field, kind }): [string, PhysicalColumn] => [
            field,
            kind === "instant"
              ? {
                  codec: instantCodec(declared?.[table]?.columns[column]),
                  kind,
                  name: column,
                }
              : { kind, name: column },
          ])
        ),
        name: table,
        timed,
      },
    ])
  );
}

/**
 * Logical column `key` of `t`.
 *
 * @returns The column; throws when `t` has none.
 */
function columnOf(t: PhysicalTable, key: string): PhysicalColumn {
  const column = t.columns[key];

  if (column === undefined) {
    throw new Error(`prismaAdapter: no column "${key}"`);
  }

  return column;
}

/**
 * The physical name of logical column `key`.
 *
 * @returns The physical name; throws when `t` has no such column.
 */
export function physical(t: PhysicalTable, key: string): string {
  return columnOf(t, key).name;
}

/**
 * The error for instant column `c` of `t`, which the contract declares as `found`.
 *
 * @returns The error, naming the table, the column and the fix.
 */
function unusable(t: PhysicalTable, c: InstantColumn, found: string): Error {
  return new Error(
    `prismaAdapter: column "${c.name}" of table "${t.name}" is ${found} in the contract; fasti stores instants as timestamptz(3), so declare it DateTime or DateTime(as: temporal, precision: 3)`
  );
}

/**
 * The physical names of every column of `t`, to select.
 *
 * @returns The names; throws on an instant column the contract lacks, as Prisma's own error names no table.
 */
export function allColumns(t: PhysicalTable): string[] {
  return Object.keys(t.columns).map((key) => {
    const c = columnOf(t, key);

    if (c.kind === "instant" && c.codec.as === "missing") {
      throw unusable(t, c, c.codec.found);
    }

    return c.name;
  });
}

/**
 * What Prisma reads and writes instant column `c` of `t` as.
 *
 * @returns The type; throws, naming the column, when fasti can't use the column.
 */
function instantType(t: PhysicalTable, c: InstantColumn): "Date" | "Instant" {
  if ("found" in c.codec) {
    throw unusable(t, c, c.codec.found);
  }

  return c.codec.as;
}

/**
 * The value of logical column `key` as its codec takes it, to write or to compare with.
 *
 * @returns The value: an Instant is a `Date` where Prisma uses one.
 */
export function encodeColumn(
  t: PhysicalTable,
  key: string,
  value: StoredValue
): PrismaValue {
  const encoded = encodeValue(value);
  const c = columnOf(t, key);

  return encoded instanceof Temporal.Instant &&
    c.kind === "instant" &&
    instantType(t, c) === "Date"
    ? new Date(encoded.epochMilliseconds)
    : encoded;
}

/**
 * The record value of what Prisma read from column `c`: {@link encodeColumn}'s inverse.
 *
 * @returns The record value.
 */
function decodeColumn(
  t: PhysicalTable,
  c: PhysicalColumn,
  value: PrismaValue
): StoredValue {
  // Asks the codec, not the value: an unsupported one gives a string or a zoneless Date, which must not reach a record.
  if (c.kind === "instant" && value !== null && instantType(t, c) === "Date") {
    // SAFETY: the column has Prisma's Date codec.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- decoding a database row.
    return Temporal.Instant.fromEpochMilliseconds((value as Date).getTime());
  }

  // SAFETY: Dates of instant columns are handled above. Any other column holds its kind's type: generated models do, and the app keeps its own in sync (ADR 007).
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- decoding a database row.
  return decodeValue(c.kind, value as ColumnValue);
}

/**
 * Record → row, column by column, logical keys to physical names.
 * Keys left `undefined` (an update's changes leave them out) are dropped, giving a partial row.
 *
 * @returns The row.
 */
export function encodeStored(
  t: PhysicalTable,
  record: Readonly<Record<string, StoredValue | undefined>>
): PrismaRow {
  return Object.fromEntries(
    Object.entries(record)
      .filter((entry): entry is [string, StoredValue] => entry[1] !== undefined)
      .map(([key, value]) => [physical(t, key), encodeColumn(t, key, value)])
  );
}

/**
 * Row → record, column by column, physical names to logical keys.
 *
 * @returns The record.
 */
export function decodeStored(t: PhysicalTable, row: PrismaRow): StoredRecord {
  // SAFETY: the row holds every column of `t`, `id` included, each of its declared kind.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- decoding a database row.
  return Object.fromEntries(
    Object.keys(t.columns).map((key) => {
      const c = columnOf(t, key);

      return [key, decodeColumn(t, c, row[c.name] ?? null)];
    })
  ) as StoredRecord;
}

/**
 * Booking record → row: {@link encodeStored}, and the Status its stored value.
 *
 * @returns The row.
 */
export function encodeBooking<S extends AnySchema>(
  codec: StatusCodec<string>,
  t: PhysicalTable,
  record: BookingRecord<S> | BookingChanges<S>
): PrismaRow {
  const row = encodeStored(t, record);

  return record.status === undefined
    ? row
    : { ...row, [physical(t, "status")]: codec.toStored(record.status) };
}

/**
 * Row → Booking record. A stored Status the schema doesn't know throws, so the read rejects.
 *
 * @returns The Booking record.
 */
export function decodeBooking<S extends AnySchema>(
  codec: StatusCodec<string>,
  t: PhysicalTable,
  row: PrismaRow
): BookingRecord<S> {
  const stored = row[physical(t, "status")];

  const known = codec.allStored.find((s) => s === stored);
  const status = known === undefined ? undefined : codec.fromStored(known);

  if (status === undefined) {
    throw new Error(
      `prismaAdapter: stored Status ${JSON.stringify(stored)} is not in the schema`
    );
  }

  const record: StoredRecord = {
    ...decodeStored(t, row),
    status,
  };

  // SAFETY: the row comes from the Booking model: one column per record key, of the declared kind.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- decoding a database row.
  return record as BookingRecord<S>;
}
