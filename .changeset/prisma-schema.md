---
"@fastijs/scheduler": minor
---

New `prismaSchema(schema, { references? })` in `@fastijs/scheduler/prisma` (experimental, Prisma 8, Postgres): fasti's tables as a `.prisma` file, for contracts written in Prisma's schema language. Write it to `fasti.prisma` from `prisma.config.ts` and point `contract.path` at a glob; it compiles to the same storage as `prismaModels`. Models are named `FastiBooking` and `Fasti<PluginTable>` whatever `names` says, so a rename plans as `RENAME`. `references: { model: "Staff", field: "id" }` adds the foreign key with no field on your model. The backstop is `backstopStep(schema)`, as for a TypeScript contract. The databases guide's Prisma section covers both contract sources.
