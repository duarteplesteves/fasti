import { decodeValue, encodeValue } from "../adapter/column-value.js";
import type { ColumnValue } from "../adapter/column-value.js";
import type { StoredRecord, StoredValue } from "../adapter/contract.js";
import type { BookingChanges, BookingRecord } from "../adapter/records.js";
import type { ColumnKind } from "../schema/column.js";
import type { AnySchema } from "../schema/define-schema.js";
import type { StatusCodec } from "../schema/status-codec.js";
import { prismaTables } from "./tables.js";

/** A value as the contract's codecs read and write it: Instants stay `Temporal.Instant` (`DateTime(as: temporal)`). */
export type PrismaValue = ColumnValue;

/** A row of a fasti table, keyed by physical column name, as the SQL builder reads and writes it. */
export type PrismaRow = Readonly<Record<string, PrismaValue>>;

/** A column of a fasti table. */
interface PhysicalColumn {
  /** The physical column name. */
  readonly name: string;
  readonly kind: ColumnKind;
}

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
 * The fasti tables of `schema`, by logical name: `booking`, and each Plugin table.
 *
 * @returns The tables.
 */
export function physicalTables(
  schema: AnySchema
): ReadonlyMap<string, PhysicalTable> {
  return new Map(
    prismaTables(schema).map(({ columns, id, index, key, table }) => [
      key,
      {
        columns: Object.fromEntries(
          [
            { column: id.column, field: "id", kind: "uuid" } as const,
            ...columns,
          ].map(({ column, field, kind }) => [field, { kind, name: column }])
        ),
        name: table,
        timed: index.fields.includes("start"),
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
      .map(([key, value]) => [physical(t, key), encodeValue(value)])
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
      const { kind, name } = columnOf(t, key);

      return [key, decodeValue(kind, row[name] ?? null)];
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

  // SAFETY: the row comes from the Booking model: one column per record key, of the declared kind.
  // oxlint-disable-next-line anti-slop/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- decoding a database row.
  return { ...decodeStored(t, row), status } as unknown as BookingRecord<S>;
}
