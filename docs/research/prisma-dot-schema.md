# How fasti's tables get into a `.prisma` contract (Prisma 8)

Research for [#266](https://github.com/duarteplesteves/fasti/issues/266). Prisma 8 only.

Tested against `@prisma/orm-postgres` **8.0.0-rc.28**, the version this repo installs, with the `prisma` CLI at **8.0.0-rc.41** and Postgres 18 (local). Unless a claim cites a file, it was checked by running it: a scratch project with a multi-file `.prisma` contract, `prisma contract emit`, `prisma migration plan`, `prisma db migrate` and `prisma db verify`.

Sources:

- **The installed package.** `node_modules/@prisma/orm-postgres`: `dist/*.d.mts` and the skill shipped in `skills/prisma-8/references/` (`contract.md`, `migrations.md`, `upgrade-extension.md`).
- **Prisma's PSL provider.** `@prisma/orm-family-sql/dist/contract-psl__provider.mjs` and `interpreter-*.mjs`.
- **Published packages.** `@prisma/orm-better-auth`, `@prisma/orm-extension-paradedb` and `@prisma/orm-extension-supabase`, all 8.0.0-rc.28, from the npm tarballs.
- **Prior research.** [Prisma 8 adapter research](https://github.com/duarteplesteves/fasti/blob/research/prisma-8-adapter/docs/research/prisma-8-adapter.md).

## Summary

- **PSL can say everything `prismaModels` builds.** A hand-written `.prisma` file for the renamed parity schema emits a contract with the **same `storageHash`** as `prismaModels` (`c0e80093…`). Both have the same columns, codecs, nullability, defaults, named indexes, the Status `CHECK` and the foreign key.
- **The foreign key needs a field only on fasti's side.** The developer's Resource model stays untouched.
- **Multi-file contracts work with a glob, not a directory.** `contract: { path: './src/prisma/*.prisma' }` reads `app.prisma` and `fasti.prisma` as one contract, and models in one file can reference models in the other. A directory path fails with `EISDIR`, although the `.d.ts` says directories work.
- **Contract spaces don't fit fasti.** A contract space is a contract plus migrations that the package builds and ships at publish time. They can't follow one app's names, Plugins or Developer Fields. Prisma's own Better Auth integration, which faces the same problem, doesn't use one either: its models go into the app's contract.
- **Recommendation: option 1 (a string), written from `prisma.config.ts`.** fasti ships `prismaSchema(schema, options): string`. The guide has the developer write it to `fasti.prisma` in `prisma.config.ts`. Prisma evaluates that file before every command, so `fasti.prisma` is regenerated each time and can't go stale against `defineSchema`. Option 2's outcome comes with no fasti CLI to build.
- **Found on the way: the guide's backstop step is broken.** The existing guide says to add the backstop in its own migration from `prisma migration new`. Without a contract change, Prisma refuses that migration. Put the `rawSql` step in the planned migration that creates the Booking table.

## 1. Can `.prisma` express what `prismaModels` builds?

**Yes, all of it.** These are the mappings that gave an identical `storageHash`:

| `prismaModels` (TS builder) | PSL | Storage |
| --- | --- | --- |
| `type.Uuid()` | `Uuid` | `pg/uuid@1` |
| `type.Int()` (Resource id `integer`) | `Int4` (or `Int`) | `pg/int4@1` |
| `type.String()` | `String` | `pg/text@1` |
| `type.Boolean()` | `Boolean` | `pg/bool@1` |
| `type.DateTime({ as: "temporal", precision: 3 })` | `DateTime(as: temporal, precision: 3)` | `pg/timestamptz-temporal@1`, precision 3 (`Temporal.Instant`) |
| `type.Date()` | `Date` | `pg/date-string@1` |
| `type.Time()` | `Time` | `pg/time-string@1` |
| `type.Jsonb()` | `Json(storage: jsonb)` | `pg/jsonb@1` |
| `dates`: `.many({ elementsNullable: true })` | `Date?[]` | `pg/date`, `many: { elementNullable: true }` |
| `.optional()` | `T?` (also after a call: `DateTime(as: temporal, precision: 3)?`) | `nullable: true` |
| `.column(name)` | `@map("name")`; table: `@@map("table")` | physical names |
| `.default(sql\`gen_random_uuid()\`)` | `@default(sql\`gen_random_uuid()\`)` | `default: { kind: "function", … }` |
| `constraints.index([...], { map })` | `@@index([...], map: "<table>_resource_start_idx")` | exact index name |
| `check({ expression, name })` | `@@check(expression: sql\`…\`, name: "<table>_status_check")` | `<name>_<8-hex hash>`, the same hash on both sides |
| `foreignKey(..., { index: false, onDelete: "restrict" })` | `@relation(fields: [resourceId], references: [id], onDelete: Restrict, index: false)` | the same FK, no extra index |

Things to know:

- **The foreign key adds an index unless told not to.** Without `index: false`, PSL adds a `<table>_<column>_idx_<hash>` index on the foreign key column, which `prismaModels` deliberately leaves out. The relation's `index:` argument comes from the PSL interpreter source (`parsedRelation.index`); it isn't in the skill docs.
- **`@db.X` is gone.** Native types are written as bare types. `@default(uuid())` is refused: a client-side value is written `@onCreate(...)` (`contract.md`, "Values the client generates").
- **`index: name:` versus `map:`.** `name:` adds a hash to the physical name. `map:` keeps it exactly, which `prismaModels` needs (`contract.md`, `@@index`).
- **`btree_gist` can go in the contract.** `extension btree_gist {}` in a `.prisma` file plans as `CREATE EXTENSION IF NOT EXISTS "btree_gist"` (verified). The `EXCLUDE` constraint itself can't be expressed. Declaring the extension changes the `storageHash`, so the TypeScript side would need the same declaration to stay at parity (`entities: [extension('btree_gist')]`; not tested in TS).
- **The domain differs, the storage doesn't.** The PSL relation gives fasti's models a `resource` relation in the contract's domain, which the TS builder's bare foreign key doesn't. The adapter uses `tx.sql.public[<table>]`, which is keyed by physical table name, so it doesn't notice.

### Where the backstop SQL lives

In a `rawSql` step in the `migration.ts` of a planned migration.

What worked:

1. `prisma migration plan --name init` renders the migration that creates the tables.
2. Add a `rawSql({ id, label, operationClass: 'additive', target: { id: 'postgres' }, precheck: [], execute: [...backstopSql steps], postcheck: [pg_constraint check] })` to its `operations`, and `rawSql` to its import line.
3. Run `node migrations/app/<dir>/migration.ts` to re-emit, then `prisma db migrate`.

What that gave:

- The constraint exists, and `db verify` passes.
- A later `migration plan`, adding a column and renaming a table, didn't touch it.

A backstop-only migration doesn't work:

- `prisma migration new` refuses when the contract hasn't changed (`MIGRATION.NO_CHANGES`) and needs `--from <hash>`.
- `db migrate` then refuses the result with `MIGRATION.CONTRACT_SPACE_VIOLATION`: "source equal to target … with no data invariant — a true no-op self-edge".
- With an `invariantId` and `operationClass: 'data'` it's accepted, but `db migrate` reports "Already up to date" and never runs it. It runs only when a ref requires that invariant (`migration-review.md`; not tested further).

So the backstop goes into a migration that changes the contract. The existing `databases.md` instruction ("create a raw SQL migration with `prisma migration new`") hits this on both contract sources. Flipping a Status's `blocking` changes no `CHECK`, so it has no contract change to ride on: **unresolved**.

## 2. The foreign key to the developer's Resource model

**Prisma 8 needs a relation field on one side only.** "The other model gets a relation … only when it declares the back-reference itself" (`contract.md`, "Edit a model / field / relation (PSL)").

Verified: `app.prisma` declares `model TestStaff { id Int4 @id @@map("test_staff") }` with no back-reference. `fasti.prisma` declares `resource TestStaff @relation(fields: [resourceId], references: [id], onDelete: Restrict, index: false)` on each fasti model. It emits, and the storage matches `prismaModels(…, { references })`.

So fasti's file carries the relation and the developer adds nothing. They name their model and key field as strings: `references: { model: "Staff", field: "id" }`.

What's lost against the TS path:

- **Type checking of the target.** `prismaModels` refuses an `int8` target for an `integer` id through `Accepts`. In PSL, fasti can't see the developer's model, and `prisma contract emit` doesn't check the types either: a `Int4` → `Uuid` foreign key and a `Int4` → `BigInt` one both emit. Postgres rejects `int4`→`uuid` at migrate time, but accepts `int4`→`int8`.
  - **Mitigation:** a runtime check in `prismaAdapter`, which can read `db.contract` (`PostgresStaticContext.contract`, `.d.ts`). See §4.
- **The relation field's name.** It must not collide with a Developer Field or Plugin column name. Pick a name fasti reserves.

Dropping the foreign key, or moving it to raw SQL, isn't needed.

## 3. Multi-file schemas

- **A glob works.** `contract: { path: './src/prisma/*.prisma', requiredCapabilities: [...] }` merges every matched file into one contract, and `p_bookings` in `fasti.prisma` references `TestStaff` in `app.prisma` (verified). The provider sorts the matched paths, parses each and merges their sources (`contract-psl__provider.mjs`, `load`).
- **A directory doesn't.** `path: './src/prisma'` or `'./src/prisma/'` fails with `PSL_SCHEMA_READ_FAILED … EISDIR`. The provider passes the path straight to `readFile` without expanding it. Yet `PostgresContractEntry`'s doc comment in `@prisma/orm-postgres/dist/config.d.mts` says "(`.prisma`, a glob or a directory)", so this may be a Prisma bug. The guide should say glob.
- **Every file needs `// use prisma-8` as its first line.** Once one matched file opts in, files without the header are skipped silently (`contract-psl__provider.mjs`). So fasti's file must carry the header, or its models silently vanish.
- **Contract source is one or the other.** `contract` takes one `.prisma` glob or one `.ts` file, not both (`config.d.mts`). A PSL user can't spread `prismaModels` into a TS file alongside their PSL.

## 4. Staleness

The risk is a `fasti.prisma` that no longer matches `defineSchema`: a renamed column, a new Plugin, a new Developer Field.

- **Regenerate in `prisma.config.ts` (recommended; verified).** A `writeFileSync('./src/prisma/fasti.prisma', prismaSchema(schema, …))` at the top of `prisma.config.ts` runs before Prisma resolves the glob, on `contract emit`, `migration plan`, `db migrate` and the rest. The file can't drift from `defineSchema` while Prisma tooling is in use.
  - Prisma's config loader resolves a TypeScript import of the developer's schema module, with `.js` specifiers, as fasti's modules use (verified).
  - The schema module must be importable without side effects: no database client at module scope.
- **Runtime check in `prismaAdapter` (recommended as a follow-up).** The adapter is given the schema when it's bound and the client exposes `db.contract`. It can compare each fasti table's columns (names, codecs, nullability) and the foreign key target's codec against what `schema` needs, and refuse with a message that says what's wrong.
  - This catches a `contract.json` that wasn't re-emitted after a schema change, on both contract sources. It's what `@prisma/orm-better-auth` does: it compares the contract with what Better Auth needs and fails requests with a message saying what to add (its README, "When the contract is missing something").
  - Today the adapter throws only when a whole table is missing (`prisma-adapter.ts`, `tableOf`).
- **A test helper in `@fastijs/scheduler/testing`.** It isn't needed: `expect(readFileSync(path, 'utf8')).toBe(prismaSchema(schema, opts))` is one line with what fasti already exports. The guide can show it for teams that commit the file without the config hook.
- **A hash comment in the file.** It only detects hand edits, not `defineSchema` changes, unless something recomputes it, and then it's the same comparison as above. Not worth it.

## 5. Contract spaces (option 3)

- **Public and documented?** Only for extension authors, through the platform SPI.
  - `ControlExtensionDescriptor.contractSpace?: ContractSpace`, where `ContractSpace = { contractJson, migrations: MigrationPackage[], headRef }` (`@prisma/orm-framework` `control-*.d.mts`).
  - Extensions build it with `contractSpaceFromJson` from `@prisma/orm-toolchain/migration-tools/spaces`. ParadeDB's `control.mjs` imports exactly that.
  - It's described in `upgrade-extension.md` and ADR 212 as the "contract-space-package layout". App code is told never to import the platform packages (`contract.md`, Common Pitfalls #4). An extension names them as peers and follows a breaking-change upgrade chain (`upgrade-extension.md`).
- **Fixed at publish.** The space's `contract.json`, its migrations and `refs/head.json` are files the package emits and plans with `prisma migration plan` when it's built. `contractSpaceFromJson` "reads … as the stored files they are" and wants the imported `refs/head.json`, "not an object built in code" (rc.25→rc.26 extension upgrade notes). A space can't carry one app's table names, Resource id type, Plugins or Developer Fields. Generating its migrations per app would mean fasti planning migrations for every app.
- **Can the app's client query it?** The app reaches another space's models through cross-space relations (`supabase:auth.AuthUser`; `contract.md`, "Cross-contract foreign keys").
  - The adapter builds its queries with `tx.sql.public[<table>]`, which is built from the app's contract. A table in another space wouldn't be there (inferred from `queries.md`, "Namespace-aware accessors"; not tested). Only `tx.raw.sql` would reach it.
  - The app's migrations would reference fasti's space for the foreign key the other way round: the Resource table is in the app's space, which an extension's space can't depend on.
- **How migrations apply.** `db migrate` applies every space's pending migrations in one transaction, extensions alphabetically and then the app (`migrations.md`, "Apply atomicity").
- **Published users.**
  - `@prisma/orm-extension-supabase`: the `auth` and `storage` schemas as external tables.
  - `@prisma/orm-extension-paradedb`: a migrations-only space that installs `pg_search`.
  - `@prisma/orm-better-auth` is a library with its own tables, like fasti, and doesn't use a space. Its models go into the app's PSL contract, written by `auth generate` or pasted from its README.

**Verdict: not suitable.** It's the extension SPI, fixed at publish time, it would break `tx.sql` access, and Prisma's own closest precedent doesn't use it.

## 6. Parity

**Compare storage hashes in-process.** The public facades can compile PSL without the CLI (verified):

```ts
import { defineConfig, postgres18, postgresDriver } from "@prisma/orm-postgres/config";
import { createPostgresControlClient } from "@prisma/orm-postgres/control";

const config = defineConfig({
  contract: { path: `${dir}/*.prisma`, requiredCapabilities: [...postgres18, ...postgresDriver] },
  output: `${dir}/out/contract.json`,
});
const result = await createPostgresControlClient().emit({
  contractConfig: { source: config.contract.source, output: `${dir}/out/contract.json`, typesModule: "@prisma/orm-postgres/contract-types" },
});
// result.ok && result.value.storageHash
```

`result.value.storageHash` equals `defineContract(…).storage.storageHash` from the in-memory TS contract (both `c0e80093…` for the renamed schema).

So `model-parity.test.ts` can do this:

1. Write `prismaSchema(renamedParitySchema, { references: { model: "TestStaff", field: "id" } })`, `prismaSchema(defaultParitySchema)` and a one-model `app.prisma` to a temp dir.
2. Emit, and assert `storageHash` equals the existing `contract`'s.
3. On failure, diff `storage.namespaces.public.entries.table`.

The `emit` writes `contract.json` and `contract.d.ts` to `output`, so use a temp dir.

**Mind the CLI version.** `prisma@8.0.0-rc.28` bundles `@prisma/orm-toolchain` 8.0.0-rc.20 and crashes on any `.prisma` file (`Cannot use 'in' operator to search for 'kind' in typeChoice`). The CLI that pairs with `@prisma/orm-postgres` 8.0.0-rc.28 is `prisma@8.0.0-rc.41`, whose dependencies pin the rc.28 packages (`npm view prisma@8.0.0-rc.41 dependencies`). The in-process route avoids the CLI.

## 7. The three options compared

| | 1. String (`prismaSchema`) | 2. File fasti writes (`fasti prisma emit`) | 3. Extension contract space |
| --- | --- | --- | --- |
| **Developer steps** | Switch `contract` to a glob. Add 3 lines to `prisma.config.ts` (import schema, `writeFileSync`). Then the usual `contract emit` / `migration plan` / `db migrate`. | Switch to a glob. Run `fasti prisma emit` after each `defineSchema` change, or wire it into scripts. | One line in `extensions`. |
| **Rename / add a Plugin** | Regenerated on the next Prisma command. With stable model names, changed `@@map` / `@map` plan as `RENAME` (verified for tables and columns, no `--rename`). New Plugin tables plan as `CREATE TABLE`. | Same, once the command is rerun. | Impossible: the space is fixed at publish. |
| **Staleness caught by** | Can't drift while Prisma tooling runs. Plus the runtime check. | Nothing until someone reruns. Needs a check command or test. | n/a |
| **fasti builds** | A PSL renderer (about the size of `models.ts`), a parity test, a guide section. Later, the runtime check. | The same renderer, plus a CLI that loads the developer's TS schema module (a TS loader, path config, a `bin`), its tests and docs. | The extension SPI against platform packages, prebuilt migrations, raw-SQL access in the adapter. It still can't serve per-app schemas. |
| **fasti maintains** | The renderer tracks PSL syntax across RCs. The parity test catches drift. | The same, plus the CLI. | An SPI with a breaking upgrade chain every RC. |

**Model names.** The renderer should give fasti's models stable names that are independent of physical names, with `@@map` holding the physical table. Then a rename in `names` is a `@@map` change, which Prisma plans as `ALTER TABLE … RENAME`. If the model name were the physical name, the model itself would change. The adapter addresses tables by physical name, so model names are free. A prefix avoids collisions with the developer's models, for example `FastiBooking`, `FastiAvailabilityRule`.

## 8. Recommendation

**Option 1:** `prismaSchema(schema, options?: { references?: { model: string; field: string } }): string`, exported from `@fastijs/scheduler/prisma`.

- It renders the PSL equivalent of `prismaModels`, with the header line, models with stable names, `@@map` / `@map`, `index: false` on the relation, `map:` indexes and the `name:` check.
- The guide writes it to `fasti.prisma` from `prisma.config.ts`.
- The parity test extends `model-parity.test.ts` through `createPostgresControlClient().emit`.
- Follow-ups:
  - A contract check in `prismaAdapter` against `db.contract`. It covers staleness after deploy and the foreign key type check that PSL loses.
  - A fix to the backstop instructions in `databases.md`: put the `rawSql` step in the planned migration.

Option 2 adds a CLI for nothing the config hook doesn't already give. Option 3 can't do the job.

## 9. Draft guide section

````markdown
### With a `.prisma` contract

If your contract is written in `.prisma` files, fasti's models go in a file of their own, `fasti.prisma`, which `prisma.config.ts` rewrites from your schema every time Prisma runs. Don't edit it by hand.

1. Point `contract` at a glob, so Prisma reads your file and fasti's as one contract:

   ```typescript
   // prisma.config.ts
   import 'dotenv/config';
   import { writeFileSync } from 'node:fs';
   import { defineConfig as ormConfig, postgres18, postgresDriver } from '@prisma/orm-postgres/config';
   import { definePrismaConfig } from 'prisma/config';
   import { prismaSchema } from '@fastijs/scheduler/prisma';
   import { schema } from './src/schedule';

   writeFileSync(
     './src/prisma/fasti.prisma',
     prismaSchema(schema, { references: { model: 'Staff', field: 'id' } }),
   );

   export default definePrismaConfig({
     orm: ormConfig({
       contract: {
         path: './src/prisma/*.prisma',
         requiredCapabilities: [...postgres18, ...postgresDriver],
       },
       db: { connection: process.env['DATABASE_URL']! },
     }),
   });
   ```

   Use a glob, not a directory. Keep `schema` in a module with no side effects: `prisma.config.ts` imports it.

2. `references` names your Resource model and its key field. fasti's models declare the foreign key (`ON DELETE RESTRICT`); your model needs no new field. The field's type must be the Resource id's exactly: `Int4` for `column.integer()`, `String` for `column.text()`, `Uuid` for `column.uuid()`. Without `references` there is no foreign key.

3. Run Prisma as usual: `prisma contract emit`, `prisma migration plan --name fasti`, then add [the backstop](#the-backstop) to that migration before `prisma db migrate`:
   - In `migrations/app/<timestamp>_fasti/migration.ts`, add `rawSql` to the `@prisma/orm-postgres/migration` import and append one step to `operations`, with the statements from `backstopSql(schema)` as its `execute` steps and a `pg_constraint` check as its `postcheck`.
   - Run `node migrations/app/<timestamp>_fasti/migration.ts` to re-emit it, then `prisma db migrate`.

When you rename a table or column in `names`, add a Plugin or change a Developer Field, the next Prisma command rewrites `fasti.prisma`, and `prisma migration plan` writes the migration. Renames plan as `RENAME`, not as a drop and an add. Commit `fasti.prisma` with your migrations.
````

## Unverified

- **A runtime contract check in the adapter.** `db.contract` is in the `.d.ts`, but no check was built or run.
- **Backstop-only migrations through an invariant and a ref.** Only how far they got is recorded above.
- **The TypeScript side of `extension('btree_gist')`.**
- **Whether a directory `contract` path is meant to work.** The doc comment says so and the code says no.
- **Whether `tx.sql` reaches another contract space's tables.** Inferred from the docs.
- **How `prisma db update`, the dev path, treats a `rawSql` constraint.** As in the prior research.
