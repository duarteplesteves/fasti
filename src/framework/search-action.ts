import type { BookingId } from "../core/types.js";
import type { AnySchema } from "../schema/define-schema.js";
import type { PoliciesOf } from "../schema/table.js";
import type { FindFirstSlotParams } from "./find-first-slot.js";
import type {
  FindSlotsError,
  ResourceSelection,
  SearchInput,
  Slot,
} from "./find-slots.js";
import type { Form, Run } from "./forms.js";
import type {
  BookingFieldName,
  FieldProjection,
  LoadErrorFor,
  RelaxedNames,
  RequiredFields,
  RequiredNamesFor,
  ViolationFor,
} from "./policy.js";

type Search = "findSlots" | "findFirstSlot";

type Target = "book" | "reschedule";

/** The selection stays out of `Omit`, which would merge its two forms into one that takes both or neither. */
type SearchParams<S extends AnySchema, A extends Search, X> = Omit<
  SearchInput,
  "excludeBookingId"
> &
  (A extends "findSlots"
    ? ResourceSelection<S>
    : Pick<FindFirstSlotParams<S>, "resourceIds">) & {
    /** Relaxed Policies still run and report waived Violations. */
    readonly relax?: X;
  };

/** A move may inherit any field. Widened registries also need a patch: only runtime knows their keys. */
type MoveFields<S extends AnySchema, K> = [K] extends [never]
  ? unknown
  : {
      readonly fields?: Partial<FieldProjection<S, K & BookingFieldName<S>>>;
    };

type NewFields<S extends AnySchema, K> = string extends K
  ? MoveFields<S, K>
  : RequiredFields<S, K & BookingFieldName<S>>;

/** Plugin Policies contribute violations, but only app Policies can require fields or have typed load errors. */
type Violations<S extends AnySchema, P, T extends Target> = ViolationFor<
  P | PoliciesOf<S["plugins"][number]>,
  T
>;

type Visible<S extends AnySchema, W, X> = Slot<
  S,
  Extract<W, { readonly policy: RelaxedNames<X> }>
>;

type SearchResult<A extends Search, V> = A extends "findSlots"
  ? readonly V[]
  : V | null;

/** Both searches narrow fields, relax, waived and loader errors by the same discriminator. */
export interface SearchAction<
  F extends Form,
  S extends AnySchema,
  P,
  A extends Search,
> {
  <
    const X extends readonly Violations<S, P, "book">["policy"][] | undefined =
      undefined,
  >(
    params: SearchParams<S, A, X> &
      NewFields<S, RequiredNamesFor<P, "book">> & {
        readonly excludeBookingId?: undefined;
      }
  ): Run<
    F,
    SearchResult<A, Visible<S, Violations<S, P, "book">, X>>,
    FindSlotsError | LoadErrorFor<P, "book">,
    never
  >;
  <
    const X extends
      | readonly Violations<S, P, "reschedule">["policy"][]
      | undefined = undefined,
  >(
    params: SearchParams<S, A, X> &
      MoveFields<S, RequiredNamesFor<P, "reschedule">> & {
        readonly excludeBookingId: BookingId;
      }
  ): Run<
    F,
    SearchResult<A, Visible<S, Violations<S, P, "reschedule">, X>>,
    FindSlotsError | LoadErrorFor<P, "reschedule">,
    never
  >;
}
