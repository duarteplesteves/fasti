import type { AnySchema } from "../schema/define-schema.js";
import type { AdapterReads, RecordReads } from "./contract.js";

/** The reads a search over several Resources makes. */
export type SearchReads<S extends AnySchema> = AdapterReads<S> & RecordReads<S>;

/** By the bound Adapter itself: a copy or wrapper of one isn't here, so a verb it replaces is never bypassed. */
const makers = new WeakMap<object, () => SearchReads<AnySchema>>();

/**
 * Give `bound` reads of its own for each search over several Resources, which may group the lists pending at once. Internal: not part of the Adapter contract.
 *
 * @returns `bound`, unchanged.
 */
export function withSearchReads<S extends AnySchema, B extends SearchReads<S>>(
  bound: B,
  make: () => SearchReads<S>
): B {
  // SAFETY: only searchReads takes it out, by the same `bound`, so for the same schema.
  makers.set(bound, make);

  return bound;
}

/**
 * The reads for one search over several Resources. Never share them between searches.
 *
 * @returns New reads from {@link withSearchReads}, or `bound` when it has none.
 */
export function searchReads<S extends AnySchema>(
  bound: SearchReads<S>
): SearchReads<S> {
  // SAFETY: as in withSearchReads.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- one map holds the reads of every schema.
  const make = makers.get(bound) as (() => SearchReads<S>) | undefined;

  return make?.() ?? bound;
}
