import { describe, expect, it } from "vitest";
import { labelNamed, LABELS, outrunLabel, RUNNERS } from "./labels.ts";

describe("outrun's runs-on labels say the image and the size, and no name of before is answered", () => {
  it("names every runner by its image and its size, `-<N>-vcpu-<M>gb`, both numbers always", () => {
    expect(RUNNERS.map((runner) => runner.name)).toEqual([
      "outrun-ubuntu-24.04-4-vcpu-8gb",
      "outrun-ubuntu-24.04-8-vcpu-16gb",
      "outrun-ubuntu-24.04-arm-5-vcpu-10gb",
      "outrun-ubuntu-24.04-arm-10-vcpu-18gb",
      "outrun-macos-26-5-vcpu-10gb",
      "outrun-macos-26-10-vcpu-18gb",
    ]);
    for (const runner of RUNNERS) expect(runner.name).toMatch(/^outrun-(ubuntu-24\.04(-arm)?|macos-26)-\d+-vcpu-\d+gb$/);
    expect(outrunLabel(["outrun-ubuntu-24.04-4-vcpu-8gb"])).toMatchObject({
      runner: "outrun-ubuntu-24.04-4-vcpu-8gb",
      tier: "standard",
      os: "linux",
      arch: "x86_64",
    });
    expect(outrunLabel(["outrun-ubuntu-24.04-8-vcpu-16gb"])).toMatchObject({ runner: "outrun-ubuntu-24.04-8-vcpu-16gb", os: "linux", arch: "x86_64" });
    expect(outrunLabel(["outrun-ubuntu-24.04-arm-5-vcpu-10gb"])).toMatchObject({ runner: "outrun-ubuntu-24.04-arm-5-vcpu-10gb", os: "linux", arch: "arm64" });
    expect(outrunLabel(["outrun-macos-26-5-vcpu-10gb"])).toMatchObject({ runner: "outrun-macos-26-5-vcpu-10gb", os: "macos", arch: "arm64" });
    // No bare `-N-vcpu` and no retired 4 GB/vCPU x64 sizes (removed 2026-12-08).
    expect(outrunLabel(["outrun-ubuntu-24.04-4-vcpu"])).toBeUndefined();
    expect(outrunLabel(["outrun-macos-26-10-vcpu"])).toBeUndefined();
    expect(outrunLabel(["outrun-ubuntu-24.04-4-vcpu-16gb"])).toBeUndefined();
    expect(outrunLabel(["outrun-ubuntu-24.04-8-vcpu-32gb"])).toBeUndefined();
  });

  it("answers no name of before its sizes were in its names, at any tier (Gabin, 2026-12-04: no alias)", () => {
    for (const before of [
      "outrun",
      "outrun-ubuntu-24.04",
      "outrun-8cpu",
      "outrun-ubuntu-24.04-8",
      "outrun-linux-arm64",
      "outrun-ubuntu-24.04-arm",
      "outrun-macos",
      "outrun-macos-26",
      "outrun-macos-26-10",
    ])
      for (const suffix of ["", "-priority", "-flex"]) {
        expect(outrunLabel([`${before}${suffix}`])).toBeUndefined();
        expect(outrunLabel(["self-hosted", `${before}${suffix}`])).toBeUndefined();
        expect(labelNamed(`${before}${suffix}`)).toBeUndefined();
      }
  });

  it("takes the tier from the suffix after the size", () => {
    expect(outrunLabel(["outrun-ubuntu-24.04-arm-5-vcpu-10gb-priority"])).toMatchObject({ runner: "outrun-ubuntu-24.04-arm-5-vcpu-10gb", tier: "priority" });
    expect(outrunLabel(["outrun-ubuntu-24.04-8-vcpu-16gb-flex"])).toMatchObject({ runner: "outrun-ubuntu-24.04-8-vcpu-16gb", tier: "flex" });
    expect(outrunLabel(["outrun-macos-26-5-vcpu-10gb-low"])).toBeUndefined();
  });

  it("is not ours with two outrun labels or a foreign one", () => {
    expect(outrunLabel(["outrun-ubuntu-24.04-4-vcpu-8gb", "outrun-ubuntu-24.04-8-vcpu-16gb"])).toBeUndefined();
    expect(outrunLabel(["outrun-macos-26-5-vcpu-10gb", "outrun-macos-26-10-vcpu-18gb"])).toBeUndefined();
    expect(outrunLabel(["outrun-ubuntu-24.04-4-vcpu-8gb", "gpu"])).toBeUndefined();
    expect(outrunLabel(["ubuntu-24.04"])).toBeUndefined();
    expect(outrunLabel(["self-hosted", "Linux", "ARM64", "outrun-ubuntu-24.04-arm-5-vcpu-10gb"])?.label).toBe("outrun-ubuntu-24.04-arm-5-vcpu-10gb");
    expect(outrunLabel(["self-hosted", "x64", "outrun-ubuntu-24.04-arm-5-vcpu-10gb"])).toBeUndefined();
    expect(outrunLabel(["self-hosted", "linux", "outrun-macos-26-5-vcpu-10gb"])).toBeUndefined();
  });

  it("lists every runner at the three tiers, each label once", () => {
    expect(LABELS).toHaveLength(RUNNERS.length * 3);
    expect(new Set(LABELS.map((label) => label.label)).size).toBe(LABELS.length);
    expect(labelNamed("outrun-macos-26-5-vcpu-10gb-flex")).toMatchObject({ runner: "outrun-macos-26-5-vcpu-10gb", tier: "flex" });
    expect(labelNamed("Outrun")).toBeUndefined();
  });
});
