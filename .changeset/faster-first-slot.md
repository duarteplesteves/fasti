---
"@fastijs/scheduler": patch
---

`findFirstSlot` does less work when many slots are free. The slot it returns, the Policy checks it runs and its failures are unchanged.
