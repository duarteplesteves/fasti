import { defineAdapter, isList } from "../adapter/contract.js";
import type {
  Adapter,
  AdapterReads,
  ListBookingsQuery,
  LockedAdapter,
  RecordReads,
  SchemaAdapter,
  StoredRecord,
  StoredValue,
} from "../adapter/contract.js";
import { serialize } from "../adapter/queue.js";
import type { BookingRecord } from "../adapter/records.js";
import type { BookingId } from "../core/types.js";
import type { Json } from "../schema/column.js";
import type { AnySchema } from "../schema/define-schema.js";
import { tablesOf } from "../schema/table.js";

/** A stored row as plain values: every column, Developer Fields included. */
type Row = Readonly<Record<string, StoredValue>>;

/**
 * Whether `v` is a JSON object.
 *
 * @returns `true` when `v` is a JSON object: not a list or a Temporal value.
 */
function isJsonObject(
  v: StoredValue | undefined
): v is Readonly<Record<string, Json>> {
  return (
    typeof v === "object" &&
    v !== null &&
    !isList(v) &&
    !(v instanceof Temporal.Instant) &&
    !(v instanceof Temporal.PlainDate) &&
    !(v instanceof Temporal.PlainTime)
  );
}

/**
 * Deep equality over stored values: Temporal values (no enumerable fields) compare with `equals`,
 * lists in order, JSON objects by key whatever their order, as Postgres's `jsonb` does.
 *
 * @returns `true` when `x` and `y` are equal.
 */
function same(x: StoredValue | undefined, y: StoredValue | undefined): boolean {
  if (x instanceof Temporal.Instant) {
    return y instanceof Temporal.Instant && x.equals(y);
  }

  if (x instanceof Temporal.PlainDate) {
    return y instanceof Temporal.PlainDate && x.equals(y);
  }

  if (x instanceof Temporal.PlainTime) {
    return y instanceof Temporal.PlainTime && x.equals(y);
  }

  if (isList(x)) {
    return (
      isList(y) && x.length === y.length && x.every((v, i) => same(v, y[i]))
    );
  }

  if (isJsonObject(x)) {
    return (
      isJsonObject(y) &&
      [...new Set([...Object.keys(x), ...Object.keys(y)])].every((k) =>
        same(x[k], y[k])
      )
    );
  }

  return x === y;
}

/**
 * Field-by-field {@link same}; an absent field and an `undefined` one are equal.
 *
 * @returns `true` when every field of `a` and `b` is equal.
 */
function sameRecord(a: Row, b: Row): boolean {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].every((k) =>
    same(a[k], b[k])
  );
}

/**
 * A copy of `v` sharing nothing mutable with it: lists and JSON objects are copied at every depth, immutable Temporal values reused.
 *
 * @returns The copy.
 */
function detachedValue(v: StoredValue): StoredValue {
  if (isList(v)) {
    // SAFETY: each element maps to one of its own kind, so a `dates` list stays one and a JSON array stays one.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the map's type loses which kind of list it was.
    return v.map(detachedValue) as readonly Json[];
  }

  if (isJsonObject(v)) {
    // SAFETY: as above, a JSON object's values stay JSON.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above.
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => [k, detachedValue(x)])
    ) as Readonly<Record<string, Json>>;
  }

  return v;
}

/**
 * `row` with every field {@link detachedValue}.
 *
 * @returns The copy.
 */
function detachedFields(row: Row): Row {
  return Object.fromEntries(
    Object.entries(row).map(([k, v]) => [k, detachedValue(v)])
  );
}

/**
 * A record as it crosses the Adapter's boundary, in or out: a caller that mutates its own never reaches the stored one.
 *
 * @returns The copy.
 */
function detached(record: StoredRecord): StoredRecord {
  return { ...detachedFields(record), id: record.id };
}

/** The committed state, or a unit of work's draft of it. Stored rows are never mutated, only replaced, and never shared with a caller, so a shallow copy is enough. */
interface Store {
  readonly bookings: Map<BookingId, BookingRecord<AnySchema>>;
  /** Plugin records, by table, then id. */
  readonly records: Map<string, Map<string, StoredRecord>>;
}

/**
 * A copy of `store` a unit of work can change without touching it.
 *
 * @returns The copy.
 */
function draftOf(store: Store): Store {
  return {
    bookings: new Map(store.bookings),
    records: new Map(
      [...store.records].map(([table, rows]) => [table, new Map(rows)])
    ),
  };
}

/** Params of {@link createMemoryAdapter}. */
export interface CreateMemoryAdapterParams {
  /** `false` skips the Resource Lock: only for the negative control, never exported publicly. */
  readonly lock: boolean;
}

/** A record with a time range. */
interface Ranged {
  readonly id: string;
  readonly resourceId: StoredValue;
  readonly start: Temporal.Instant;
  readonly end: Temporal.Instant;
}

function byId(a: { readonly id: string }, b: { readonly id: string }): number {
  return a.id < b.id ? -1 : Number(a.id > b.id);
}

function byStart(a: Ranged, b: Ranged): number {
  return Temporal.Instant.compare(a.start, b.start) || byId(a, b);
}

/**
 * A UUID in lowercase; anything else as it is.
 *
 * @returns The value to compare.
 */
function uuidKey(id: StoredValue | undefined): StoredValue | undefined {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- a stored value isn't typed by its column; a UUID one is a string.
  return typeof id === "string" ? id.toLowerCase() : id;
}

/** Whether two Resource ids name the same Resource. */
type SameResource = (
  a: StoredValue | undefined,
  b: StoredValue | undefined
) => boolean;

/**
 * How `schema`'s Resource ids compare: UUIDs whatever their letter case, as Postgres's `uuid` does; the rest exactly.
 *
 * @returns The comparison.
 */
function sameResourceOf(schema: AnySchema): SameResource {
  if (schema.resource.idType.kind !== "uuid") {
    return (a, b) => a === b;
  }

  return (a, b) => uuidKey(a) === uuidKey(b);
}

/**
 * The records of one Resource overlapping the half-open range, sorted by `start`, then `id`.
 *
 * @returns The overlapping records.
 */
function overlapping<R extends Ranged>(
  records: Iterable<R>,
  { overlapping: { from, to }, resourceId }: ListBookingsQuery<AnySchema>,
  sameResource: SameResource
): R[] {
  return [...records]
    .filter(
      (r) =>
        sameResource(r.resourceId, resourceId) &&
        Temporal.Instant.compare(r.start, to) < 0 &&
        Temporal.Instant.compare(r.end, from) > 0
    )
    .toSorted(byStart);
}

/**
 * The Plugin records of `table` on `resourceId`, in `store`.
 *
 * @returns The records.
 */
function recordsOn(
  store: Store,
  table: string,
  resourceId: StoredValue,
  sameResource: SameResource
): StoredRecord[] {
  return [...(store.records.get(table)?.values() ?? [])].filter((r) =>
    sameResource(r["resourceId"], resourceId)
  );
}

/**
 * The reads, over whichever store `current` returns; `timed` names the timed Plugin tables.
 *
 * @returns The Booking and record reads.
 */
function readsOf<S extends AnySchema>(
  current: () => Store,
  timed: ReadonlySet<string>,
  sameResource: SameResource
): AdapterReads<S> & RecordReads<S> {
  return {
    getRecord: async (table, id) => {
      const stored = current().records.get(table)?.get(id);

      return stored === undefined ? null : detached(stored);
    },
    listRecords: async (table, { overlapping: range, resourceId }) => {
      const rows = recordsOn(current(), table, resourceId, sameResource);

      if (!timed.has(table)) {
        return rows.toSorted(byId).map(detached);
      }

      // SAFETY: every record of a timed table has Instant `start` and `end` (the Framework writes them).
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- StoredRecord is untyped per table.
      const ranged = rows as (StoredRecord & Ranged)[];

      const listed =
        range === undefined
          ? ranged.toSorted(byStart)
          : overlapping(
              ranged,
              { overlapping: range, resourceId },
              sameResource
            );

      return listed.map(detached);
    },
    getBooking: async (id) => {
      const stored = current().bookings.get(id);

      // SAFETY: every stored Booking was inserted through an adapter bound to this same schema. A Booking's fields are all immutable values, so a shallow copy detaches it.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the store is shared across bindings, so it holds AnySchema records.
      return stored === undefined ? null : ({ ...stored } as BookingRecord<S>);
    },
    // SAFETY: as in getBooking.
    listBookings: async (query) =>
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above.
      overlapping(current().bookings.values(), query, sameResource).map(
        (b) => ({ ...b })
      ) as BookingRecord<S>[],
  };
}

/**
 * The handle over a draft: reads and writes both go to it.
 *
 * @returns The locked handle.
 */
function lockedOn<S extends AnySchema>(
  draft: Store,
  timed: ReadonlySet<string>,
  sameResource: SameResource
): LockedAdapter<S, undefined, "records"> {
  /**
   * The draft's records of `table`, made on first use.
   *
   * @returns The table's records, by id.
   */
  function rowsOf(table: string): Map<string, StoredRecord> {
    const rows = draft.records.get(table) ?? new Map<string, StoredRecord>();

    draft.records.set(table, rows);

    return rows;
  }

  /** Store `record`; a duplicate id rejects, as a primary key would. */
  function insert(table: string, record: StoredRecord): void {
    const rows = rowsOf(table);

    if (rows.has(record.id)) {
      throw new Error(`memoryAdapter: ${table} ${record.id} already exists`);
    }

    rows.set(record.id, detached(record));
  }

  return {
    ...readsOf<S>(() => draft, timed, sameResource),
    deleteRecord: async (table, id) =>
      rowsOf(table).delete(id)
        ? { ok: true }
        : { ok: false, reason: "missing" },
    insertRecord: async (table, record) => {
      insert(table, record);
    },
    replaceRecords: async (table, { records, resourceId }) => {
      const rows = rowsOf(table);

      for (const { id } of recordsOn(draft, table, resourceId, sameResource)) {
        rows.delete(id);
      }

      for (const record of records) {
        insert(table, record);
      }
    },
    updateRecord: async (table, { changes, expected }) => {
      const rows = rowsOf(table);
      const stored = rows.get(expected.id);

      if (stored === undefined || !sameRecord(stored, expected)) {
        return { ok: false, reason: "changed" };
      }

      rows.set(expected.id, { ...stored, ...detachedFields(changes) });

      return { ok: true };
    },
    insertBooking: async (booking) => {
      if (draft.bookings.has(booking.id)) {
        throw new Error(`memoryAdapter: Booking ${booking.id} already exists`);
      }

      draft.bookings.set(booking.id, { ...booking });

      return { ok: true };
    },
    tx: undefined,
    updateBooking: async ({ changes, expected }) => {
      const stored = draft.bookings.get(expected.id);

      if (stored === undefined || !sameRecord(stored, expected)) {
        return { ok: false, reason: "changed" };
      }

      draft.bookings.set(expected.id, { ...stored, ...changes });

      return { ok: true };
    },
  };
}

/**
 * The in-memory Adapter, with the lock switchable for the negative control. Internal: use {@link memoryAdapter}.
 *
 * @returns The Adapter.
 */
export function createMemoryAdapter({
  lock,
}: CreateMemoryAdapterParams): Adapter<undefined, "records"> {
  // One store per call, however many times it is bound to a schema. Unlocked reads see only committed state.
  let store: Store = {
    bookings: new Map(),
    records: new Map(),
  };

  // One global queue for every locked unit of work: locking more broadly than one Resource is allowed (ADR 008).
  const queue = serialize();

  // shortcut: O(n) copy per unit of work; fine for tests, replace with a write log if anyone benchmarks it.
  async function run<S extends AnySchema, T>(
    timed: ReadonlySet<string>,
    sameResource: SameResource,
    work: (locked: LockedAdapter<S, undefined, "records">) => Promise<T>
  ): Promise<T> {
    const draft = draftOf(store);

    const value = await work(lockedOn<S>(draft, timed, sameResource));

    // Commit is the swap; a rejection above drops the draft.
    store = draft;

    return value;
  }

  return defineAdapter(
    <S extends AnySchema>(
      schema: S
    ): SchemaAdapter<S, undefined, "records"> => {
      const timed = new Set(
        Object.entries(tablesOf(schema.plugins))
          .filter(([, t]) => t.timed)
          .map(([name]) => name)
      );

      const sameResource = sameResourceOf(schema);

      return {
        ...readsOf<S>(() => store, timed, sameResource),
        withResourceLock: async (_resourceId, work) => {
          if (!lock) {
            return await run(timed, sameResource, work);
          }

          return await queue(async () => await run(timed, sameResource, work));
        },
      };
    }
  );
}

/**
 * An Adapter that keeps everything in memory, for tests. `tx` is `undefined`: there is no transaction to join.
 *
 * @returns The Adapter, to pass in `createScheduler`'s `adapter`.
 */
export function memoryAdapter(): Adapter<undefined, "records"> {
  return createMemoryAdapter({ lock: true });
}
