---
"@opencoredev/sandbox-sdk": patch
---

Report `unsupported` before allocation when the installed Luxor SDK requires 256 MiB of memory. Older SDKs that accept 128 MiB still receive the exact requested size.

Scale Luxor file write deadlines from 30 seconds to four minutes for writes larger than 8 MiB so slower uploads can finish.
