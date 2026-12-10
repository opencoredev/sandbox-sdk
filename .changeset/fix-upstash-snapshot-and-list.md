---
"@opencoredev/sandbox-sdk": patch
---

Poll `GET /v2/box/{id}` during Upstash Box snapshot restores until `creating` clears, skip `creating`/`error` boxes in `list()`, and preserve `sandboxId` on live metadata failures and 300 s boot timeouts.
