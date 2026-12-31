import { checkInstant } from "../core/checks.js";
import { checked } from "../core/result.js";
import type { InvalidParams, Result } from "../core/result.js";
import { floorMs } from "./booking.js";

/** A half-open `[from, to)` range, as a list Action takes it and an Adapter's `overlapping` reads it. */
export interface Overlapping {
  /** Inclusive start of the range. */
  readonly from: Temporal.Instant;
  /** Exclusive end of the range. */
  readonly to: Temporal.Instant;
}

/**
 * Parse a list's range before any Adapter call (Invariant 5): ms-floored (Invariant 4), in the supported years, `to` after `from`.
 *
 * @returns The floored range, or `InvalidParams` at `from` or `to`.
 */
export function parseOverlapping(
  params: Overlapping
): Result<Overlapping, InvalidParams> {
  const from = floorMs(params.from);
  const to = floorMs(params.to);

  const issues = [...checkInstant(from, ["from"]), ...checkInstant(to, ["to"])];

  if (issues.length === 0 && Temporal.Instant.compare(from, to) >= 0) {
    issues.push({
      message: `to (${to.toString()}) must be after from (${from.toString()}).`,
      path: ["to"],
    });
  }

  return checked(issues, () => ({ from, to }));
}
