---
"@markpost/cli": patch
---

Retry idempotent requests on 429 and 5xx responses, honoring `Retry-After`, including gateway 502/503/504 responses with non-JSON bodies.
