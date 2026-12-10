# bead provider

[bead](https://bead.run) runs Firecracker microVMs behind an E2B-compatible API. No package besides `@opencoredev/sandbox-sdk` is needed: the adapter is the E2B adapter pointed at bead, plus bead's own routes for sizes, previews and snapshots. Set `BEAD_API_KEY`, or pass `apiKey` to the factory:

```ts
import { createSandbox } from "@opencoredev/sandbox-sdk";
import { bead } from "@opencoredev/sandbox-sdk/bead";

await using box = await createSandbox(bead(), { size: "medium" });
console.log((await box.run("echo hello")).stdout);
```

`bead({ apiKey?, domain?, template?, requestTimeoutMs? })` sends its control-plane requests to `https://api.<domain>` (`domain` defaults to `bead.run`) and envd requests to the `domain` each create or connect answer names. Unlike `e2b()`, it checks for a key when it is constructed: an empty key would otherwise fall back to `E2B_API_KEY`, and an E2B key must not be sent to bead. It also refuses to start while `E2B_SANDBOX_URL` is set, since that would route bead's envd traffic elsewhere. `box.native` is the E2B adapter's `NativeApi`.

- **Sizes.** bead sets CPU and memory per machine, sent as E2B's `cpuCount`. `small` is 2 vCPU / 4 GiB (also bead's default when `size` is omitted), `medium` 4 / 8 GiB and `large` 8 / 16 GiB. A custom `{ cpu, memoryMb, diskGb? }` must be one of bead's sizes: 1/2048, 2/4096, 4/8192, 8/16384 or 16/32768, with disk 20, 40, 40, 80 or 160 GB; anything else is `unsupported`. A machine created from a snapshot keeps the snapshot's size, so a `size` that differs from it is refused by bead.
- **Commands, files, pause/resume, keys, labels, lifetimes** behave as in the [E2B provider](e2b.md); bead's envd starts each command as a process-group leader, which the E2B adapter's command wrapper already handles.
- **Previews.** bead has no unauthenticated URLs. `box.preview(port)` returns the port's preview URL from `GET /sandboxes/{id}/preview/{port}`. The URL carries the port's capability, so a client needs no `e2b-traffic-access-token` header; treat it as a secret. The server must listen on `127.0.0.1` or `0.0.0.0`.
- **Snapshots** use bead's `/snapshots` API, not E2B's: capture keeps memory and disk, and the source keeps running. `box.snapshot()` returns once the snapshot can be restored on its host; pass its ID as `from` to start a machine from it. `expiresInMs` is `unsupported`: bead keeps a snapshot until it is deleted. `deleteSnapshot` returns `false` for one already gone.
- **Not exposed:** templates (`buildTemplate`), terminals and network policies. `network: "all"` is accepted; any other value is `unsupported`.

bead runs in the EU (Falkenstein, Germany); a US region is planned. Hosts take nightly maintenance from 03:00 to 03:40 UTC.
