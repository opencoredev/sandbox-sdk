# bead provider

[bead](https://bead.run) runs Firecracker microVMs behind an E2B-compatible API. No package besides `@opencoredev/sandbox-sdk` is needed: the adapter is the E2B adapter pointed at bead, plus bead's own routes for sizes, previews and snapshots. Set `BEAD_API_KEY`, or pass `apiKey` to the factory:

```ts
import { createSandbox } from "@opencoredev/sandbox-sdk";
import { bead } from "@opencoredev/sandbox-sdk/bead";

await using box = await createSandbox(bead(), { size: "medium" });
console.log((await box.run("echo hello")).stdout);
```

`bead({ apiKey?, domain?, template?, requestTimeoutMs? })` always sends its control-plane requests to `https://api.<domain>` (`domain` defaults to `bead.run`) and envd requests to the `domain` each create or connect answer names. Its key comes only from `apiKey` or `BEAD_API_KEY`, checked when the factory is constructed; no `E2B_*` variable is read. `box.native` is the E2B adapter's `NativeApi`. The `e2b` package clients that `box.native.sdk()` and `provider.api.sdk()` build get bead's settings with debug off, and both refuse with `invalid_argument` while `E2B_SANDBOX_URL` is set, because the package would send bead's tokens and traffic there.

- **Sizes.** bead sets CPU and memory per machine, sent as E2B's `cpuCount`. `small` is 2 vCPU / 4 GiB (also bead's default when `size` is omitted), `medium` 4 / 8 GiB and `large` 8 / 16 GiB. A custom `{ cpu, memoryMb, diskGb? }` must be one of bead's sizes: 1/2048, 2/4096, 4/8192, 8/16384 or 16/32768, with disk 20, 40, 40, 80 or 160 GB; anything else is `unsupported`. A machine created from a snapshot keeps the snapshot's size, so a `size` that differs from it is refused by bead.
- **Commands, files, pause/resume, keys, labels, lifetimes** behave as in the [E2B provider](e2b.md).
- **Previews.** bead has no unauthenticated URLs. `box.preview(port)` returns the port's preview URL from `GET /sandboxes/{id}/preview/{port}`. The URL carries the port's capability, so a client needs no `e2b-traffic-access-token` header; treat it as a secret. The server must listen on `127.0.0.1` or `0.0.0.0`.
- **Snapshots** use bead's `/snapshots` API, not E2B's: capture keeps memory and disk, and the source keeps running. `box.snapshot()` returns once the snapshot can be restored on its host; pass its ID as `from` to start a machine from it. A capture that `box.snapshot()` can't confirm is deleted before the error is thrown, so a retry leaves no extra snapshot; if that delete fails too, the error is `outcome_unknown` and names the snapshot. `expiresInMs` is `unsupported`: bead keeps a snapshot until it is deleted. `deleteSnapshot` returns `false` for one already gone.
- **Not exposed:** templates (`buildTemplate`), terminals and network policies. `network: "all"` is accepted; any other value is `unsupported`.

bead runs in the EU (Falkenstein, Germany); a US region is planned.
