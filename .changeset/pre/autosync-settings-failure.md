---
"@markpost/cli": patch
---

Keep auto-sync running when a later pass cannot read your settings; that pass still deletes nothing and marks nothing as synced. Records saved in a subfolder now reuse their file on a retry instead of creating duplicates.
