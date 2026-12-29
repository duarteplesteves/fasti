// Installs the packed package in apps outside the repo, then type-checks and runs them, so the
// Effect types an app shares with fasti are the ones its package manager really gives it (ADR 012).
// Needs `dist` (nub run build), network access, and npm, nub and Bun on the PATH.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

import { Schema } from "effect";

const PACKAGE = "@fastijs/scheduler";
const root = path.dirname(import.meta.dirname);
const tsc = path.join(root, "node_modules/typescript/bin/tsc");
const Manifest = Schema.Struct({ version: Schema.String });

interface AppManifest {
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly devDependencies?: Readonly<Record<string, string>>;
  readonly name?: string;
  readonly workspaces?: readonly string[];
}

/** The version of Effect that code in `from` imports. */
function effectVersion(from: string): string {
  const manifest = createRequire(from).resolve("effect/package.json");

  return Schema.decodeUnknownSync(Manifest)(
    JSON.parse(readFileSync(manifest, "utf-8"))
  ).version;
}

function run(cwd: string, command: string, ...args: string[]): void {
  console.log(`$ ${path.basename(command)} ${args.join(" ")}`);
  execFileSync(command, args, { cwd, stdio: "inherit" });
}

function writeManifest(dir: string, manifest: AppManifest): void {
  mkdirSync(dir, { recursive: true });

  writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ private: true, type: "module", ...manifest })
  );
}

/** Type-checks and runs one of `scripts/install-apps` in `app`. Returns the version of Effect fasti got. */
function checkApp(app: string, program: "effect.ts" | "plain.ts"): string {
  copyFileSync(
    path.join(import.meta.dirname, "install-apps", program),
    path.join(app, program)
  );

  writeFileSync(
    path.join(app, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        // DOM: Effect 4.1.0's own declarations use its JsonWebKey, and skipLibCheck is off.
        lib: ["ESNext", "DOM"],
        module: "Preserve",
        noEmit: true,
        skipLibCheck: false,
        strict: true,
        target: "ESNext",
        types: ["node"],
      },
      files: [program],
    })
  );

  run(app, process.execPath, program);
  run(app, process.execPath, tsc);

  const entry = createRequire(path.join(app, program)).resolve(PACKAGE);

  return effectVersion(entry);
}

// Real path: macOS links its temporary directory, and resolution compares real paths.
const temporary = realpathSync(
  mkdtempSync(path.join(tmpdir(), "check-install-"))
);

try {
  run(
    root,
    "npm",
    "pack",
    "--silent",
    "--ignore-scripts",
    "--pack-destination",
    temporary
  );
  const [archive] = readdirSync(temporary);
  assert.ok(archive !== undefined);
  const tarball = `file:${path.join(temporary, archive)}`;
  const devDependencies = { "@types/node": "26.6.12" };

  console.log("\n# Effect app in a workspace whose tools use a newer Effect");
  const workspace = path.join(temporary, "workspace");
  const server = path.join(workspace, "apps/server");
  const tools = path.join(workspace, "packages/tools");
  const serverApp = { devDependencies, name: "server" };
  writeManifest(workspace, { workspaces: ["apps/*", "packages/*"] });
  writeManifest(tools, { dependencies: { effect: "4.2.0" }, name: "tools" });
  writeManifest(server, { ...serverApp, dependencies: { effect: "4.1.2" } });
  // Before fasti: a fresh install can share one copy and hide the problem.
  run(workspace, "bun", "install");

  writeManifest(server, {
    ...serverApp,
    dependencies: { [PACKAGE]: tarball, effect: "4.1.2" },
  });

  run(workspace, "bun", "install");
  assert.equal(checkApp(server, "effect.ts"), "4.1.2");
  assert.equal(effectVersion(path.join(server, "effect.ts")), "4.1.2");
  assert.equal(effectVersion(path.join(tools, "index.ts")), "4.2.0");

  // The oldest version the peer range allows, and the one this repo develops on.
  for (const effect of ["4.1.0", effectVersion(import.meta.filename)]) {
    console.log(`\n# Effect app on effect@${effect}`);
    const app = path.join(temporary, `effect-${effect}`);

    writeManifest(app, {
      dependencies: { [PACKAGE]: tarball, effect },
      devDependencies,
    });

    run(app, "bun", "install");
    assert.equal(checkApp(app, "effect.ts"), effect);
  }

  for (const manager of ["npm", "bun", "nub"]) {
    console.log(`\n# Plain app that declares only fasti, on ${manager}`);
    const app = path.join(temporary, `plain-${manager}`);

    writeManifest(app, {
      dependencies: { [PACKAGE]: tarball },
      devDependencies,
    });

    run(app, manager, "install");
    checkApp(app, "plain.ts");
  }

  console.log("\nInstalls OK.");
} finally {
  rmSync(temporary, { force: true, recursive: true });
}
