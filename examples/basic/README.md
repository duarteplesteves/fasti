# examples/basic

fasti on Postgres with default names: a schema, a migration, and the same book-and-cancel story in the plain form (`plain.ts`) and the Effect form (`effect.ts`). `plain.ts` also blocks out lunch with a Block and shows `book` and `findSlots` respecting it, reschedules a Booking, and books with an `also` that spends a credit from a `pack` table of your own in the same transaction, vetoing when none is left. It registers two Policies: the prebuilt `notice`, relaxed to record a walk-in in the past, and a `maxThreePerDay` of its own that `book` and `findSlots` both honour. Last, it installs a Plugin of its own, `holidays` (`holidays.ts`, written with plain async functions), whose busy time refuses a Booking on a holiday and whose `holidayEve` Policy refuses one too close before it. `credits.ts` is the Effect form with writes of your own: see [below](#credits-and-history-in-one-transaction). Each script exits non-zero on any unexpected outcome.

CI runs this on every push, and the [quickstart](../../README.md#quickstart-on-postgres) and the [Plugin walkthrough](../../docs/guides/plugins.md#a-full-one-holidays) are copied from it, so changing it changes what the docs promise.

## Run it

```bash
# From the repo root: the example installs the built package (file:../..) as a copy.
nub run build

cd examples/basic
nub install            # again after every rebuild; the copy doesn't update itself
export DATABASE_URL=postgres://user:pass@localhost:5432/empty_db

nub run migrate  # once, on an empty database
nub run plain
nub run effect
nub run credits  # these three can run again: each run uses a fresh Resource
```

Node 26 runs the `.ts` files directly; there is no build step here.

If you ran `migrate` before `credit_history` was added, start again on an empty database.

## Credits and history in one transaction

[`credits.ts`](./credits.ts) books with an `also` that takes a credit from `pack` and writes a `credit_history` row, through a `Credits` service. fasti owns the transaction: every write goes through the `tx` it passes, and nothing here begins or commits one. The email is sent by an `afterCommit` Hook. The script checks what is in the database after each case:

| Case | `book` | Booking, credit and history | Email |
| --- | --- | --- | --- |
| Success | succeeds | all saved | sent once |
| The pack is empty: a veto, after all three writes | fails with `Vetoed` | none saved | none |
| A bug inserts the history row twice: a defect, after all three writes | dies; `catchTag` doesn't see it | none saved | none |
| Postgres aborts the first attempt (`40001`, raised on purpose) | succeeds | saved once, by the second attempt | sent once, after the second attempt commits |
| The email fails | succeeds | all saved | logged, never retried |

On a retry, up to 3 attempts, the whole unit reruns: the checks, Policies' `load`, fasti's write, `also` and in-transaction Hooks. What went through `tx` was rolled back; anything else, such as the script's `attempts` counter, was not. If an email must never be lost, write [an outbox row](../../docs/guides/hooks.md#when-it-must-never-be-lost) on `tx` instead.
