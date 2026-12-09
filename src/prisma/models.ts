import { check, sql } from "@prisma/orm-postgres/contract-builder";
import type {
  ContractModelBuilder,
  ScalarFieldBuilder,
  defineContract,
} from "@prisma/orm-postgres/contract-builder";

import { sqlIdentifier, sqlLiteral } from "../schema/backstop-sql.js";
import type { ColumnKind } from "../schema/column.js";
import type { AnySchema } from "../schema/define-schema.js";
import type { Accepts } from "../schema/references.js";
import { statusCodec } from "../schema/status-codec.js";
import { physicalColumns, physicalTable, tablesOf } from "../schema/table.js";
import type { Columns, TableDef, TableNamesOf } from "../schema/table.js";

/** The helpers `defineContract`'s callback receives. */
export type ContractHelpers = Parameters<
  Parameters<typeof defineContract>[1]
>[0];

/**
 * A `sql` value of text built at runtime. The tag only takes template literals, so this hands it
 * a one-piece template; it reads `raw`, which holds `text` unchanged.
 *
 * @returns The `sql` value.
 */
function sqlText(text: string) {
  return sql(Object.assign([text], { raw: [text] }));
}

/** A field of a model, as the model's `refs` give it; local or from another contract space. */
type TargetFieldRef = ContractModelBuilder<
  string,
  Record<string, ScalarFieldBuilder>,
  Record<string, never>,
  undefined,
  undefined,
  Record<string, never>,
  string
>["refs"][string];

/** A model of yours, e.g. `helpers.model("Staff", …)`. */
interface ResourceModel {
  readonly __fields: Readonly<Record<string, ScalarFieldBuilder>>;
  readonly refs: Readonly<Record<string, TargetFieldRef>>;
}

/** The codec id of a field's column. */
type CodecOf<F> =
  F extends ScalarFieldBuilder<infer State>
    ? NonNullable<State["descriptor"]>["codecId"]
    : never;

/** The codec of the Resource id column, by schema column kind, as {@link columnType} builds it. */
interface ResourceIdCodecs {
  readonly integer: "pg/int4@1";
  readonly text: "pg/text@1";
  readonly uuid: "pg/uuid@1";
}

/** The codec of `S`'s Resource id column. */
type ResourceIdCodec<S extends AnySchema> =
  ResourceIdCodecs[S["resource"]["idType"]["kind"]];

/**
 * Options of {@link prismaModels}.
 *
 * @typeParam S - The schema whose Resource id the target must hold.
 * @typeParam M - Your Resource model.
 * @typeParam F - The referenced field of `M`.
 */
export interface PrismaModelsOptions<
  S extends AnySchema,
  M extends ResourceModel,
  F extends keyof M["__fields"] & keyof M["refs"] & string,
> {
  /**
   * Your Resource model and its key field, e.g. `{ model: staff, field: "id" }`, for a foreign key
   * with `ON DELETE RESTRICT` from every fasti table's Resource id. The field's column must have the
   * Resource id column's type exactly (an `int8` target for an `integer` id is refused too). Without it there is no foreign key.
   */
  readonly references?: { readonly field: F; readonly model: M } & Accepts<
    CodecOf<M["__fields"][F]>,
    ResourceIdCodec<S>
  >;
}

/**
 * The model of one physical table; its fields are widened so every fasti table has one model type.
 *
 * @returns The model.
 */
function tableModel(
  { model }: ContractHelpers,
  table: string,
  fields: Readonly<
    Record<string, ScalarFieldBuilder> & {
      resourceId: ScalarFieldBuilder;
      start?: ScalarFieldBuilder;
      end?: ScalarFieldBuilder;
    }
  >,
  checks: readonly ReturnType<typeof check>[],
  references: TargetFieldRef | undefined
) {
  return model(table, { fields }).sql(({ cols, constraints }) => ({
    checks: [...checks],
    // The foreign key adds no index: the table's own one starts with the Resource id.
    foreignKeys:
      references === undefined
        ? []
        : [
            constraints.foreignKey(cols.resourceId, references, {
              index: false,
              onDelete: "restrict",
            }),
          ],
    indexes: [
      cols.start === undefined || cols.end === undefined
        ? constraints.index([cols.resourceId], { map: `${table}_resource_idx` })
        : constraints.index([cols.resourceId, cols.start, cols.end], {
            map: `${table}_resource_start_idx`,
          }),
    ],
    table,
  }));
}

/** A contract model of any fasti table. */
type PrismaModel = ReturnType<typeof tableModel>;

/** One model per fasti table, keyed by its physical table name: the Booking model, and one per Plugin table. */
export type PrismaModels<S extends AnySchema> = Record<
  | S["names"]["tables"]["booking"]
  | S["names"]["tables"][TableNamesOf<S["plugins"]>],
  PrismaModel
>;

/**
 * The Prisma column type of a schema column kind. Instants are `timestamptz(3)` read as `Temporal.Instant` (I7);
 * dates are `date` strings, times `time`, JSON `jsonb`, as on Drizzle Postgres. A `dates` list is {@link column}'s.
 *
 * @returns The column type builder.
 */
function columnType(
  { type }: ContractHelpers,
  kind: Exclude<ColumnKind, "dates">
) {
  switch (kind) {
    case "date": {
      return type.Date();
    }

    case "time": {
      return type.Time();
    }

    case "json": {
      return type.Jsonb();
    }

    case "text": {
      return type.String();
    }

    case "uuid": {
      return type.Uuid();
    }

    case "integer": {
      return type.Int();
    }

    case "boolean": {
      return type.Boolean();
    }

    case "instant": {
      return type.DateTime({ as: "temporal", precision: 3 });
    }

    default: {
      throw new Error(`Unknown column kind: ${JSON.stringify(kind)}`);
    }
  }
}

/**
 * A `NOT NULL` column of a schema column kind; `dates` is `date[]`, as on Drizzle Postgres.
 *
 * @returns The field builder.
 */
function column(helpers: ContractHelpers, kind: ColumnKind, name: string) {
  return kind === "dates"
    ? helpers.field
        .column(helpers.type.Date())
        .many({ elementsNullable: true })
        .column(name)
    : helpers.field.column(columnType(helpers, kind)).column(name);
}

/**
 * One field per Developer Field or Plugin table column, keyed by logical name; nullable unless required.
 *
 * @returns The field builders, by logical name.
 */
function fieldColumns(
  helpers: ContractHelpers,
  fields: Columns,
  names: Readonly<Partial<Record<string, string>>>
) {
  return Object.fromEntries(
    Object.entries(fields).map(([name, def]) => {
      const col = column(helpers, def.type.kind, names[name] ?? name);

      return [name, def.required ? col : col.optional()];
    })
  );
}

/**
 * The Booking model. Status is `text` with a `CHECK` over its stored values: the blocking ones, then the rest.
 * It allows what one list would, but a flip of `blocking` changes the contract, so `prisma migration plan` writes a migration to add `backstopStep` to.
 *
 * @returns The Booking model.
 */
function bookingModel(
  schema: AnySchema,
  helpers: ContractHelpers,
  references: TargetFieldRef | undefined
) {
  const names = schema.names.columns.booking;

  const table = schema.names.tables.booking;
  const codec = statusCodec(schema);
  const blocking = codec.blockingStored;
  const rest = codec.allStored.filter((stored) => !blocking.includes(stored));
  const status = sqlIdentifier(names.status);

  return tableModel(
    helpers,
    table,
    {
      id: helpers.field.column(helpers.type.Uuid()).id().column(names.id),
      resourceId: column(
        helpers,
        schema.resource.idType.kind,
        names.resourceId
      ),
      start: column(helpers, "instant", names.start),
      end: column(helpers, "instant", names.end),
      status: column(helpers, "text", names.status),
      ...fieldColumns(helpers, schema.booking.fields, names),
    },
    [
      check({
        // Never an empty list: `booked` always blocks and `cancelled` never does.
        expression: sqlText(
          `${status} in (${blocking.map(sqlLiteral).join(", ")}) or ${status} in (${rest.map(sqlLiteral).join(", ")})`
        ),
        name: `${table}_status_check`,
      }),
    ],
    references
  );
}

/**
 * One Plugin table, with your physical names: `id` (fasti mints it; the database default stays unless `idDefault: false`, as on 0.6's tables, R4), `resourceId`, a timed table's range, then its columns.
 *
 * @returns The Plugin table's model.
 */
function pluginModel(
  schema: AnySchema,
  name: string,
  { columns, idDefault = true, timed }: TableDef,
  helpers: ContractHelpers,
  references: TargetFieldRef | undefined
) {
  const { field, type } = helpers;
  const names = physicalColumns(schema, name);
  const id = field.column(type.Uuid()).id();

  return tableModel(
    helpers,
    physicalTable(schema, name),
    {
      id: (idDefault ? id.default(sql`gen_random_uuid()`) : id).column(
        names("id")
      ),
      resourceId: column(
        helpers,
        schema.resource.idType.kind,
        names("resourceId")
      ),
      ...(timed && {
        start: column(helpers, "instant", names("start")),
        end: column(helpers, "instant", names("end")),
      }),
      ...fieldColumns(
        helpers,
        columns,
        Object.fromEntries(Object.keys(columns).map((c) => [c, names(c)]))
      ),
    },
    [],
    references
  );
}

/**
 * The fasti tables of `schema` as Prisma 8 contract models, keyed and named by your physical
 * table names, with your physical column names, each Plugin table's too.
 * Spread it into your `defineContract` models:
 * `defineContract({}, (helpers) => ({ models: { ...mine, ...prismaModels(schema, helpers) } }))`.
 * Pass `{ references: { model: staff, field: "id" } }` for a foreign key to your Resource model.
 *
 * @experimental While Prisma 8 is a release candidate.
 * @returns The models, keyed by physical table name.
 */
export function prismaModels<
  S extends AnySchema,
  M extends ResourceModel = ResourceModel,
  F extends keyof M["__fields"] & keyof M["refs"] & string = string,
>(
  schema: S,
  helpers: ContractHelpers,
  options: PrismaModelsOptions<S, M, F> = {}
): PrismaModels<S> {
  const { tables } = schema.names;

  const resourceIdTarget =
    options.references === undefined
      ? undefined
      : options.references.model.refs[options.references.field];

  const models: [string, PrismaModel][] = [
    [tables.booking, bookingModel(schema, helpers, resourceIdTarget)],
  ];

  for (const [name, def] of Object.entries(tablesOf(schema.plugins))) {
    models.push([
      physicalTable(schema, name),
      pluginModel(schema, name, def, helpers, resourceIdTarget),
    ]);
  }

  // SAFETY: the keys are S's physical table names: the Booking one, and one per Plugin table.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see above.
  return Object.fromEntries(models) as PrismaModels<S>;
}
