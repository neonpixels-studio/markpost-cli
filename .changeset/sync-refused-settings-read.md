---
"@markpost/cli": patch
---

`markpost sync` now exits non-zero and writes no files when reading settings returns 401 or 403, naming the `settings:read` scope for a 403.
