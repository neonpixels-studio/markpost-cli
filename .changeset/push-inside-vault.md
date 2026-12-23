---
"@markpost/cli": patch
---

`markpost push` of a note inside the output directory now creates it as already synced, so the next sync no longer writes a second copy; pushing the same path again reports that it was already pushed or synced.
