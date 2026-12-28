import type { ColumnKind } from "../schema/column.js";
import type { AnySchema } from "../schema/define-schema.js";
import type { TableNamesOf } from "../schema/table.js";
import { prismaTables } from "./tables.js";
import type { FastiColumn, FastiTable } from "./tables.js";

/**
 * Options of {@link prismaSchema}.
 *
 * @typeParam K - The logical table names `omit` accepts.
 */
export interface PrismaSchemaOptions<K extends string = "booking"> {
  /**
   * Tables your own `.prisma` files declare, by logical name: `"booking"` or a Plugin table's name. No model is
   * written for them. fasti still reads and writes them, so your models must have the columns it expects.
   */
  readonly omit?: readonly K[];
  /**
   * Your Resource model and its key field, as named in your `.prisma` files, e.g. `{ model: "Staff", field: "id" }`,
   * for a foreign key with `ON DELETE RESTRICT` from every generated table's Resource id. Your model needs no new field.
   * The field's type must be the Resource id's exactly: `Int4` for `column.integer()`, `String` for `column.text()`,
   * `Uuid` for `column.uuid()`; Prisma doesn't check it. Without it there is no foreign key.
   */
  readonly references?: { readonly model: string; readonly field: string };
}

/** The PSL type of each column kind, as `prismaModels` builds it. */
const pslTypes: Readonly<Record<ColumnKind, string>> = {
  boolean: "Boolean",
  date: "Date",
  dates: "Date?[]",
  instant: "DateTime(as: temporal, precision: 3)",
  integer: "Int4",
  json: "Json(storage: jsonb)",
  text: "String",
  time: "Time",
  uuid: "Uuid",
};

/** A string literal in PSL. */
const str = JSON.stringify;

/**
 * One column's field line.
 *
 * @returns The PSL line.
 */
function fieldLine({ column, field, kind, nullable }: FastiColumn): string {
  return `  ${field} ${pslTypes[kind]}${nullable ? "?" : ""} @map(${str(column)})`;
}

/**
 * One table's model.
 *
 * @returns The PSL model block.
 */
function modelBlock(
  t: FastiTable,
  name: string,
  references: PrismaSchemaOptions["references"]
): string {
  const lines = [
    `model ${name} {`,
    `  id Uuid @id${t.id.generated ? " @default(sql`gen_random_uuid()`)" : ""} @map(${str(t.id.column)})`,
    ...t.columns.map(fieldLine),
  ];

  if (references !== undefined) {
    // `index: false`: the table's own index already starts with the Resource id.
    lines.push(
      `  fastiResource ${references.model} @relation(fields: [resourceId], references: [${references.field}], onDelete: Restrict, index: false)`
    );
  }

  lines.push(
    "",
    `  @@index([${t.index.fields.join(", ")}], map: ${str(t.index.map)})`
  );

  if (t.check !== null) {
    lines.push(
      `  @@check(expression: sql\`${t.check.expression}\`, name: ${str(t.check.name)})`
    );
  }

  lines.push(`  @@map(${str(t.table)})`, "}");

  return lines.join("\n");
}

/**
 * {@link prismaSchema} with model names `<prefix><Key>`; the prefix lets tests put several schemas in one contract. Internal.
 *
 * @returns The PSL text.
 */
export function renderPrismaSchema(
  schema: AnySchema,
  { omit = [], references }: PrismaSchemaOptions<string>,
  prefix: string
): string {
  const tables = prismaTables(schema);

  for (const key of omit) {
    if (!tables.some((t) => t.key === key)) {
      throw new Error(
        `prismaSchema: \`omit\` names "${key}", which isn't a table of the schema; use ${tables.map((t) => `"${t.key}"`).join(", ")}.`
      );
    }
  }

  // Model names come from logical table names only: a rename in `names` is then a `@@map` change, which Prisma plans as a RENAME.
  const models = tables
    .filter((t) => !omit.includes(t.key))
    .map((t) =>
      modelBlock(
        t,
        `${prefix}${t.key.charAt(0).toUpperCase()}${t.key.slice(1)}`,
        references
      )
    );

  return [
    // Prisma skips a file without this line once another file has it.
    "// use prisma-8",
    "// Written by prismaSchema (@fastijs/scheduler). Don't edit: prisma.config.ts rewrites it.",
    "",
    models.join("\n\n"),
    "",
  ].join("\n");
}

/**
 * The fasti tables of `schema` as a Prisma 8 schema (`.prisma`) file: the Booking model and one per Plugin table,
 * except those in `omit`, with your physical table and column names. Write it to `fasti.prisma` from
 * `prisma.config.ts`, beside your own `.prisma` files, and point `contract.path` at a glob of them. Pass
 * `{ references: { model: "Staff", field: "id" } }` for a foreign key to your Resource model, and
 * `{ omit: ["booking"] }` to keep your own model of a table.
 *
 * @typeParam S - The schema whose installed Plugins determine which Plugin table names `omit` accepts.
 * @returns The file's text.
 */
export function prismaSchema<S extends AnySchema>(
  schema: S,
  options: PrismaSchemaOptions<"booking" | TableNamesOf<S["plugins"]>> = {}
): string {
  return renderPrismaSchema(schema, options, "Fasti");
}
