---
"@fastijs/scheduler": minor
---

Write Actions now report what their transaction did: how long until it was entered, how often the Adapter reran it, whether it committed, and which after-commit Hooks failed. In the plain form, pass `onDiagnostic` to `createScheduler`, or as a write Action's new second argument for one call: `scheduler.book(params, { onDiagnostic })`. In the Effect form, the same events go to your `Logger` at debug level, with your annotations and span. Events never carry ids, Developer Fields or errors. The new types are `Diagnostic`, `DiagnosticHandler` and `WriteOptions`. See [Diagnostics](https://github.com/duarteplesteves/fasti/blob/main/docs/guides/actions.md#diagnostics).

**Behaviour change:** the log entry for a failed after-commit Hook no longer includes the error, which could hold your provider's data. It has the `action` and the kind of failure. To keep the details, catch the error in the Hook and log what is safe.

**Type change:** because of the second argument, passing a plain write Action straight to `map`, as in `list.map(scheduler.cancel)`, no longer compiles. Wrap it: `list.map((params) => scheduler.cancel(params))`.
