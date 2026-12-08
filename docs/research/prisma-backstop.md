# How the backstop gets into a Prisma 8 migration

Research for [#268](https://github.com/duarteplesteves/fasti/issues/268). Prisma 8 only. It follows [How fasti's tables get into a `.prisma` contract](https://github.com/duarteplesteves/fasti/blob/research/prisma-dot-schema/docs/research/prisma-dot-schema.md) (#266).

Tested with `@prisma/orm-postgres` **8.0.0-rc.28** (the version this repo installs), the `prisma` CLI **8.0.0-rc.41**, Postgres **17.12** and Node 26.13. fasti was packed from `main` (`npm pack`) and installed into a scratch project with a **TypeScript contract**: `defineContract` + `prismaModels(schema, h, { references })`. A claim marked *verified* was run there. Other claims cite a file.

Sources:

- **The installed package.** `node_modules/@prisma/orm-postgres`: `dist/migration.d.mts`, which re-exports `@prisma/orm-target-postgres/target/migration`, and the skill in `skills/prisma-8/references/` (`migrations.md`, `migration-model.md`, `migration-review.md`).
- **Prisma's tooling source.** `@prisma/orm-toolchain/dist/aggregate-tysjgqcQ.mjs` (the self-edge rule) and `invariants-DMWGOXqn-DfPjQkR8.mjs` (`invariantId`).
- **fasti.** `src/schema/backstop-sql.ts`, `src/prisma/models.ts`, `src/prisma/prisma-adapter.ts`.

## Summary

- **The TypeScript contract works the same way** as `.prisma`: the step in the planned migration creates the constraint, and `db verify` (also `--strict`) passes.
- **fasti can build the step with a type-only import.** `rawSql` is an identity function, so `backstopStep(schema)` returns a plain object typed `Parameters<typeof rawSql>[0]`. No runtime import of `@prisma/orm-postgres/migration`.
- **Re-emitting keeps the chain.** `from` and `to` stay the same; only `migrationHash` changes, and `migration check` passes.
- **Flipping `blocking`: put the blocking set in the Status `CHECK`.** Write it as `status in (<blocking>) or status in (<the rest>)`. It allows the same values, but a flip now changes the contract, so `migration plan` writes a migration to add the step to. The invariant route works but is too fragile to recommend.
- **Renames carry the constraint but not its name.** The adapter matches the clash by name, so the step must replace it under the new name.
- **`db update` keeps the constraint** but never creates or updates it.
- **No CLI.** A helper plus one guide step is enough.

## 1. The TypeScript contract

**Yes, it works (verified).**

1. A schema with an extra `held` Status (`blocking: true`), `availability()` and an integer Resource id. `prisma contract emit`, then `prisma migration plan --name fasti`.
2. Appended `backstopStep(schema)` to `operations` in the planned `migration.ts`, imported from a scratch module along with the schema.
3. `node migrations/app/<dir>/migration.ts`, then `prisma migration check` (passes) and `prisma db migrate`.

What that gave:

- `db migrate` listed `Add fasti's backstop "booking_no_overlap" on "booking"` after the planned steps.
- The constraint existed: `EXCLUDE USING gist ("resourceId" WITH =, tstzrange(start, "end", '[)') WITH &&) WHERE (state = ANY (ARRAY['booked', 'held']))`.
- `db verify` and `db verify --strict` passed. `--strict` doesn't count the extra constraint, the `btree_gist` extension or the constraint's comment.

## 2. The helper's shape

### Public imports

**Only a type is needed (verified).**

- `rawSql` is exported from `@prisma/orm-postgres/migration` and is `declare function rawSql(op: Op): Op`, "an identity factory" (`target__migration.d.mts`).
- The op's type is `SqlMigrationPlanOperation<PostgresPlanTargetDetails>`, which isn't exported by name. `Parameters<typeof rawSql>[0]` reaches it through the public module.
- A helper that returns a plain object, typed through `import type { rawSql }`, type-checks inside the rendered `migration.ts` (`tsc --noEmit`). It emits the same `ops.json` and `migrationHash` as one that calls `rawSql`.

The fields (`types-CmG0lM9r-DCvo_ug7.d.mts`, `control-BQdy3Oso.d.mts`): `id`, `label`, `operationClass`, `target: { id: 'postgres' }`, and `precheck`, `execute`, `postcheck`, each a list of `{ description, sql, params? }`. `invariantId` is optional.

### The postcheck

**Check the constraint's whole definition, not only that it exists.** The runner runs an operation's postchecks first and skips the operation when they all hold (`migrations.md`, "Author a migration by hand"). So:

- A plain existence check would skip the step after a flip, and leave the old predicate in place.
- Postgres deparses the definition differently from fasti's SQL (`state = ANY (ARRAY[...])` for `state in (...)`). Comparing `pg_get_constraintdef` with what fasti generates is fragile.

What works: the step writes a **comment** on the constraint, `fasti backstop: <the add constraint statement>`. The postcheck holds only when the constraint exists on the table with exactly that comment:

```sql
select exists (
  select 1 from pg_constraint c
  where c.conname = $1                       -- noOverlapConstraint(schema)
    and c.conrelid = to_regclass($2)         -- '"public"."<booking table>"'
    and c.contype = 'x'
    and obj_description(c.oid, 'pg_constraint') = $3  -- the fingerprint
) as "result"
```

Verified:

- **Unchanged schema:** the step is skipped. Run again through a second migration, the constraint kept its `oid`.
- **Changed schema** (flip, rename): it runs and replaces the constraint.

### The execute steps

1. `create extension if not exists btree_gist`.
2. Drop every earlier backstop on the table, under any name: an exclusion constraint named `%_no_overlap`. A `DO` block finds them, because a renamed table keeps the old name (see §4). This also replaces a backstop added by hand from the old guide, which has no comment.
3. The `alter table … add constraint … exclude …` statement from `backstopSql(schema)`.
4. `comment on constraint … is '<fingerprint>'`.

`precheck` is empty.

`operationClass`: the planner classes adding a constraint as `additive` and dropping one as `widening` (seen in the planned `ops.json`). The step may do both, so `widening` is the honest class. Only `additive` was run with the step, but planned `widening` operations applied under the default policies.

### Hashes and the chain

**Intact (verified).**

- Re-emitting the planned migration keeps `from`, `to` and `createdAt` in `migration.json`. Only `migrationHash` changes, because `ops.json` changed. `migration check` passes.
- The graph's edges are contract hashes (`migration-model.md`), and the step doesn't change the contract. Later plans chain from the same `to` hash.
- Re-emitting with the same inputs gives the same `migrationHash`.

**One trap (verified).** `migration.ts` imports the developer's *current* schema. Running an **old** `migration.ts` again rebuilds that migration's backstop from today's schema and changes its `ops.json`. A database that has applied it doesn't notice: `db migrate` reported nothing. A fresh database replays the edited ops. So the guide must say: run each `migration.ts` once, right after planning.

**Module resolution (verified).** `node migration.ts` uses Node's type stripping. It can't resolve `.js` specifiers that point at `.ts` files: a schema module that imports `./part.js` fails with `ERR_MODULE_NOT_FOUND`. `npx tsx migrations/app/<dir>/migration.ts` works and writes the same files. Prisma's config loader, which reads the contract, does resolve `.js` specifiers, so the contract can work while the re-emit fails.

### Proposed signature

```typescript
// src/prisma/backstop-step.ts, exported from @fastijs/scheduler/prisma
import type { rawSql } from "@prisma/orm-postgres/migration";

import type { AnySchema } from "../schema/define-schema.js";

/** One operation of a Prisma 8 migration, as `migration.ts` lists them. */
export type BackstopStep = Parameters<typeof rawSql>[0];

/**
 * The backstop (ADR 008) as a step of a migration `prisma migration plan` wrote: add it at the end of
 * `operations`. It replaces an earlier backstop on the Booking table, under any name, and is skipped when
 * the constraint already matches `schema`.
 *
 * @returns The `rawSql` operation.
 */
export function backstopStep(schema: AnySchema): BackstopStep;
```

The prototype (about 40 lines) was built on `backstopSql` and `noOverlapConstraint`. Its `id` is `fasti.backstop.<table>` and its label is `Add fasti's backstop "<name>" on "<table>"`.

## 3. Flipping `blocking`

Flipping `held` from blocking to not blocking left the contract's `storageHash` unchanged (verified). So `migration plan` says "No changes detected", and `db update --dry-run` plans no operations. The options:

### A. Put the blocking set in the Status `CHECK` (recommended)

**Verified, with a patched copy of `prismaModels`.** Write the `CHECK` as two lists:

```sql
"state" in ('booked', 'held') or "state" in ('cancelled')
```

- It allows exactly the stored values the current `CHECK` allows. Both lists are never empty: `booked` always blocks and `cancelled` never does (`define-schema.ts`).
- A flip moves a value between the lists. The expression changes, so the `CHECK`'s hashed name changes, and so does the contract.
- `migration plan` then writes `dropCheckConstraint` + `addCheckConstraint`. Append `backstopStep(schema)` and run `db migrate`. The predicate became `WHERE (state = 'booked')`, and `db verify` passed.
- A **fresh database** migrated through the whole chain ended with the right predicate. Each migration's frozen `ops.json` carries the backstop of its time.

Costs:

- **One upgrade migration.** Every Prisma user gets a `CHECK` rewrite when they upgrade fasti.
- **Parity.** `bookingTable` (Drizzle) should switch to the same expression, so both adapters build the same table. As a bonus, drizzle-kit then generates a migration on a flip, which reminds Drizzle users to redo the backstop.
- **Table scan.** Adding a `CHECK` scans the table under a lock. So does re-creating the `EXCLUDE`.

### B. A self-edge migration with an invariant and a ref

**Works, but needs every one of these (verified):**

- `prisma migration new --from db`: without `--from`, it stops with `MIGRATION.NO_CHANGES`.
- `operationClass: 'data'` on the step. Without a `data` operation, `db migrate` refuses the self-edge (`MIGRATION.CONTRACT_SPACE_VIOLATION`) and `migration check` reports `MIGRATION.CHECK_NOOP_SELF_EDGE`. An `invariantId` alone isn't enough: the rule is `isSelfEdge && !ops.some(op => op.operationClass === 'data')` (`aggregate-tysjgqcQ.mjs`). That mislabels DDL, which `migrations.md` reserves `data` against.
- An `invariantId`, for example `fasti-backstop-v2`.
- A ref that lists it. `migration ref set` has no flag for invariants, so the ref file is edited by hand.
- `db migrate --to <that ref>` on **every** database. A plain `db migrate` says "up to date" and leaves the old predicate.

With all five, the step ran, and the signature recorded `{fasti-backstop-v2}`. One missed `--to` in a deploy or a test setup silently keeps the old backstop.

### C. A manual `prisma db execute` step

**Not available.** Prisma 8's `db` command has `init`, `schema`, `sign`, `update`, `verify` and `migrate`, and no `execute` (verified, `prisma db --help`). The developer would run the SQL with `psql`. Nothing would record it, and every environment would need it by hand.

### Recommendation

**Option A.** Every backstop change becomes a contract change, so one rule covers them all: when `migration plan` writes a migration that touches the Booking table, add `backstopStep(schema)` to it. The step skips itself when nothing about the backstop changed. Adding it to an unrelated migration costs nothing.

## 4. Renames via `names`

**`RENAME` carries the constraint, but not its name (verified).**

- With `--rename 'booking:appts'` (the TS contract keys models by physical table name, so a table rename is a model rename), the plan renames the table, its primary key, foreign key and `CHECK`, and the column `start` → `starts_at`. It doesn't know the backstop.
- Afterwards, `booking_no_overlap` still guards `appts`. It follows the renamed column: `tstzrange(starts_at, "end", '[)')`.
- But the adapter recognises a clash only when the `23P01` error names `noOverlapConstraint(schema)`, now `appts_no_overlap` (`prisma-adapter.ts`, around line 516). The old name makes `insertBooking` throw instead of returning `conflict`.
- A step that drops only by the new name leaves **two** constraints: `booking_no_overlap` and `appts_no_overlap` (verified). Hence the `DO` block that drops every `%_no_overlap` exclusion constraint on the table. With it, only `appts_no_overlap` remained (verified).

A column rename alone keeps the right name, and the constraint follows the column. The step still runs, because the fingerprint changed, and the result is the same.

## 5. `prisma db update`

**It keeps a constraint that isn't in the contract (verified).**

- `db update` changed the Status `CHECK` on the same table (a drop and an add). `booking_no_overlap` survived unchanged.
- It never runs migrations, so it never creates the backstop or updates its predicate. After a flip, the dev database keeps the old predicate.
- Neither does `db init`. fasti's own `prismaTestDatabase` uses it.

That's fine for development: fasti's lock keeps its own writes apart. To test the backstop, use `db migrate`, or run `backstopSql(schema)` by hand.

## 6. A CLI?

**Not needed.** What a CLI could do:

- **Edit `migration.ts`.** The edit is one import and one line, in a file Prisma renders and asks you to edit (`migrations.md`, "`migration.ts` is framework-rendered").
- **Load the developer's schema.** `migration.ts` imports it directly. The one snag is `.js` specifiers, and `npx tsx` solves that without fasti shipping a loader.

A CLI would only freeze the SQL into the file. That fixes the "don't re-run an old `migration.ts`" trap, but it costs a `bin`, a TypeScript loader and path config. The trap is one sentence in the guide.

## Recommendation

**A helper and a guide step. No CLI.**

1. `backstopStep(schema: AnySchema): BackstopStep` in `@fastijs/scheduler/prisma`, as in §2. Type-only import of `rawSql`. Execute: extension, drop any `%_no_overlap` exclusion constraint, add, comment. Postcheck: the fingerprint comment.
2. Write the Status `CHECK` as `in (<blocking>) or in (<the rest>)` in `prismaModels` and `bookingTable`, and later in the `.prisma` renderer from #266. A flip then changes the contract. This needs a changeset that names the one-time `CHECK` migration.
3. The guide paragraph below.
4. Update the doc comment on `backstopSql`, which still says to use `prisma migration new`.

## Drop-in guide paragraph

It replaces the "**The backstop.**" bullet in `databases.md`'s Prisma section. It assumes recommendation 2 has shipped. Without it, the flip sentence is false.

````markdown
- **The backstop.** Prisma can't express `EXCLUDE` either, and it refuses a migration that doesn't change the contract. So the backstop goes into a migration that `prisma migration plan` writes:

  1. Run `prisma migration plan --name <name>` as usual.
  2. In the `migration.ts` it wrote, import `backstopStep` and your schema, and add `backstopStep(schema)` at the end of `operations`:

     ```typescript
     import { backstopStep } from "@fastijs/scheduler/prisma";
     import { schema } from "../../../src/schedule.ts";

     // In `operations`, after the planned steps:
     backstopStep(schema),
     ```

  3. Re-emit it with `node migrations/app/<dir>/migration.ts`, then run `prisma db migrate`.

  Do this in the migration that creates the Booking table. Do it again in any later migration that touches the Booking table: renaming it, its columns or a Status, or adding, removing or flipping a blocking Status. Each of these changes the contract, so `migration plan` always writes a migration for it. The step replaces the old constraint, even under an old name, and does nothing when the constraint is already right.

  - Run each `migration.ts` once, right after planning. Running an old one again rebuilds its backstop from today's schema.
  - If your schema's imports use `.js` specifiers, re-emit with `npx tsx migrations/app/<dir>/migration.ts`: plain `node` can't resolve them.
  - `prisma db update` and `db init` don't run migrations, so the databases they build have no backstop, or an old one. fasti's lock still keeps its own writes apart.
````

## Unverified

- **The split `CHECK` in fasti itself.** It was tested by patching the packed `dist/prisma/models.js`, not in `src`. Neither `bookingTable` nor the `.prisma` renderer was changed.
- **`operationClass: 'widening'` on the step.** The step ran as `additive`. Planned `widening` operations applied under the default policies, but no restrictive policy was tried.
- **The `.prisma` path with this helper.** #266 verified the same kind of step on a `.prisma` contract. The prototype helper itself only ran on a TypeScript contract.
- **Postgres 18.** Everything ran on 17.12. #266 used 18.
- **Large tables.** The table scans and lock times of re-creating the `CHECK` and the `EXCLUDE` weren't measured.
