import { afterEach, describe, expect, it, vi } from "vitest";
import { cathedral } from "@opencoredev/sandbox-sdk/cathedral";
import { requestedSize } from "../src/allocation.js";
import { cloudProviders } from "../src/attempts.js";
import { collectProvider, type Transport } from "../src/billing/providers.js";
import { fingerprintOf } from "../src/connections.js";
import { billingRule } from "../src/cost/billing-rules.js";
import { lookupSandbox } from "../src/existence.js";
import { lifetimeOptions } from "../src/lifetime.js";
import { estimateCost, priceAtSize } from "../src/pricing.js";
import { missingCredentials, providerNames, templateOptions } from "../src/providers.js";
import { provisionedAllocation } from "../src/provisioned-allocations.js";
import { providerSetup } from "../src/realistic/setup.js";
import { bound } from "./native-fakes.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const key = "ctk_test_key_0123456789";

function provider() {
  vi.stubEnv("CATHEDRAL_API_KEY", key);
  vi.stubEnv("CATHEDRAL_API_URL", undefined);

  return bound(cathedral());
}

describe("Cathedral bench registration", () => {
  it("is a cloud provider with CATHEDRAL_API_KEY, template option, and sealed-4x8 default", () => {
    expect(cloudProviders).toContain("cathedral");
    expect(providerNames).toContain("cathedral");
    expect(missingCredentials("cathedral", {})).toEqual(["CATHEDRAL_API_KEY"]);
    expect(missingCredentials("cathedral", { CATHEDRAL_API_KEY: key })).toEqual([]);
    expect(templateOptions("cathedral", "sealed-4x8")).toEqual({ template: "sealed-4x8" });
    expect(requestedSize("cathedral", "small")).toEqual({ cpu: 2, memoryGiB: 4 });
    expect(requestedSize("cathedral", "medium")).toEqual({ cpu: 4, memoryGiB: 8 });
    expect(requestedSize("cathedral", "large")).toEqual({ cpu: 8, memoryGiB: 16 });
    expect(provisionedAllocation("cathedral", null)).toEqual({ cpu: 4, memoryGiB: 8, diskGiB: 50 });
    expect(provisionedAllocation("cathedral", "sealed-2x4")).toEqual({
      cpu: 2,
      memoryGiB: 4,
      diskGiB: 50,
    });
  });

  it("supports factory lifetime up to 24 hours", () => {
    expect(lifetimeOptions("cathedral", { "lifetime-ms": { cathedral: 600_000 } })).toEqual({
      timeoutMs: 600_000,
    });
    expect(() =>
      lifetimeOptions("cathedral", { "lifetime-ms": { cathedral: 25 * 3_600_000 } }),
    ).toThrow(/24 hours/);
  });

  it("configures same-machine and default tracks at 4 vCPU / 8 GiB / 50 GiB", () => {
    const setup = providerSetup("cathedral");

    expect(setup).toMatchObject({ adapter: "cathedral", lifetime: true, pricingKey: "cathedral" });
    expect(setup.tracks["same-machine"]).toMatchObject({
      size: { cpu: 4, memoryMb: 8192 },
      provisioned: { cpu: 4, memoryGiB: 8, diskGiB: 50 },
    });
    expect(setup.tracks.default).toMatchObject({
      vcpu: 4,
      provisioned: { cpu: 4, memoryGiB: 8, diskGiB: 50 },
    });
  });
});

describe("Cathedral pricing and billing", () => {
  it("prices sealed-4x8 at $0.02/hr and sealed-2x4 at $0.01/hr with 50 GiB included disk", () => {
    expect(estimateCost("cathedral", 3_600_000, { cpu: 4, memoryGiB: 8, diskGiB: 50 })).toBeCloseTo(
      0.02,
      12,
    );
    expect(estimateCost("cathedral", 3_600_000, { cpu: 2, memoryGiB: 4, diskGiB: 50 })).toBeCloseTo(
      0.01,
      12,
    );
    expect(priceAtSize("cathedral", { cpu: 4, memoryGiB: 8 })).toBeCloseTo(0.02, 12);
    expect(priceAtSize("cathedral", { cpu: 3, memoryGiB: 6 })).toBeNull();
  });

  it("has a metered per-sandbox billing rule", () => {
    expect(billingRule("cathedral", null)).toMatchObject({
      pricingKey: "cathedral",
      reportedKind: "metered",
      attribution: "per-sandbox",
      storage: { kind: "known", value: "included" },
      incrementSeconds: { kind: "known", value: 1 },
    });
  });

  it("collects per-sandbox usage from GET /v1/sandboxes/{id}/usage", async () => {
    const transport: Transport = async (url, headers) => {
      expect(headers.Authorization).toBe(`Bearer ${key}`);
      expect(url).toBe("https://cathedral.computer/v1/sandboxes/sbx-1/usage");

      return { running_seconds: "18.04", cost_usd: "0.000100", estimated: false, state: "deleted" };
    };

    const result = await collectProvider(
      "cathedral",
      [
        {
          provider: "cathedral",
          id: "sbx-1",
          scenarios: new Set(["command"]),
          startedAt: "2026-12-25T00:00:00.000Z",
          finishedAt: "2026-12-25T00:01:00.000Z",
          confirmedStopAt: "2026-12-25T00:01:00.000Z",
          app: null,
        },
      ],
      { CATHEDRAL_API_KEY: key },
      transport,
      false,
      0,
    );

    expect(result.sandboxes[0]?.cost).toMatchObject({
      kind: "metered",
      usd: 0.0001,
      complete: true,
      confidence: "high",
    });
  });
});

describe("Cathedral connection and lookup", () => {
  it("fingerprints distinct keys and hosts separately", async () => {
    const run = await fingerprintOf(provider());
    const otherKey = await fingerprintOf(bound(cathedral(), { apiKey: "ctk_other_key_987654321" }));

    const otherHost = await fingerprintOf(
      bound(cathedral(), { baseUrl: "https://other.cathedral.test" }),
    );

    expect(run).toMatch(/^[0-9a-f]{16}$/);
    expect(otherKey).not.toBe(run);
    expect(otherHost).not.toBe(run);
  });

  it("performs read-only GET lookup and treats sandbox_not_found 404 as absent", async () => {
    const p = provider();
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      Response.json({ id: "sbx-1", state: "running" }),
    );
    expect(await lookupSandbox(p, "sbx-1", 5000)).toMatchObject({
      result: "present",
      nativeState: "running",
    });

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      Response.json(
        { error: "sandbox_not_found", detail: { error: "sandbox_not_found" } },
        { status: 404 },
      ),
    );
    expect(await lookupSandbox(p, "sbx-missing", 5000)).toMatchObject({
      result: "not-found",
    });
  });
});
