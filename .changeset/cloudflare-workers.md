---
"@opencoredev/sandbox-sdk": minor
---

Run the SDK in Cloudflare Workers with E2B. The [Workers guide](https://sandbox-sdk.app/docs/integrations/cloudflare-workers) covers settings, client disconnects and one sandbox per project. Local file transfers that a runtime can't do now throw `unsupported`, and Instabox refuses a redirect immediately instead of retrying it.
