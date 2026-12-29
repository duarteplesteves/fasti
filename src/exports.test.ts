import { readdirSync, readFileSync } from "node:fs";

import { describe, expect, expectTypeOf, it } from "vitest";

import * as adapter from "./adapter/index.js";
import * as core from "./core/index.js";
import * as drizzlePg from "./drizzle/pg/index.js";
import * as drizzleSqlite from "./drizzle/sqlite/index.js";
import * as effect from "./effect/index.js";
import * as root from "./index.js";
import * as memory from "./memory/index.js";
import * as prisma from "./prisma/index.js";
import type { NoKeys } from "./schema/define-schema.js";
import * as testing from "./testing/index.js";

interface PackageJson {
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly exports: Readonly<
    Record<
      string,
      string | { readonly types: string; readonly default: string }
    >
  >;
  readonly peerDependencies: Readonly<Record<string, string>>;
  readonly peerDependenciesMeta: Readonly<
    Record<string, { readonly optional: boolean }>
  >;
}

// SAFETY: our own package.json, shaped as above.
const pkg = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf-8")
) as PackageJson;

interface Entry {
  /** The source entry, relative to `src/`, as its built `.js` path. */
  readonly source: string;
  readonly module: object;
  /** Runtime names only, sorted; types are covered by `tsc` and attw. */
  readonly names: readonly string[];
}

const surface = [
  {
    module: root,
    names: [
      "AdapterError",
      "availability",
      "blocks",
      "buffer",
      "column",
      "createScheduler",
      "defineHook",
      "definePlugin",
      "definePolicy",
      "defineSchema",
      "fail",
      "notice",
      "ok",
    ],
    source: "index.js",
  },
  { module: adapter, names: ["defineAdapter"], source: "adapter/index.js" },
  {
    module: core,
    names: [
      "MAX_DURATION_MINUTES",
      "MAX_EXCEPTIONS",
      "MAX_EXPAND_DAYS",
      "MAX_GRID_TIMES",
      "MAX_RULES",
      "checkRule",
      "detectConflicts",
      "expandRules",
      "findFreeSlots",
      "isSlotValid",
      "withBlockingFlag",
    ],
    source: "core/index.js",
  },
  {
    module: drizzlePg,
    names: [
      "availabilityRuleTable",
      "backstopSql",
      "blockTable",
      "bookingTable",
      "drizzleAdapter",
      "recordTables",
    ],
    source: "drizzle/pg/index.js",
  },
  {
    module: drizzleSqlite,
    names: [
      "availabilityRuleTable",
      "blockTable",
      "bookingTable",
      "drizzleAdapter",
      "recordTables",
    ],
    source: "drizzle/sqlite/index.js",
  },
  {
    module: effect,
    names: ["Scheduler", "defineHook", "definePlugin", "definePolicy"],
    source: "effect/index.js",
  },
  { module: memory, names: ["memoryAdapter"], source: "memory/index.js" },
  {
    module: prisma,
    names: [
      "backstopSql",
      "backstopStep",
      "prismaAdapter",
      "prismaModels",
      "prismaSchema",
    ],
    source: "prisma/index.js",
  },
  {
    module: testing,
    names: ["conformanceCases", "conformancePlugin", "runCase", "testAdapter"],
    source: "testing/index.js",
  },
] as const satisfies readonly Entry[];

function subpath(source: string): string {
  const dir = source.replace(/\/?index\.js$/u, "");

  return dir === "" ? "." : `./${dir}`;
}

describe("package export surface", () => {
  it("maps exactly these subpaths", () => {
    expect(Object.keys(pkg.exports).toSorted()).toStrictEqual(
      [...surface.map((e) => subpath(e.source)), "./package.json"].toSorted()
    );
  });

  it.each(surface)(
    "$source: its subpath resolves to it, and it exports exactly its names",
    (e) => {
      expect(pkg.exports[subpath(e.source)]).toStrictEqual({
        default: `./dist/${e.source}`,
        types: `./dist/${e.source.replace(/\.js$/u, ".d.ts")}`,
      });
      expect(Object.keys(e.module).toSorted()).toStrictEqual(e.names);
    }
  );

  it("effect/index.js exports the type TxOf", () => {
    expectTypeOf<effect.TxOf<adapter.Adapter<"tx">>>().toEqualTypeOf<"tx">();
  });

  it("index.js exports the 0.3 error, params and `also` context types", () => {
    type S = root.AnySchema;

    expectTypeOf<
      root.StatusMismatch["_tag"]
    >().toEqualTypeOf<"StatusMismatch">();
    expectTypeOf<
      root.TransitionNotDeclared["_tag"]
    >().toEqualTypeOf<"TransitionNotDeclared">();
    expectTypeOf<root.Vetoed<"no">>().toEqualTypeOf<{
      readonly _tag: "Vetoed";
      readonly reason: "no";
    }>();
    expectTypeOf<root.RescheduleParams<S>>().toHaveProperty("id");
    expectTypeOf<root.TransitionParams<S>>().toHaveProperty("from");
    expectTypeOf<root.CancelParams<S>>().toHaveProperty("id");
    expectTypeOf<root.BookAlso<S, "tx">["tx"]>().toEqualTypeOf<"tx">();
    expectTypeOf<root.ChangeAlso<S, "tx">>().toHaveProperty("previous");
    expectTypeOf<root.SetAvailabilityAlso>().toHaveProperty("rules");
    expectTypeOf<root.CreateBlockAlso<NoKeys>>().toHaveProperty("block");
    expectTypeOf<root.UpdateBlockAlso<NoKeys>>().toHaveProperty("previous");
    expectTypeOf<root.DeleteBlockAlso<NoKeys>>().toHaveProperty("previous");
  });

  it("index.js exports the diagnostics types, free of Effect", () => {
    expectTypeOf<root.DiagnosticHandler>().toEqualTypeOf<
      (event: root.Diagnostic) => void
    >();
    expectTypeOf<root.WriteOptions>().toEqualTypeOf<{
      readonly onDiagnostic?: root.DiagnosticHandler;
    }>();
    expectTypeOf<root.Diagnostic["phase"]>().toEqualTypeOf<
      "transactionEntry" | "transaction" | "afterCommit"
    >();
  });

  it("the package's only required dependency is effect, as a peer (ADR 012)", () => {
    const required = Object.entries(pkg.peerDependencies).filter(
      ([name]) => pkg.peerDependenciesMeta[name]?.optional !== true
    );

    expect(pkg.dependencies).toBeUndefined();
    expect(required).toStrictEqual([["effect", "^4.1"]]);
  });

  it("the Core imports nothing outside itself", () => {
    const coreDir = new URL("core/", import.meta.url);

    const sources = readdirSync(coreDir).filter(
      (f) => f.endsWith(".ts") && !f.endsWith(".test.ts")
    );

    const outside = sources.flatMap((f) =>
      [
        ...readFileSync(new URL(f, coreDir), "utf-8").matchAll(
          /\bfrom\s+["'](?<specifier>[^"']+)["']/gu
        ),
      ].flatMap((m) => {
        const specifier = m.groups?.["specifier"] ?? "";

        return specifier.startsWith("./") ? [] : [specifier];
      })
    );

    expect(sources).not.toHaveLength(0);
    expect(outside).toStrictEqual([]);
  });
});
