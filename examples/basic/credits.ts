import assert from "node:assert/strict";

import type { Booking } from "@fastijs/scheduler";
import { drizzleAdapter } from "@fastijs/scheduler/drizzle/pg";
import { Scheduler, defineHook } from "@fastijs/scheduler/effect";
import type { TxOf } from "@fastijs/scheduler/effect";
import { eq, sql } from "drizzle-orm";
import { Cause, Context, Data, Effect, Exit, Layer } from "effect";

import { creditHistory, db, pack, pool, schema, weekdays } from "./schema.ts";

const adapter = drizzleAdapter(db);

/** The open transaction fasti hands to `also`. fasti alone begins, commits, rolls back and reruns it. */
type Tx = TxOf<typeof adapter>;

/** The veto: an expected failure, typed in the Action's error channel. */
class OutOfCredits extends Data.TaggedError("OutOfCredits")<{
  readonly packId: string;
}> {}

/** Your own writes. Each goes through the `tx` it is given, so it commits or rolls back with the Booking. */
class Credits extends Context.Service<
  Credits,
  {
    /** Take one credit, and give the balance after it, which is negative when the pack was empty. */
    readonly reserve: (tx: Tx, packId: string) => Effect.Effect<number>;
    readonly record: (
      tx: Tx,
      entry: typeof creditHistory.$inferInsert
    ) => Effect.Effect<void>;
  }
>()("example/Credits") {}

const credits = Credits.of({
  record: (tx, entry) =>
    // A query that rejects is a defect here, and reaches fasti with its Postgres code, which decides on a retry.
    Effect.promise(async () => {
      await tx.insert(creditHistory).values(entry);
    }),
  reserve: (tx, packId) =>
    Effect.gen(function* reserve() {
      const [row] = yield* Effect.promise(
        async () =>
          await tx
            .update(pack)
            .set({ remaining: sql`${pack.remaining} - 1` })
            .where(eq(pack.id, packId))
            .returning({ remaining: pack.remaining })
      );

      // No such pack is a bug in the caller, not something a customer can cause: a defect, not a veto.
      return row === undefined
        ? yield* Effect.die(new Error(`unknown pack ${packId}`))
        : row.remaining;
    }),
});

/** An email that could not be sent. */
class MailerUnavailable extends Data.TaggedError("MailerUnavailable") {}

/** The outside world, which can't roll back: only the after-commit Hook uses it. */
class Mailer extends Context.Service<
  Mailer,
  {
    readonly send: (
      booking: Booking<typeof schema>
    ) => Effect.Effect<void, MailerUnavailable>;
  }
>()("example/Mailer") {}

const confirm = defineHook(
  schema,
  adapter,
  { appliesTo: ["book"], when: "afterCommit" },
  Effect.gen(function* confirmSetup() {
    const mailer = yield* Mailer;

    return ({ booking }) => mailer.send(booking);
  })
);

class AppScheduler extends Scheduler<AppScheduler, typeof schema, Tx>()(
  "example/CreditScheduler"
) {}

const live = AppScheduler.layer({ adapter, hooks: [confirm], schema });

/** Monday 3 June 2030 in Lisbon. */
const day = {
  from: Temporal.Instant.from("2030-06-03T00:00:00+01:00"),
  to: Temporal.Instant.from("2030-06-04T00:00:00+01:00"),
};

// A fresh Resource, so the script can run again.
const resourceId = crypto.randomUUID();

/** Book half an hour from `hour`:00 on Monday 3 June 2030, paid with a credit from `packId`. */
const bookWithCredit = Effect.fn("bookWithCredit")(function* bookWithCredit(
  hour: number,
  packId: string
) {
  const scheduler = yield* AppScheduler;

  const start = day.from.add({ hours: hour });

  return yield* scheduler.book({
    // fasti has written the Booking on `tx`, and commits only if this succeeds. Requiring Credits here
    // makes it a requirement of `book`.
    also: ({ booking, tx }) =>
      Effect.gen(function* payWithCredit() {
        const { record, reserve } = yield* Credits;
        const remaining = yield* reserve(tx, packId);

        yield* record(tx, { bookingId: booking.id, packId, remaining });

        // A late veto: the Booking, the credit and the history row are all written by now, and all roll back.
        return remaining < 0
          ? yield* Effect.fail(new OutOfCredits({ packId }))
          : remaining;
      }),
    end: start.add({ minutes: 30 }),
    fields: { customerName: "Ada" },
    resourceId,
    start,
  });
});

/** A new pack of `remaining` credits. */
async function newPack(remaining: number): Promise<string> {
  const id = crypto.randomUUID();

  await db.insert(pack).values({ id, remaining });

  return id;
}

/** What is committed: the pack's credits, its history, and this Resource's Bookings. Read outside any transaction. */
async function saved(packId: string) {
  const [row] = await db.select().from(pack).where(eq(pack.id, packId));

  const entries = await db
    .select()
    .from(creditHistory)
    .where(eq(creditHistory.packId, packId));

  const bookings = await adapter(schema).listBookings({
    overlapping: day,
    resourceId,
  });

  return {
    bookings: bookings.map((b) => b.id).toSorted(),
    history: entries.map((e) => e.bookingId),
    remaining: row?.remaining,
  };
}

/** The ids of the Bookings an email was sent for. */
const sent: string[] = [];

const mailer = Mailer.of({
  send: (booking) =>
    Effect.promise(async () => {
      // Another connection already sees the Booking: the transaction has committed.
      const committed = await adapter(schema).getBooking(booking.id);

      assert.equal(committed?.id, booking.id);
      sent.push(booking.id);
    }),
});

/** Run `program` on a scheduler over these services, to its Exit. */
async function run<A, E>(
  program: Effect.Effect<A, E, AppScheduler | Credits>,
  services: {
    readonly credits: typeof Credits.Service;
    readonly mailer: typeof Mailer.Service;
  } = { credits, mailer }
): Promise<Exit.Exit<A, E>> {
  return await Effect.runPromiseExit(
    program.pipe(
      Effect.provideService(Credits, services.credits),
      Effect.provide(
        live.pipe(Layer.provide(Layer.succeed(Mailer, services.mailer)))
      )
    )
  );
}

/** The value of a program that must succeed; anything else fails the script. */
function valueOf<A, E>(exit: Exit.Exit<A, E>): A {
  if (Exit.isFailure(exit)) {
    throw new Error("unexpected failure", { cause: Cause.squash(exit.cause) });
  }

  return exit.value;
}

try {
  valueOf(
    await run(
      Effect.gen(function* setAvailability() {
        const scheduler = yield* AppScheduler;

        yield* scheduler.availability.set({ resourceId, rules: [weekdays] });
      })
    )
  );

  // 1. Success: the Booking, the credit and the history commit together, then the email goes out.
  const packId = await newPack(1);
  const first = valueOf(await run(bookWithCredit(9, packId)));

  assert.equal(first.also, 0);
  assert.deepEqual(await saved(packId), {
    bookings: [first.id],
    history: [first.id],
    remaining: 0,
  });
  assert.deepEqual(sent, [first.id]);

  // 2. A veto: the pack is empty. It's a typed failure, and all three writes roll back.
  const before = await saved(packId);

  const reason = valueOf(
    await run(
      bookWithCredit(10, packId).pipe(
        Effect.map(() => assert.fail("expected a veto")),
        Effect.catchTag("Vetoed", (vetoed) => Effect.succeed(vetoed.reason))
      )
    )
  );

  assert.equal(reason._tag, "OutOfCredits");
  assert.deepEqual(await saved(packId), before);

  // 3. A defect: a buggy `record` inserts the same row twice, which the primary key refuses. All rolls back too,
  // but it isn't in the error channel.
  const other = await newPack(5);

  const crashed = await run(bookWithCredit(10, other), {
    credits: {
      ...credits,
      record: (tx, entry) =>
        credits
          .record(tx, entry)
          .pipe(Effect.andThen(credits.record(tx, entry))),
    },
    mailer,
  });

  assert.ok(Exit.isFailure(crashed));
  assert.ok(Cause.hasDies(crashed.cause));
  assert.ok(!Cause.hasFails(crashed.cause));
  assert.deepEqual(await saved(other), {
    bookings: [first.id],
    history: [],
    remaining: 5,
  });
  assert.deepEqual(sent, [first.id]); // no email for either

  // 4. A transient error: Postgres aborts the first attempt with a serialization failure, raised here on
  // purpose after every write. The Adapter rolls back and reruns the whole unit, `also` included.
  const retried = await newPack(5);
  const sentAtAttempt: number[] = [];
  let attempts = 0; // Not on `tx`, so it doesn't roll back: that's why no email is sent from `also`.

  const second = valueOf(
    await run(bookWithCredit(10, retried), {
      credits: {
        ...credits,
        record: (tx, entry) =>
          Effect.gen(function* recordThenAbort() {
            yield* credits.record(tx, entry);
            attempts += 1;

            if (attempts === 1) {
              yield* Effect.promise(
                async () =>
                  await tx.execute(
                    sql`do $$ begin raise exception 'aborted' using errcode = '40001'; end $$`
                  )
              );
            }
          }),
      },
      mailer: {
        send: (booking) => {
          sentAtAttempt.push(attempts);

          return mailer.send(booking);
        },
      },
    })
  );

  assert.equal(attempts, 2); // `also` ran twice,
  assert.deepEqual(await saved(retried), {
    bookings: [first.id, second.id].toSorted(),
    history: [second.id],
    remaining: 4, // but one credit is spent,
  });
  assert.deepEqual(sentAtAttempt, [2]); // and one email sent, after the attempt that committed.
  assert.deepEqual(sent, [first.id, second.id]);

  // 5. The email fails: everything is already committed, so `book` still succeeds. fasti logs that a Hook
  // failed (in this script's output, without the error itself) and never sends again. If it must not be lost, write an outbox row on `tx`.
  let tries = 0;

  const third = valueOf(
    await run(bookWithCredit(11, retried), {
      credits,
      mailer: {
        send: () => {
          tries += 1;

          return Effect.fail(new MailerUnavailable());
        },
      },
    })
  );

  assert.equal(tries, 1);
  assert.deepEqual(await saved(retried), {
    bookings: [first.id, second.id, third.id].toSorted(),
    history: [second.id, third.id],
    remaining: 3,
  });
} finally {
  await pool.end();
}

console.log("credits: ok");
