---
"@opencoredev/sandbox-sdk": patch
---

Read process logs in blocks inside the sandbox instead of one byte at a time. A full page of `logs()` or `lines()` took about 50 ms inside the sandbox and now takes about 10 ms, and the process's own log writes wait less behind the read.
