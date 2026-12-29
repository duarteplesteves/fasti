import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  defineConfig,
  postgres18,
  postgresDriver,
} from "@prisma/orm-postgres/config";
import { createPostgresControlClient } from "@prisma/orm-postgres/control";
import postgres from "@prisma/orm-postgres/runtime";
import { contractFromJson } from "@prisma/orm-postgres/static";

import { freshDatabase } from "./postgres.js";
import type { FreshDatabase } from "./postgres.js";

/** What every test contract requires: the newest Postgres, and transactions. */
export const requiredCapabilities = [...postgres18, ...postgresDriver] as const;

/** An instant column Prisma reads as `Temporal.Instant`, as `prismaSchema` declares it. */
export const TEMPORAL = "DateTime(as: temporal, precision: 3)";

/** An instant column Prisma reads as `Date`: Prisma's default. */
export const DATE = "DateTime";

/**
 * A `.prisma` file from `prismaSchema` with its instant columns' types replaced: `typeAt` gives the type of each, by position.
 * Throws when the file has none, so a change to the generated type can't leave a test on Temporal unnoticed.
 */
export function withInstants(
  file: string,
  typeAt: (index: number) => string
): string {
  const [head = "", ...rest] = file.split(TEMPORAL);

  if (rest.length === 0) {
    throw new Error(`withInstants: no ${TEMPORAL} column in the file`);
  }

  return rest.reduce((text, part, i) => text + typeAt(i) + part, head);
}

/** A contract the Postgres client accepts. */
type AnyContract = Parameters<typeof postgres>[0]["contract"];

/** A Prisma client on `pool`, with a transaction deadline when `timeout` is given. */
export function prismaOn<C extends AnyContract>(
  contract: C,
  pool: FreshDatabase["pool"],
  timeout?: number
): ReturnType<typeof postgres<C>> {
  // SAFETY: the same pg Pool at runtime; Prisma pins its own copy of @types/pg, so the types differ.
  // oxlint-disable-next-line anti-slop/no-chained-type-assertions -- two copies of one declaration.
  const pg = pool as unknown as NonNullable<
    Parameters<typeof postgres>[0]["pg"]
  >;

  return postgres({
    contract,
    pg,
    transactionOptions: timeout === undefined ? undefined : { timeout },
  });
}

/** A fresh database for one test file, with `contract` applied. */
export interface PrismaTestDatabase<C extends AnyContract> {
  /** The database's own URL. */
  readonly url: string;
  readonly db: ReturnType<typeof postgres<C>>;
  /** The pool `db` runs on, for statements outside Prisma (resets, a Drizzle client on the same database). */
  readonly pool: FreshDatabase["pool"];
  /** Close the client and drop the database. */
  readonly drop: () => Promise<void>;
}

/**
 * Create `fasti_<random>` on the server at `url` and apply `contract` with Prisma's own
 * `db init` (ADR 013: no hand-written DDL).
 */
export async function prismaTestDatabase<C extends AnyContract>(
  url: string,
  contract: C
): Promise<PrismaTestDatabase<C>> {
  const fresh = await freshDatabase(url);
  // `db init` reads refs from a migrations directory; an empty one means "from an empty database".
  const migrationsDir = await mkdtemp(path.join(tmpdir(), "fasti-prisma-"));

  async function drop(): Promise<void> {
    await rm(migrationsDir, { force: true, recursive: true });
    // The client was given the pool, so ending it is the pool owner's job.
    await fresh.drop();
  }

  const control = createPostgresControlClient({ connection: fresh.url });

  try {
    try {
      const init = await control.dbInit({
        contract,
        invocation: {
          configPath: undefined,
          cwd: process.cwd(),
          dbGiven: true,
        },
        migrationsDir,
        mode: "apply",
      });

      if (!init.ok) {
        throw new Error("prismaTestDatabase: db init failed", {
          cause: init.failure,
        });
      }
    } finally {
      // Before any drop: `with (force)` would kill its connection mid-close.
      await control.close();
    }
  } catch (error) {
    // Don't leave a fasti_* database behind when db init fails.
    await drop();
    throw error;
  }

  return {
    db: prismaOn(contract, fresh.pool),
    drop,
    pool: fresh.pool,
    url: fresh.url,
  };
}

/**
 * The contract Prisma compiles from `.prisma` files, by file name, through its in-process `emit` (no CLI, no database).
 * Throws when Prisma refuses them.
 */
export async function pslContract(
  files: Readonly<Record<string, string>>
): Promise<AnyContract> {
  const dir = await mkdtemp(path.join(tmpdir(), "fasti-psl-"));

  try {
    await Promise.all(
      Object.entries(files).map(async ([name, text]) => {
        await writeFile(path.join(dir, name), text);
      })
    );
    const output = path.join(dir, "out", "contract.json");

    const { contract } = defineConfig({
      contract: {
        path: `${dir}/*.prisma`,
        requiredCapabilities,
      },
      output,
    });

    if (contract === undefined) {
      throw new Error("pslContract: defineConfig gave no contract source");
    }

    const emitted = await createPostgresControlClient().emit({
      contractConfig: {
        output,
        source: contract.source,
        typesModule: "@prisma/orm-postgres/contract-types",
      },
    });

    if (!emitted.ok) {
      throw new Error("pslContract: emit failed", { cause: emitted.failure });
    }

    return contractFromJson(JSON.parse(emitted.value.contractJson));
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
}
