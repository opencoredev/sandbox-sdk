---
"@opencoredev/sandbox-sdk": minor
---

Add `deleteTemplate(provider, templateId)` next to `buildTemplate`, gated by the `"templates"` capability and returning `false` when the template is already gone. Implemented on E2B (`DELETE /templates/{id}`) and Modal.
