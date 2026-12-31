// The type-check baseline: a typical app on availability() and blocks() only, the built-ins of 0.6. `plugins.fixture.ts` is this app plus three Plugins.
import { Effect } from "effect";

import { Scheduler as EffectScheduler } from "../../src/effect/index.js";
import {
  availability,
  blocks,
  column,
  createScheduler,
  defineHook,
  definePolicy,
  defineSchema,
  notice,
} from "../../src/index.js";
import { memoryAdapter } from "../../src/memory/index.js";

type StaffId = string & { readonly __brand: "StaffId" };

const adapter = memoryAdapter();

const schema = defineSchema({
  plugins: [
    availability(),
    blocks({ fields: { title: { required: true, type: column.text() } } }),
  ],
  booking: {
    fields: { customer: { required: true, type: column.text() } },
    statuses: { inProgress: { blocking: true } },
    transitions: { booked: ["inProgress"] },
  },
  resource: { idType: column.uuid<StaffId>() },
});

const namedCustomer = definePolicy(
  schema,
  {
    appliesTo: ["book"],
    name: "namedCustomer",
    requiresFields: ["customer"],
  },
  ({ fields }) =>
    fields.customer.trim().length === 0 ? { reason: "empty" } : null
);

const policies = [
  notice(schema, { appliesTo: ["book", "reschedule"], minimum: 60 }),
  namedCustomer,
] as const;

const audit = defineHook(
  schema,
  adapter,
  {
    appliesTo: "*",
    when: "afterCommit",
  },
  (event) => {
    console.log(event.action);
  }
);

const scheduler = createScheduler({
  adapter,
  hooks: [audit],
  policies,
  schema,
});

declare const staff: StaffId;
declare const start: Temporal.Instant;
declare const end: Temporal.Instant;

/** Every built-in Action, plain form. */
export async function useBuiltins() {
  const booked = await scheduler.book({
    also: ({ booking }) => ({ ok: true, value: booking.id }),
    fields: { customer: "Ann" },
    end,
    relax: ["namedCustomer"],
    resourceId: staff,
    start,
  });

  if (booked.ok) {
    await scheduler.transition({
      from: "booked",
      id: booked.value.id,
      to: "inProgress",
    });
    await scheduler.reschedule({ end, id: booked.value.id, start });
    await scheduler.cancel({ id: booked.value.id });
  }

  await scheduler.availability.get({ resourceId: staff });
  await scheduler.blocks.create({
    end,
    fields: { title: "off" },
    resourceId: staff,
    start,
  });
  await scheduler.findSlots({
    duration: 60,
    fields: { customer: "Ann" },
    interval: 30,
    from: start,
    resourceId: staff,
    timezone: "Europe/Lisbon",
    to: end,
  });
  await scheduler.findFirstSlot({
    duration: 60,
    fields: { customer: "Ann" },
    interval: 30,
    from: start,
    resourceIds: [staff],
    timezone: "Europe/Lisbon",
    to: end,
  });

  const listed = await scheduler.listBookings({
    from: start,
    resourceId: staff,
    to: end,
  });

  if (listed.ok && listed.value[0] !== undefined) {
    await scheduler.getBooking({ id: listed.value[0].id });
  }
}

class AppScheduler extends EffectScheduler<
  AppScheduler,
  typeof schema,
  undefined,
  typeof policies
>()("bench/AppScheduler") {}

export const effectApp = Effect.gen(function* app() {
  const service = yield* AppScheduler;

  return yield* service.book({
    fields: { customer: "Ann" },
    end,
    resourceId: staff,
    start,
  });
}).pipe(Effect.provide(AppScheduler.layer({ adapter, policies, schema })));
