import assert from "node:assert/strict";

import { availability, blocks, column, defineSchema } from "@fastijs/scheduler";
import type { AnySchema } from "@fastijs/scheduler";

/**
 * What a custom Adapter's `"records"` group needs from a schema: each Plugin table, by logical name.
 *
 * @returns Each table's physical name, whether it is timed, its declared columns and its physical column names.
 */
function pluginTables(schema: AnySchema) {
  return new Map(
    schema.plugins
      .flatMap((plugin) => Object.entries(plugin.tables))
      .map(([table, { columns, timed }]) => [
        table,
        {
          // The columns the Plugin declares, each with its kind (`type.kind`) and whether it's `required`.
          columns,
          // Physical column names by logical name: the Plugin's columns and fasti's own (`id`, `resourceId`,
          // and on a timed table `start` and `end`), which `columns` above leaves out.
          columnNames: schema.names.columns[table],
          name: schema.names.tables[table],
          timed,
        },
      ])
  );
}

const schema = defineSchema({
  names: {
    columns: { block: { reason: "block_reason", start: "starts_at" } },
    tables: { block: "staff_block" },
  },
  plugins: [
    availability(),
    blocks({ fields: { reason: { required: true, type: column.text() } } }),
  ],
});

const tables = pluginTables(schema);

// Timed, with a renamed table, a renamed column of the Plugin's and a renamed one of fasti's.
const block = tables.get("block");
assert.equal(block?.name, "staff_block");
assert.equal(block.timed, true);
assert.equal(block.columns.reason?.type.kind, "text");
assert.equal(block.columns.start, undefined);
assert.deepEqual(block.columnNames, {
  end: "end",
  id: "id",
  reason: "block_reason",
  resourceId: "resourceId",
  start: "starts_at",
});

// Untimed, with default names: no `start` or `end`.
const rule = tables.get("availabilityRule");
assert.equal(rule?.name, "availabilityRule");
assert.equal(rule.timed, false);
assert.equal(rule.columnNames?.id, "id");
assert.equal(rule.columnNames.start, undefined);

console.log("Found every Plugin table.");
