---
"@opencoredev/sandbox-sdk": patch
---

Redact secrets from command output with far less CPU. With several secrets or a private key registered, a run that printed 300 KB line by line held the event loop for about 300 ms and now takes about 28 ms. The redacted output is unchanged.
