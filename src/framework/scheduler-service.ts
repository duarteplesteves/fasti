import type { Adapter, GroupsOf } from "../adapter/contract.js";
import type { StatusOf } from "../adapter/records.js";
import type { AnySchema, TransitionEdge } from "../schema/define-schema.js";
import type { StatusCodec } from "../schema/status-codec.js";
import { statusCodec } from "../schema/status-codec.js";
import type { PoliciesOf } from "../schema/table.js";
import { book } from "./book.js";
import type { BookAlso, BookError, BookParams } from "./book.js";
import type { Booking, ChangeAlso } from "./booking.js";
import { cancel } from "./cancel.js";
import type { CancelError, CancelParams, CancelValue } from "./cancel.js";
import { liftAdapter } from "./effect-adapter.js";
import type { EffectAdapter } from "./effect-adapter.js";
import { findFirstSlot } from "./find-first-slot.js";
import type { FindFirstSlotParams } from "./find-first-slot.js";
import { findSlots } from "./find-slots.js";
import type { FindSlotsParams } from "./find-slots.js";
import type {
  Form,
  PolicedWriteAction,
  ReadAction,
  WriteAction,
} from "./forms.js";
import { getBooking } from "./get-booking.js";
import type { GetBookingError, GetBookingParams } from "./get-booking.js";
import { listBookings } from "./list-bookings.js";
import type { ListBookingsError, ListBookingsParams } from "./list-bookings.js";
import type { BusySource } from "./occupancy.js";
import {
  pluginActions,
  pluginBusy,
  pluginHooks,
  pluginPolicies,
} from "./plugin.js";
import type { PluginActionsOf } from "./plugin.js";
import type { RunnablePolicy } from "./policy-pass.js";
import { PolicyDeclaration } from "./policy.js";
import type { AnyPolicyOf, LoadErrorFor, ViolationFor } from "./policy.js";
import { reschedule } from "./reschedule.js";
import type { RescheduleError, RescheduleParams } from "./reschedule.js";
import type { SearchAction } from "./search-action.js";
import { transition } from "./transition.js";
import type { TransitionAction, TransitionParams } from "./transition.js";
import type { AdmitWrite } from "./write-lifecycle.js";
import type { RunnableHook } from "./write-unit.js";

/** What every Action runs with. */
export interface ActionContext<S extends AnySchema, Tx> {
  readonly schema: S;
  readonly codec: StatusCodec<StatusOf<S>>;
  readonly adapter: EffectAdapter<S, Tx>;
  /** The Plugins' Policies, in install order: run before the developer's. */
  readonly pluginPolicies: readonly RunnablePolicy<S>[];
  /** The developer's Policies; every name unique across these and `pluginPolicies`. */
  readonly policies: readonly RunnablePolicy<S>[];
  /** What a Booking can't overlap, beside other Bookings: the Plugins' busy time. */
  readonly busy: readonly BusySource[];
  /** The Plugins' Hooks in install order, then the developer's: what `writeUnit` runs. */
  readonly hooks: readonly RunnableHook<S, Tx>[];
  /** What each write unit runs before it takes the Resource Lock. */
  readonly admitWrite: AdmitWrite;
}

/** The installed Plugins' Policies, as written: a union. */
type PluginPolicy<S extends AnySchema> = PoliciesOf<S["plugins"][number]>;

/**
 * Every Action, in form `F`: each declared once for both forms, so they can't drift (ADR 010).
 * `scheduler.<plugin>` for each installed Plugin; `transition` only when some declared Transition doesn't end in `cancelled`. `Tx` is the Adapter's transaction handle, as `also` gets it; `P` the Policies tuple.
 */
export type SchedulerActions<
  S extends AnySchema,
  Tx,
  P extends readonly AnyPolicyOf<S>[],
  F extends Form,
> = {
  /** Store a new Booking. */
  readonly book: PolicedWriteAction<
    F,
    BookParams<S>,
    BookAlso<S, Tx>,
    Booking<S>,
    BookError<S> | LoadErrorFor<P[number], "book">,
    ViolationFor<P[number] | PluginPolicy<S>, "book">
  >;
  /** Move a Booking in time or to another Resource, keeping its id and Status. */
  readonly reschedule: PolicedWriteAction<
    F,
    RescheduleParams<S>,
    ChangeAlso<S, Tx>,
    Booking<S>,
    RescheduleError<S> | LoadErrorFor<P[number], "reschedule">,
    ViolationFor<P[number] | PluginPolicy<S>, "reschedule">
  >;
  /** Cancel a Booking, freeing its slot. Idempotent. */
  readonly cancel: WriteAction<
    F,
    CancelParams<S>,
    ChangeAlso<S, Tx>,
    CancelValue<S>,
    CancelError<S> | LoadErrorFor<P[number], "cancel">,
    ViolationFor<P[number] | PluginPolicy<S>, "cancel">
  >;
  /** Free slots on one Resource (`resourceId`), or on each of several (`resourceIds`), by start and then the order listed; zoned in the caller's timezone. */
  readonly findSlots: SearchAction<F, S, P[number], "findSlots">;
  /** The earliest free slot across Resources, or `null`; a tie goes to the Resource listed first. */
  readonly findFirstSlot: SearchAction<F, S, P[number], "findFirstSlot">;
  /** The Booking with this id, in any Status. */
  readonly getBooking: ReadAction<
    F,
    GetBookingParams,
    Booking<S>,
    GetBookingError
  >;
  /** The Resource's Bookings overlapping `[from, to)`, in every Status, sorted by start, then id. */
  readonly listBookings: ReadAction<
    F,
    ListBookingsParams<S>,
    readonly Booking<S>[],
    ListBookingsError
  >;
} & PluginActionsOf<S, Tx, F> &
  ([TransitionEdge<S>] extends [never]
    ? unknown
    : {
        /** Move a Booking along a declared Transition, compare-and-set on `from`. */
        readonly transition: TransitionAction<F, S, Tx, P[number]>;
      });

/** The Actions, Effect form, over an Adapter whose transaction handle is `Tx`, with Policies `P`. */
export type SchedulerService<
  S extends AnySchema,
  Tx,
  P extends readonly AnyPolicyOf<S>[],
> = SchedulerActions<S, Tx, P, "effect">;

/**
 * Validate Policy names and bind the Adapter eagerly, before any Layer setup.
 *
 * @returns A function that completes the Action context with the app's runnable Hooks and Policies, and its write admission.
 */
export function prepareScheduler<S extends AnySchema, Tx>(
  schema: S,
  adapter: Adapter<Tx, GroupsOf<S>>,
  policies: readonly { readonly name: string }[]
) {
  for (const policy of policies) {
    PolicyDeclaration.check(policy);
  }

  const first = pluginPolicies<S>(schema.plugins);
  const names = [...first, ...policies].map((p) => p.name);
  const duplicate = names.find((n, i) => names.indexOf(n) !== i);

  if (duplicate !== undefined) {
    throw new Error(`fasti: two Policies are named ${duplicate}`);
  }

  const lifted = liftAdapter(adapter(schema));
  const pluginRuns = pluginHooks<S, Tx>(schema.plugins, lifted);
  const busy = pluginBusy(schema.plugins);
  const codec = statusCodec(schema);

  return (
    hooks: readonly RunnableHook<S, Tx>[],
    appPolicies: readonly RunnablePolicy<S>[],
    admitWrite: AdmitWrite
  ): ActionContext<S, Tx> => ({
    adapter: lifted,
    admitWrite,
    busy,
    codec,
    hooks: [...pluginRuns, ...hooks],
    pluginPolicies: first,
    policies: appPolicies,
    schema,
  });
}

/**
 * Bind both scheduler forms to the same runnable definitions.
 *
 * @returns The built-in Actions and the installed Plugins' Actions by name.
 */
export function bindActions<S extends AnySchema, Tx>(
  ctx: ActionContext<S, Tx>
) {
  const base = {
    book: (params: BookParams<S>) => book(ctx, params),
    cancel: (params: CancelParams<S>) => cancel(ctx, params),
    findSlots: (params: FindSlotsParams<S>) => findSlots(ctx, params),
    findFirstSlot: (params: FindFirstSlotParams<S>) =>
      findFirstSlot(ctx, params),
    getBooking: (params: GetBookingParams) => getBooking(ctx, params),
    listBookings: (params: ListBookingsParams<S>) => listBookings(ctx, params),
    // Always bound: on a schema with no edge, every call is InvalidParams before any Adapter call.
    transition: (params: TransitionParams<S>) => transition(ctx, params),
    reschedule: (params: RescheduleParams<S>) => reschedule(ctx, params),
  };

  return { base, plugins: pluginActions(ctx) };
}

/**
 * Bind the Effect form, typed by the Policies tuple P.
 *
 * @returns The scheduler in Effect form.
 */
export function makeScheduler<
  S extends AnySchema,
  Tx,
  P extends readonly AnyPolicyOf<S>[],
>(ctx: ActionContext<S, Tx>): SchedulerActions<S, Tx, P, "effect"> {
  const { base, plugins } = bindActions(ctx);

  // Plugin names never take a scheduler key (defineSchema checks), so nothing here is overwritten.
  // SAFETY: each Action takes an optional Effect-form `also` and merges its value as WithAlso describes.
  // oxlint-disable-next-line anti-slop/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- an overloaded interface can't be implemented by a single-signature arrow.
  return { ...base, ...plugins } as unknown as SchedulerActions<
    S,
    Tx,
    P,
    "effect"
  >;
}
