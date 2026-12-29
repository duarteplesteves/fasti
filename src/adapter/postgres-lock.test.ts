import { describe, expect, it } from "vitest";

import { isLockTimeout } from "./lock-timeout.js";
import {
  acquireResourceLock,
  isPgTransient,
  parseLockTimeout,
} from "./postgres-lock.js";

describe(isPgTransient, () => {
  it.each([
    ["40001 on code", { code: "40001" }],
    ["40P01 on code", { code: "40P01" }],
    ["40001 on sqlState", { sqlState: "40001" }],
    ["40P01 on sqlState", { sqlState: "40P01" }],
    [
      "40P01 on sqlState two causes deep",
      new Error("outer", {
        cause: new Error("inner", { cause: { sqlState: "40P01" } }),
      }),
    ],
    [
      "40001 on code one cause deep",
      new Error("x", { cause: { code: "40001" } }),
    ],
  ])("is transient: %s", (_name, error) => {
    expect(isPgTransient(error)).toBeTruthy();
  });

  it.each([
    ["another code", { code: "23505" }],
    ["another sqlState", { sqlState: "P0001" }],
    ["no code", new Error("x")],
    ["a string", "40001"],
    ["null", null],
  ])("isn't transient: %s", (_name, error) => {
    expect(isPgTransient(error)).toBeFalsy();
  });

  it("ends the walk on a cause that loops back", () => {
    const error = new Error("loop");
    error.cause = error;

    expect(isPgTransient(error)).toBeFalsy();
  });
});

describe(acquireResourceLock, () => {
  const timeout = parseLockTimeout({ resourceLockTimeoutMs: 100 });

  it.each([
    { failure: "setup", expected: ["setup"] },
    { failure: "lock", expected: ["setup", "lock"] },
    { failure: "restore", expected: ["setup", "lock", "restore"] },
  ])(
    "stops at a failed $failure and marks only the lock statement",
    async ({ failure, expected }) => {
      const error = Object.assign(new Error("timeout"), { code: "55P03" });
      const steps: string[] = [];

      async function step(name: string): Promise<void> {
        steps.push(name);

        if (failure === name) {
          throw error;
        }

        await Promise.resolve();
      }

      await expect(
        acquireResourceLock(timeout, {
          limitWait: async () => {
            await step("setup");

            return { previous: "65" };
          },
          lock: async () => {
            await step("lock");
          },
          restoreWait: async () => {
            await step("restore");
          },
        })
      ).rejects.toBe(error);

      expect(steps).toStrictEqual(expected);
      expect(isLockTimeout(error)).toBe(failure === "lock");
    }
  );
});

describe(parseLockTimeout, () => {
  it.each([undefined, 1, 2000, 2_147_483_647])("takes %s", (ms) => {
    expect(
      parseLockTimeout(ms === undefined ? {} : { resourceLockTimeoutMs: ms })
    ).toBe(ms);
  });

  it.each([0, -1, 0.5, Number.NaN, Infinity, 2_147_483_648])(
    "refuses %s",
    (resourceLockTimeoutMs) => {
      expect(() => parseLockTimeout({ resourceLockTimeoutMs })).toThrow(
        RangeError
      );
    }
  );
});
