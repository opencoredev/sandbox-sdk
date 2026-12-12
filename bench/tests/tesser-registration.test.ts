import { describe, expect, it } from "vitest";
import { requestedSize } from "../src/allocation.js";
import { reservationResources } from "../src/billed-resources.js";
import { cloudProviders } from "../src/attempts.js";
import { billingRule } from "../src/cost/billing-rules.js";
import { estimateCost } from "../src/pricing.js";
import { missingCredentials } from "../src/providers.js";
import { provisionedAllocation } from "../src/provisioned-allocations.js";
import { providerSetup } from "../src/realistic/setup.js";
import { parseV2 } from "../src/v2-config.js";

describe("tesser bench registration", () => {
  it("is a cloud provider with the adapter's sizes and two credentials", () => {
    expect(cloudProviders).toContain("tesser");
    expect(requestedSize("tesser", "small")).toEqual({ cpu: 1, memoryGiB: 4 });
    expect(requestedSize("tesser", "medium")).toEqual({ cpu: 2, memoryGiB: 8 });
    expect(requestedSize("tesser", "large")).toEqual({ cpu: 4, memoryGiB: 16 });
    expect(provisionedAllocation("tesser", null)).toEqual({ cpu: 2, memoryGiB: 8, diskGiB: 40 });
    expect(missingCredentials("tesser", {})).toEqual(["TESSER_TOKEN", "TESSER_ORG"]);
    expect(missingCredentials("tesser", { TESSER_TOKEN: "t", TESSER_ORG: "o" })).toEqual([]);
  });

  it("prices an hour at the size's published rate", () => {
    expect(estimateCost("tesser", 3_600_000, { cpu: 2, memoryGiB: 8, diskGiB: 40 })).toBeCloseTo(
      0.08,
      9,
    );
    expect(estimateCost("tesser", 3_600_000, { cpu: 4, memoryGiB: 16, diskGiB: 40 })).toBeCloseTo(
      0.15,
      9,
    );
  });

  it("runs same-machine on large, 4/16, and the default on standard, 2/8", () => {
    const setup = providerSetup("tesser");

    expect(setup).toMatchObject({ adapter: "tesser", lifetime: false, pricingKey: "tesser" });
    expect(setup.tracks["same-machine"]).toMatchObject({ size: { cpu: 4, memoryMb: 16_384 } });
    expect(setup.tracks.default.size).toBeUndefined();
  });

  it("is an estimate with no per-box billing", () => {
    expect(billingRule("tesser", null)).toMatchObject({
      pricingKey: "tesser",
      reportedKind: "estimate",
      attribution: "none",
    });
  });

  it("reserves the size it asks for before any guest reports one, not the 8 vCPU fallback", () => {
    const hour = 3_600_000;

    expect(estimateCost("tesser", hour, reservationResources("tesser", null, null))).toBeCloseTo(
      0.08,
    );
    expect(estimateCost("tesser", hour, reservationResources("tesser", null, "large"))).toBeCloseTo(
      0.15,
    );
  });

  it("refuses a disk size before the run", () => {
    expect(() => parseV2(["--size", "tesser=4:16384:20"])).toThrow(/no disk size option/);
    expect(parseV2(["--size", "tesser=4:16384"]).size.tesser).toEqual({ cpu: 4, memoryMb: 16384 });
  });
});
