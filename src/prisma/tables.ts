import { sqlIdentifier, sqlLiteral } from "../schema/backstop-sql.js";
import type { ColumnKind } from "../schema/column.js";
import type { AnySchema } from "../schema/define-schema.js";
import { statusCodec } from "../schema/status-codec.js";
import { physicalColumns, physicalTable, tablesOf } from "../schema/table.js";
import type { Columns } from "../schema/table.js";

/** A column of a fasti table: its model field and its physical column. */
export interface FastiColumn {
  /** The logical name: the model's field. */
  readonly field: string;
  /** The physical column name. */
  readonly column: string;
  readonly kind: ColumnKind;
  readonly nullable: boolean;
}

/** One fasti table as plain data: what `prismaModels` and `prismaSchema` both render. Internal. */
export interface FastiTable {
  /** The logical table name: `booking`, or the Plugin table's key. */
  readonly key: string;
  /** The physical table name. */
  readonly table: string;
  /** Always a uuid. `generated`: the database default `gen_random_uuid()` (a Plugin table without `idDefault: false`). */
  readonly id: { readonly column: string; readonly generated: boolean };
  /** `resourceId`, then `start` and `end` when timed, then Status (Booking), then its fields or columns. */
  readonly columns: readonly FastiColumn[];
  /** Whether it has `start` and `end`: Booking, and a timed Plugin table. */
  readonly timed: boolean;
  /** Its one index: the Resource id, then the range on a timed table. */
  readonly index: { readonly fields: readonly string[]; readonly map: string };
  /** Booking only: the Status `CHECK`. */
  readonly check: { readonly name: string; readonly expression: string } | null;
}

/**
 * The fields of a Developer Field or Plugin column set; nullable unless required.
 *
 * @returns The columns, in declaration order.
 */
function fieldColumns(
  fields: Columns,
  names: (field: string) => string
): FastiColumn[] {
  return Object.entries(fields).map(([field, def]) => ({
    column: names(field),
    field,
    kind: def.type.kind,
    nullable: !def.required,
  }));
}

/**
 * The Status `CHECK` over its stored values: the blocking ones, then the rest.
 * It allows what one list would, but a flip of `blocking` changes the contract, so `prisma migration plan` writes a migration to add `backstopStep` to.
 *
 * @returns The `CHECK` expression.
 */
function statusCheck(schema: AnySchema, column: string): string {
  const codec = statusCodec(schema);
  const blocking = codec.blockingStored;
  const rest = codec.allStored.filter((stored) => !blocking.includes(stored));
  const status = sqlIdentifier(column);

  // Never an empty list: `booked` always blocks and `cancelled` never does.
  return `${status} in (${blocking.map(sqlLiteral).join(", ")}) or ${status} in (${rest.map(sqlLiteral).join(", ")})`;
}

/**
 * The fasti tables of `schema` as plain data: Booking, then each Plugin table in install order, with your physical names. Internal.
 *
 * @returns The tables.
 */
export function prismaTables(schema: AnySchema): readonly FastiTable[] {
  const idKind = schema.resource.idType.kind;
  const names = schema.names.columns.booking;
  const { booking } = schema.names.tables;

  // Prisma refuses the check name `<table>_<column>_check` for a column the table has. Elsewhere the name stays, so those contracts don't change.
  const reserved = Object.values(names).includes("status");

  const result: FastiTable[] = [
    {
      check: {
        expression: statusCheck(schema, names.status),
        name: reserved ? `${booking}_fasti_status` : `${booking}_status_check`,
      },
      columns: [
        {
          column: names.resourceId,
          field: "resourceId",
          kind: idKind,
          nullable: false,
        },
        {
          column: names.start,
          field: "start",
          kind: "instant",
          nullable: false,
        },
        { column: names.end, field: "end", kind: "instant", nullable: false },
        {
          column: names.status,
          field: "status",
          kind: "text",
          nullable: false,
        },
        ...fieldColumns(
          schema.booking.fields,
          physicalColumns(schema, "booking")
        ),
      ],
      id: { column: names.id, generated: false },
      index: {
        fields: ["resourceId", "start", "end"],
        map: `${booking}_resource_start_idx`,
      },
      key: "booking",
      table: booking,
      timed: true,
    },
  ];

  for (const [key, { columns, idDefault = true, timed }] of Object.entries(
    tablesOf(schema.plugins)
  )) {
    const table = physicalTable(schema, key);
    const col = physicalColumns(schema, key);

    result.push({
      check: null,
      columns: [
        {
          column: col("resourceId"),
          field: "resourceId",
          kind: idKind,
          nullable: false,
        },
        ...(timed
          ? ([
              {
                column: col("start"),
                field: "start",
                kind: "instant",
                nullable: false,
              },
              {
                column: col("end"),
                field: "end",
                kind: "instant",
                nullable: false,
              },
            ] as const)
          : []),
        ...fieldColumns(columns, col),
      ],
      // fasti mints the id; the database default stays unless `idDefault: false`, as on 0.6's tables (R4).
      id: { column: col("id"), generated: idDefault },
      index: timed
        ? {
            fields: ["resourceId", "start", "end"],
            map: `${table}_resource_start_idx`,
          }
        : { fields: ["resourceId"], map: `${table}_resource_idx` },
      key,
      table,
      timed,
    });
  }

  return result;
}
