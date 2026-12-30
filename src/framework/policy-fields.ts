import { Predicate, Struct } from "effect";

import { checked } from "../core/result.js";
import type { InvalidParams, Issue, Result } from "../core/result.js";
import type { AnyColumn } from "../schema/column.js";
import type { AnySchema } from "../schema/define-schema.js";
import type { FieldValue } from "./booking.js";
import { AdapterError } from "./errors.js";

/** Developer Field values by name. */
export type Values = Readonly<Record<string, FieldValue>>;

/** Fill only the fields omitted from a move, against this attempt's Booking. */
export type ResolveFields = (
  previous: Values | null
) => Result<Values, AdapterError>;

/** Cancel and Transition Policies only see the Booking on the candidate. */
export function noPolicyFields(): Result<Values, AdapterError> {
  return { ok: true, value: {} };
}

/** Each kind of Developer Field or Resource id: whether a value is one, and how a message names it. */
export const fieldKinds: Readonly<
  Record<
    AnyColumn["kind"],
    { readonly name: string; readonly is: (value: FieldValue) => boolean }
  >
> = {
  boolean: { is: Predicate.isBoolean, name: "a boolean" },
  instant: {
    is: (value) => value instanceof Temporal.Instant,
    name: "a Temporal.Instant",
  },
  integer: { is: Number.isSafeInteger, name: "a whole number" },
  text: { is: Predicate.isString, name: "a string" },
  uuid: { is: Predicate.isString, name: "a string" },
};

function issuesFor(
  schema: AnySchema,
  names: readonly string[],
  values: Values
): Issue[] {
  return names.flatMap((name) => {
    const field = schema.booking.fields[name];
    const value = values[name];
    const path = ["fields", name];

    if (field === undefined || !Object.hasOwn(schema.booking.fields, name)) {
      return [
        { message: `fields.${name} isn't a Booking Developer Field`, path },
      ];
    }

    if (value === undefined || !Object.hasOwn(values, name)) {
      return [{ message: `fields.${name} is required by a Policy`, path }];
    }

    const kind = fieldKinds[field.type.kind];

    return (value === null ? !field.required : kind.is(value))
      ? []
      : [
          {
            message: `fields.${name} must be ${kind.name}${field.required ? "" : " or null"}`,
            path,
          },
        ];
  });
}

/**
 * Check every caller-supplied value before reads. Only a move may inherit missing keys;
 * a bad inherited value is the Adapter's failure, never the caller's.
 *
 * @returns How to resolve the proposed values on each attempt, or all invalid fields.
 */
export function parsePolicyFields(
  schema: AnySchema,
  policies: readonly { readonly requiresFields: readonly string[] }[],
  values: Values,
  target: "book" | "reschedule"
): Result<ResolveFields, InvalidParams> {
  const names = new Set(policies.flatMap((p) => p.requiresFields));

  const { supplied = [], inherited = [] } = Object.groupBy(names, (name) =>
    target === "reschedule" && !Object.hasOwn(values, name)
      ? "inherited"
      : "supplied"
  );

  function resolve(previous: Values | null): Result<Values, AdapterError> {
    if (inherited.length === 0) {
      return { ok: true, value: values };
    }

    const proposed = { ...previous, ...values };

    const resolved = checked(
      issuesFor(schema, inherited, proposed),
      () => proposed
    );

    return resolved.ok
      ? resolved
      : { ok: false, error: new AdapterError(resolved.error) };
  }

  return checked(issuesFor(schema, supplied, values), () => resolve);
}

/** The projection is frozen because the loader and every candidate share it. */
export function projectFields(
  names: readonly string[],
  values: Values
): Values | null {
  return names.length === 0 ? null : Object.freeze(Struct.pick(values, names));
}
