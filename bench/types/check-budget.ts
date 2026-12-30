// The type-check budget (#175): type-check the Plugin fixture and fail on any error (including "Type instantiation is
// excessively deep") or when its instantiations exceed the budget. The baseline is printed alongside, for context.
import { spawnSync } from "node:child_process";

/** `baseline.fixture.ts` on v0.6.0, measured with tsgo 7.1.0-beta on one thread. */
const BASELINE_0_6 = 66_179;

/**
 * 159% of the 0.6 baseline: raised from 158% for `findSlots` over several Resources (#330).
 * The Plugin fixture went from 104,481 to 104,864 and the baseline from 89,437 to 89,820: 383 more in each.
 * 158% was raised from 157% for transaction deadlines (#338), which took the Plugin fixture from 103,845 to 104,481.
 * 157% was raised from 154% for `findFirstSlot`, which took main from 101,723 to 103,586 (the baseline 88,799).
 * At 154%, main was 100,453 (152%), the baseline 85,666, measured on one thread.
 * Before that it was measured on parallel checkers, at 125% (#175), 130% (#179) then 145% (#180).
 */
const BUDGET = Math.round(BASELINE_0_6 * 1.59);

/** Type-check one fixture's project; its instantiation count, or a failure message. */
function measure(
  project: string
):
  | { readonly ok: true; readonly count: number }
  | { readonly ok: false; readonly why: string } {
  const run = spawnSync(
    "node_modules/.bin/tsc",
    [
      "-p",
      `bench/types/${project}`,
      "--extendedDiagnostics",
      // Parallel checkers repeat work, by how the files divide among them: an unrelated file moved the count by hundreds.
      "--singleThreaded",
    ],
    { encoding: "utf-8" }
  );

  const output = `${run.stdout}${run.stderr}`;

  const count = /^Instantiations:\s+(?<count>\d+)$/mu.exec(output)?.groups
    ?.count;

  if (run.status !== 0 || count === undefined) {
    return { ok: false, why: `${project} doesn't type-check:\n${output}` };
  }

  return { count: Number(count), ok: true };
}

const baseline = measure("tsconfig.baseline.json");
const plugins = measure("tsconfig.plugins.json");

for (const result of [baseline, plugins]) {
  if (!result.ok) {
    console.error(result.why);
    process.exit(1);
  }
}

if (baseline.ok && plugins.ok) {
  console.log(
    `Instantiations: baseline ${baseline.count}, with Plugins ${plugins.count}; budget ${BUDGET} (0.6 baseline ${BASELINE_0_6}).`
  );

  if (plugins.count > BUDGET) {
    console.error(
      `Over the type-check budget by ${plugins.count - BUDGET} instantiations.`
    );
    process.exit(1);
  }
}
