import { check, sql } from "@prisma/orm-postgres/contract-builder";
import type {
  ContractModelBuilder,
  ScalarFieldBuilder,
  defineContract,
} from "@prisma/orm-postgres/contract-builder";

import type { ColumnKind } from "../schema/column.js";
import type { AnySchema } from "../schema/define-schema.js";
import type { Accepts } from "../schema/references.js";
import type { TableNamesOf } from "../schema/table.js";
import { prismaTables } from "./tables.js";
import type { FastiTable } from "./tables.js";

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
 * A fasti table's fields, by logical name.
 *
 * @returns The field builders.
 */
function tableFields(helpers: ContractHelpers, t: FastiTable) {
  const id = helpers.field.column(helpers.type.Uuid()).id();

  return {
    id: (t.id.generated ? id.default(sql`gen_random_uuid()`) : id).column(
      t.id.column
    ),
    ...Object.fromEntries(
      t.columns.map((c) => {
        const col = column(helpers, c.kind, c.column);

        return [c.field, c.nullable ? col.optional() : col];
      })
    ),
  };
}

/**
 * The model of one fasti table; its fields are widened so every fasti table has one model type.
 *
 * @returns The model.
 */
function tableModel(
  helpers: ContractHelpers,
  t: FastiTable,
  fields: Readonly<Record<string, ScalarFieldBuilder>>,
  references: TargetFieldRef | undefined
) {
  return helpers.model(t.table, { fields }).sql(({ cols, constraints }) => {
    // `prismaTables` names only fields it declares: a miss is a defect in it.
    function ref(name: string) {
      const col = cols[name];

      if (col === undefined) {
        throw new Error(`prismaModels: ${t.table} has no field ${name}`);
      }

      return col;
    }

    return {
      checks:
        t.check === null
          ? []
          : [
              check({
                expression: sqlText(t.check.expression),
                name: t.check.name,
              }),
            ],
      // The foreign key adds no index: the table's own one starts with the Resource id.
      foreignKeys:
        references === undefined
          ? []
          : [
              constraints.foreignKey(ref("resourceId"), references, {
                index: false,
                onDelete: "restrict",
              }),
            ],
      indexes: [
        constraints.index(t.index.fields.map(ref), { map: t.index.map }),
      ],
      table: t.table,
    };
  });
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
 * The fasti tables of `schema` as Prisma 8 contract models, keyed and named by your physical
 * table names, with your physical column names, each Plugin table's too.
 * Spread it into your `defineContract` models:
 * `defineContract({ requiredCapabilities: [...postgres18, ...postgresDriver] }, (helpers) => ({ models: { ...mine, ...prismaModels(schema, helpers) } }))`.
 * Pass `{ references: { model: staff, field: "id" } }` for a foreign key to your Resource model.
 *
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
  const resourceIdTarget =
    options.references === undefined
      ? undefined
      : options.references.model.refs[options.references.field];

  const models = prismaTables(schema).map(
    (t) =>
      [
        t.table,
        tableModel(helpers, t, tableFields(helpers, t), resourceIdTarget),
      ] as const
  );

  // SAFETY: the keys are S's physical table names: the Booking one, and one per Plugin table.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see above.
  return Object.fromEntries(models) as PrismaModels<S>;
}
