---
"@opencoredev/sandbox-sdk": minor
---

Preserve allocated `sandboxId` when `createSandbox()` fails during handle initialization, propagate command cancellation and deadlines through Boat/Sandboxer env and stdin staging, and add per-provider `apiUrl`, `sandboxUrl`, and `previewUrl` options to `e2b()`.
