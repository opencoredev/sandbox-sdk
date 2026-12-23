---
"@opencoredev/sandbox-sdk": patch
---

Fix stopping a memory sandbox process by name after another client reuses the name. Stopping the finished handle leaves the replacement running.
