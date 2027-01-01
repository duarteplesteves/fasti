import { describe, expect, it } from "vitest";

import { statusCodec } from "../schema/status-codec.js";
import { integerIdSchema } from "../test-utils/conformance-schemas.js";
import { decodeBooking } from "./codec.js";

describe(decodeBooking, () => {
  it("decodes a stored Status without coercing other column values to strings", () => {
    const codec = statusCodec(integerIdSchema);

    expect(decodeBooking(codec, { status: "1" }).status).toBe("booked");
    expect(() => decodeBooking(codec, { status: 1 })).toThrow(
      "drizzleAdapter: stored Status 1 is not in the schema"
    );
    expect(() => decodeBooking(codec, { status: "unknown" })).toThrow(
      'drizzleAdapter: stored Status "unknown" is not in the schema'
    );
  });
});
