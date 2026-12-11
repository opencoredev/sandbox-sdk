---
"@opencoredev/sandbox-sdk": patch
---

Report `unsupported` before allocation when the installed Luxor SDK requires 256 MiB of memory. Older SDKs that accept 128 MiB still receive the exact requested size.
