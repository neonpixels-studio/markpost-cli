---
"@markpost/cli": patch
---

Editing an already synced record now updates the file sync wrote for it instead of adding a `-2` copy. A file you have edited is never overwritten for such a record, even with the `overwrite` conflict strategy.
