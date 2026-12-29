import { Pool } from "pg";
import { assert, beforeEach, describe, expect, it } from "vitest";

import type { Adapter } from "../adapter/contract.js";
import { createScheduler, defineHook } from "../index.js";
import type { TxProbe } from "../testing/index.js";
import { uuidIdResources, uuidIdSchema } from "./conformance-schemas.js";
import { untilWaiting } from "./lock-timeout-suite.js";
import { unwrap } from "./results.js";

const schema = uuidIdSchema;
const [resourceId] = uuidIdResources;

const params = {
  end: Temporal.Instant.from("2030-06-03T10:00:00Z"),
  relax: ["availability"],
  resourceId,
  start: Temporal.Instant.from("2030-06-03T09:00:00Z"),
} as const;

/** What {@link openTransactionSuite} needs of the Adapter under test. */
export interface OpenTransactionParams<Tx> {
  /** The Adapter's name in its errors. */
  readonly name: "drizzleAdapter" | "prismaAdapter";
  /** The Adapter over the root client. */
  readonly makeAdapter: () => Adapter<Tx, "records">;
  /** The Adapter over an open transaction, past the type error. */
  readonly adapterIn: (tx: Tx) => Adapter<Tx, "records">;
  /** Run `work` in the ORM's own transaction on the root client. */
  readonly transaction: (work: (tx: Tx) => Promise<void>) => Promise<void>;
  /** Run `work` in the ORM's own savepoint on `tx`. */
  readonly nested: (tx: Tx, work: (tx: Tx) => Promise<void>) => Promise<void>;
  /** Count the Bookings on the root client: an open transaction holds its own connection, so this reads from another. */
  readonly bookings: () => Promise<number>;
  readonly probe: TxProbe<Tx>;
  /** Empty the uuid-id schema's tables and the probe's. */
  readonly reset: () => Promise<void>;
}

/** One ORM Adapter refuses an open transaction, and commits before after-commit Hooks on a root client (#337). */
export function openTransactionSuite<Tx>({
  adapterIn,
  bookings,
  makeAdapter,
  name,
  nested,
  probe,
  reset,
  transaction,
}: OpenTransactionParams<Tx>): void {
  const refusal = new RegExp(
    `^${name}: .*open transaction.*root database client.*\`also\``,
    "u"
  );

  /** An after-commit Hook that records how many Bookings another connection sees. */
  function counting(seen: number[]) {
    return defineHook(
      schema,
      makeAdapter(),
      { appliesTo: ["book"], when: "afterCommit" },
      async () => {
        seen.push(await bookings());
      }
    );
  }

  describe("an open transaction", () => {
    beforeEach(reset);

    it("is refused at construction, nested or not, and stays the caller's to commit", async () => {
      await transaction(async (tx) => {
        await probe.write(tx);
        expect(() => adapterIn(tx)).toThrow(refusal);

        await nested(tx, async (savepoint) => {
          expect(() => adapterIn(savepoint)).toThrow(refusal);
          await probe.write(savepoint);
        });
      });

      await expect(probe.count()).resolves.toBe(2);
    });

    it("never books, nor runs an after-commit Hook", async () => {
      const seen: number[] = [];
      const hooks = [counting(seen)];

      await expect(
        transaction(async (tx) => {
          await createScheduler({
            adapter: adapterIn(tx),
            hooks,
            schema,
          }).book(params);
        })
      ).rejects.toThrow(refusal);

      expect(seen).toStrictEqual([]);
      await expect(bookings()).resolves.toBe(0);
    });
  });

  describe("a root client", () => {
    beforeEach(reset);

    it("commits before after-commit Hooks run", async () => {
      const seen: number[] = [];

      unwrap(
        await createScheduler({
          adapter: makeAdapter(),
          hooks: [counting(seen)],
          schema,
        }).book(params)
      );

      expect(seen).toStrictEqual([1]);
    });

    it("rolls back on a veto and on a throw, with no after-commit Hook", async () => {
      const seen: number[] = [];
      const defect = new Error("defect");

      const scheduler = createScheduler({
        adapter: makeAdapter(),
        hooks: [counting(seen)],
        schema,
      });

      await expect(
        scheduler.book({ ...params, also: () => ({ error: "no", ok: false }) })
      ).resolves.toMatchObject({ error: { _tag: "Vetoed" }, ok: false });
      await expect(
        scheduler.book({
          ...params,
          also: () => {
            throw defect;
          },
        })
      ).rejects.toBe(defect);

      expect(seen).toStrictEqual([]);
      await expect(bookings()).resolves.toBe(0);
    });
  });
}

/** What {@link lockVisibilityTest} needs of the Adapter under test. */
export interface LockVisibilityParams {
  /** A migrated database without the backstop, whose default isolation is repeatable read. */
  readonly url: () => string;
  readonly makeAdapter: (pool: Pool) => Adapter<unknown, "records">;
}

/** A unit that waited for the Resource Lock sees what the last holder committed, whatever the default isolation (#337). */
export function lockVisibilityTest({
  makeAdapter,
  url,
}: LockVisibilityParams): void {
  it("a Booking committed while another waits for the lock is the conflict it reports", async () => {
    const pool = new Pool({ connectionString: url() });

    try {
      const scheduler = createScheduler({ adapter: makeAdapter(pool), schema });
      const locked = Promise.withResolvers<null>();
      const release = Promise.withResolvers<null>();

      const first = scheduler.book({
        ...params,
        also: async () => {
          locked.resolve(null);

          return { ok: true, value: await release.promise };
        },
      });

      await locked.promise;
      const second = scheduler.book(params);

      try {
        await untilWaiting(pool);
      } finally {
        release.resolve(null);
      }

      const { id } = unwrap(await first);
      const refused = await second;

      assert(!refused.ok, "expected a conflict");
      expect(refused.error).toMatchObject({
        _tag: "SlotConflict",
        conflicts: [{ id }],
      });
    } finally {
      await pool.end();
    }
  });
}
