import { SandboxError } from "@opencoredev/sandbox-sdk";
import { describe, expect, it } from "vitest";
import { requestedSize } from "../src/allocation.js";
import { cloudProviders } from "../src/attempts.js";
import { reservationResources } from "../src/billed-resources.js";
import { billingRule } from "../src/cost/billing-rules.js";
import { failureOutcome, failureSignal } from "../src/failure.js";
import { computeHourly, estimateCost, pricing } from "../src/pricing.js";
import { missingCredentials } from "../src/providers.js";
import { provisionedAllocation } from "../src/provisioned-allocations.js";
import { accountCaps, accountRefusal } from "../src/realistic/burst.js";
import { providerSetup } from "../src/realistic/setup.js";
import { parseV2 } from "../src/v2-config.js";

describe("Offbox bench registration", () => {
  it("is a cloud provider with the adapter's sizes and one credential", () => {
    expect(cloudProviders).toContain("offbox");
    expect(requestedSize("offbox", "small")).toEqual({ cpu: 1, memoryGiB: 4 });
    expect(requestedSize("offbox", "medium")).toEqual({ cpu: 2, memoryGiB: 8 });
    expect(requestedSize("offbox", "large")).toEqual({ cpu: 4, memoryGiB: 16 });
    expect(provisionedAllocation("offbox", null)).toEqual({ cpu: 2, memoryGiB: 8, diskGiB: 40 });
    expect(missingCredentials("offbox", {})).toEqual(["OFFBOX_TOKEN"]);
    expect(missingCredentials("offbox", { OFFBOX_TOKEN: "t" })).toEqual([]);
  });

  it("prices an hour at the size's published rate, and 4 vCPU / 8 GiB as large", () => {
    const hour = 3_600_000;

    expect(estimateCost("offbox", hour, { cpu: 2, memoryGiB: 8, diskGiB: 40 })).toBeCloseTo(
      0.08,
      9,
    );
    expect(estimateCost("offbox", hour, { cpu: 4, memoryGiB: 16, diskGiB: 40 })).toBeCloseTo(
      0.15,
      9,
    );
    expect(estimateCost("offbox", hour, { cpu: 4, memoryGiB: 8, diskGiB: 40 })).toBeCloseTo(
      0.15,
      9,
    );
  });

  it("runs same-machine on 4 vCPU / 8 GiB and the default on standard, 2/8", () => {
    const setup = providerSetup("offbox");

    expect(setup).toMatchObject({ adapter: "offbox", lifetime: false, pricingKey: "offbox" });
    expect(setup.tracks["same-machine"]).toMatchObject({
      size: { cpu: 4, memoryMb: 8192 },
      provisioned: { cpu: 4, memoryGiB: 8, diskGiB: 40 },
    });
    expect(setup.tracks.default.size).toBeUndefined();
    expect(setup.tracks.default.provisioned).toEqual({ cpu: 2, memoryGiB: 8, diskGiB: 40 });
  });

  it("is an estimate with no per-machine billing", () => {
    expect(billingRule("offbox", null)).toMatchObject({
      pricingKey: "offbox",
      reportedKind: "estimate",
      attribution: "none",
    });
  });

  it("reserves the size it asks for before any guest reports one, not the 8 vCPU fallback", () => {
    const hour = 3_600_000;

    expect(estimateCost("offbox", hour, reservationResources("offbox", null, null))).toBeCloseTo(
      0.08,
    );
    expect(estimateCost("offbox", hour, reservationResources("offbox", null, "large"))).toBeCloseTo(
      0.15,
    );
  });

  it("prices a custom shape at the smallest size that holds it", () => {
    const offbox = pricing.offbox!;

    expect(computeHourly(offbox, { cpu: 2, memoryGiB: 16 })).toBe(0.15);
    expect(computeHourly(offbox, { cpu: 3, memoryGiB: 8 })).toBe(0.15);
    expect(computeHourly(offbox, { cpu: 1, memoryGiB: 8 })).toBe(0.08);
    expect(computeHourly(offbox, { cpu: 16, memoryGiB: 8 })).toBeNull();
  });

  it("takes an exact size, with or without a disk", () => {
    expect(parseV2(["--size", "offbox=4:8192"]).size.offbox).toEqual({ cpu: 4, memoryMb: 8192 });
    expect(parseV2(["--size", "offbox=4:8192:60"]).size.offbox).toEqual({
      cpu: 4,
      memoryMb: 8192,
      diskGb: 60,
    });
  });

  it("skips a round above the Team plan's 10 machines on at once", () => {
    expect(accountCaps.get("offbox")).toMatchObject({ sandboxes: 10 });
    expect(accountRefusal({ provider: "offbox", size: 10, vcpu: 4 })).toBeNull();
    expect(accountRefusal({ provider: "offbox", size: 25, vcpu: 4 })).toMatch(/10 machines/);
  });

  it("reads a create refused for the account's cap as a quota refusal, by its HTTP status", () => {
    const refused = new SandboxError("Offbox API 429: the plan runs 10 machines at once", {
      code: "quota",
      provider: "offbox",
      cause: "HTTP 429",
    });

    const outcome = failureOutcome(refused, (text) => text);

    expect(outcome.cause?.httpStatus).toBe(429);
    expect(failureSignal(outcome)).toBe("quota");
  });
});
