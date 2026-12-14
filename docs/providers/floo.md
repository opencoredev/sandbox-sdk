# Floo provider

Install `floo-sandbox` 0.4.0 or a later 0.4 release, then import `floo` from
`@opencoredev/sandbox-sdk/floo`. The adapter keeps Floo's official JavaScript
SDK as an optional peer and loads it on its first remote operation.
`box.native` is typed as the SDK's `Sandbox`. Set `FLOO_KEY` (or
`FLOO_API_KEY`), or pass `apiKey`; a person's key also needs `FLOO_ORG_ID` or
`orgId` to pick the organization. Sandboxes are on Floo's Pro plan and up.

```ts
import { createSandbox } from "@opencoredev/sandbox-sdk";
import { floo } from "@opencoredev/sandbox-sdk/floo";

await using box = await createSandbox(floo(), {
  key: "user:123",
  ports: [3000],
  size: "small",
  network: { allow: ["registry.npmjs.org"] },
  timeoutMs: 30 * 60_000,
});
await box.files.write("hello.txt", "hello\n");
console.log((await box.run("cat hello.txt")).stdout);
```

A Floo sandbox is a workspace of files plus a Firecracker micro-VM that
attaches only while a command runs: file calls are answered from the
workspace with no machine, and compute bills per second only while a machine
is attached. `floo-sandbox` takes the names of Modal's JavaScript SDK, so
this adapter shares the Modal adapter's core (`src/providers/modal`) through
an identity parameter (name, label, capabilities, presets, ceilings) and a
translation slice in `src/providers/floo/index.ts`. The differences the slice
handles: Floo's create takes no `tags`, `workdir`, `idleTimeoutMs`,
`regions` or `runtime` and refuses unknown options by name, so tags are set
with `setTags` after create (terminating the sandbox if that or the
`/workspace` file call fails), empty outbound allow lists become
`blockNetwork`, and there is no `sandboxes.fromName`, so a keyed sandbox is
found by listing its App and matching the `sandbox-sdk-key` tag's hash to
the sandbox name. There is no `images.delete`, so snapshot deletion is not
a capability, and no image build with an ID to return, so templates are not
either; `image` picks the registry base instead.

Every sandbox lives in one Floo App, `sandbox-sdk` by default, created on
first use. `createApp` can pick another App for an unkeyed create;
`list()` scans `app` plus every App the provider has created into or
prepared, so a new process calls `prepareApp(name)` for each App it must
see, and `listPending(labels)` works as it does for Modal.

Keys map to `sdk-` plus 56 hex characters of SHA-256, unique inside the
App, so `keyMode` is `"exact"`. Labels become Floo tags; the adapter keeps
Modal's ten-tag and 1024-byte budget, reserving `sandbox-sdk`,
`sandbox-sdk-created`, `sandbox-sdk-key` for keyed sandboxes, and room for
`sandbox-sdk-destroying`. Listing filters by tags and returns only
sandboxes that have not finished.

Sizes are Floo's three tiers: `small` 1 vCPU/512 MiB, `medium` 2/2048,
`large` 4/4096, each with its own disk (4, 8 and 16 GiB). An exact size
sets request and limit together and gets the smallest tier that holds
both; past large, or with `diskGb`, creation fails with `unsupported`
before any request. Without `size`, Floo's default is the small tier.

`network: "none"` sends `blockNetwork`. Allow lists split into domains
(with `*.` wildcards) and IPv4/IPv6 addresses or CIDRs. Ports become
encrypted tunnels declared at creation, and `preview()` rejects undeclared
ports without a tunnel lookup; preview URLs are public, and a request
reaches the port only while a process keeps the machine attached.
Sandboxes run in US East; there is no region option. `timeoutMs` rounds up
to whole seconds, is capped at 24 hours, and defaults to 5 minutes.
`idleTimeoutMs` fails with `unsupported` before any request: the machine
stops by itself once commands stop.

Commands, files, snapshots and destroy behave as the Modal adapter's do,
over `floo-sandbox` calls of the same names. Snapshots are
`snapshotFilesystem()` images kept 30 days by default; `expiresInMs: 0`
keeps one as long as its host has room, which is not forever. One file
read or write carries 8 MiB at most, and the workspace holds 64 MiB of
file content per sandbox. There is no pause or terminal through this API;
persistent sandboxes, volumes, secrets and memory snapshots are on
`box.native`.

The offline tests in `tests/floo.test.ts` drive the adapter against a fake
`floo-sandbox` client and check the parameter translation, tag-based key
lookup, and pre-request rejections. `tests/floo.live.test.ts` registers
the full conformance suite and skips it without `FLOO_KEY` or
`FLOO_API_KEY`; with credentials it creates billable sandboxes. It has not
been run against a live Floo account yet: name uniqueness inside an App,
empty-allowlist translation, and the size-tier mapping are modeled on
Floo's published SDK types and sandbox docs and need a live key to verify.
