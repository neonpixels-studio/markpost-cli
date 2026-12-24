---
"@markpost/cli": patch
---

A bulk `markpost push` that hits the API rate limit now waits and resumes with the same file instead of stopping. If it still cannot continue, or you press Ctrl-C while it waits, it lists the files that were not pushed.
