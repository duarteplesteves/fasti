---
"@fastijs/scheduler": patch
---

When Prisma's transaction timeout ends a write while your code is still running in it, fasti no longer starts the next Policy, Plugin busy time, `also` or Hook on the dead transaction, and releasing the Effect form's Layer waits for the code that is still running. Before, the Layer could release a Hook's services and then run that Hook. The Action still fails at the timeout with the same `AdapterError`, and nothing is saved. A custom Adapter whose database client can end a transaction early can say so with the new optional `expired` on the locked handle. See [When Prisma's transaction times out](https://github.com/duarteplesteves/fasti/blob/main/docs/guides/databases.md#when-prismas-transaction-times-out).
