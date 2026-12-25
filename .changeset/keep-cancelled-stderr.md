---
"@opencoredev/sandbox-sdk": patch
---

Keep the last stderr of a timed-out or aborted command on Beam, Freestyle and Superserve when it also printed a lot of stdout. The recovered tail used to hold only the newest 64 KiB of output records, and stdout still in the pipe could push stderr out of it. A character split across the recovered tail also stays whole when only the other stream lost output. The rest of a secret whose start was skipped is hidden.
