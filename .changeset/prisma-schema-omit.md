---
"@fastijs/scheduler": minor
---

`prismaSchema` in `@fastijs/scheduler/prisma` takes `omit`, so you can keep your own Prisma model of a fasti table, with your relations, extra columns, defaults and indexes: `prismaSchema(schema, { omit: ["booking"] })`. Until now Prisma refused the contract with `CONTRACT.NAME_DUPLICATE`. `omit` takes logical names, `"booking"` or an installed Plugin's table, and any other name is a type error and throws. fasti still reads and writes the table, so your model must have the columns it expects, and its constraints and migrations are yours. Without `omit`, the file doesn't change. See [Keep your own model](https://github.com/duarteplesteves/fasti/blob/main/docs/guides/databases.md#keep-your-own-model).
