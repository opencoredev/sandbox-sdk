---
"@opencoredev/sandbox-sdk": minor
---

Switch the microsandbox provider adapter's optional peer dependency from `microsandbox` to `@microsandbox/remote` (`^0.8.7`), which drops the local hypervisor binary and properly declares platform `optionalDependencies` across all five targets so no manual platform-package workaround is required. Existing installations with only the legacy `microsandbox` peer continue working via an automatic fallback in both the adapter loader and CLI readiness checks.
