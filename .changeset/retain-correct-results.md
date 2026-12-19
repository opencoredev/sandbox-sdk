---
"@opencoredev/sandbox-sdk": patch
---

Keep active sandboxes out of idle cleanup and preserve process output across stream failures. Report an uncertain stop when cancellation cannot confirm that a process exited. Long memory sandbox timeouts now wait for the requested interval.
