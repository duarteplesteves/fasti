---
"@fastijs/scheduler": patch
---

Fixed: a `relax` entry that may be one of several names (`relax: [name]`, with `name: "availability" | "notice"`) no longer drops all of those Policies from the error type. Only a Policy the call always relaxes is dropped, so `PolicyViolation` stays for the others. This changes types only, but an exhaustive error handler may now have to handle `PolicyViolation` where it was missing.
