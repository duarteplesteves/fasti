---
"@fastijs/scheduler": minor
---

**Breaking (installation):** `effect` is now a required peer dependency (`^4.1`) instead of a regular one, so fasti uses your app's version of Effect. Fixed: in a monorepo with two versions of Effect 4, `@fastijs/scheduler/effect` could get a different one from your app, and correct code didn't type-check (`yield*` on an Action gave `never`, and `also` matched no overload).

npm, Bun, pnpm and nub install the peer by default, so most apps change nothing. If yours has that turned off, run `npm install effect@^4.1`. If you import Effect, declare it in the package that does. An app that depends on an incompatible Effect, such as 3.x, now has a peer conflict, even if it uses only the plain API or the Core: npm refuses the install, and other package managers may allow it, but the plain API then fails on import. Move to Effect 4 first, or stay on `0.11`. No code changes. See [Migrating from 0.11](https://github.com/duarteplesteves/fasti/blob/main/docs/guides/migrating.md#from-011).
