---
"@markpost/cli": minor
---

`markpost push` stopped by Ctrl-C or SIGTERM now finishes the request in progress, lists the files that were and were not pushed (also in `--json`), and exits with the signal's code.
