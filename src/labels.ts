// outrun's `runs-on` labels, the one table (outrun/README.md "Jobs: labels, kinds and tiers"; the
// control plane's kinds.ts, `outrun run` and `outrun check` all resolve a job's labels here).
//
// Named by the image and the size, both numbers always (Gabin, 2026-12-04: « aligne tout. Je veux toujours que ça
// soit explicite dans le nom : on met le nombre de vCPU et le nombre de RAM »): the image's OS and version, `-arm` for
// arm64 (GitHub's `ubuntu-24.04-arm`), then `-<N>-vcpu-<M>gb`, what a job sees inside its VM: N vCPU and M GiB of
// memory (the class's MiB over 1,024, a whole number for every size). The tier comes after it all (`-priority`,
// `-flex`). No name without its size and no alias (Gabin, 2026-12-04: « Enlève les alias », « supprime toutes les
// anciennes étiquettes »): the names of before (`outrun`, `outrun-ubuntu-24.04`, `outrun-8cpu`, `outrun-linux-arm64`,
// `outrun-macos`...) are no label of ours, and a job asking for one is not ours. The version is the image's, never
// `latest`: a new Ubuntu or macOS version is a new label, never a silent image change behind an existing one (Ubuntu
// 24.04 on x86_64, infra/base-image, and on arm64, mac/ci.json `linux.image`; macOS 26, mac/ci.json `baseImage`). The
// control plane holds each name to its class (control-plane/src/kinds.ts `CLASS_OF`, kinds.test.ts).
//
// GitHub gives a job to any runner holding all its labels, so a job asks for one outrun label
// alone (beside what GitHub adds by itself for its kind: `self-hosted`, the OS, the architecture),
// and the runner registered for it carries exactly that label: a job naming two of ours, or one of
// ours beside another, is not ours.

/** A runner's OS. */
type LabelOs = "linux" | "macos";
/** A runner's architecture. */
type LabelArch = "x86_64" | "arm64";
/** A service tier, picked by the label's suffix (none: standard). */
type LabelTier = "priority" | "standard" | "flex";

/** One runner, at the standard tier: its label and what it runs. */
export interface LabelRunner {
  readonly name: string;
  readonly os: LabelOs;
  readonly arch: LabelArch;
}

export const RUNNERS = [
  // The standard size, one block of its host: a Linux x86_64 VM of 4 vCPU and 8 GB.
  { name: "outrun-ubuntu-24.04-4-vcpu-8gb", os: "linux", arch: "x86_64" },
  // A Linux x86_64 VM of 8 vCPU and 16 GB, KVM inside: two blocks.
  { name: "outrun-ubuntu-24.04-8-vcpu-16gb", os: "linux", arch: "x86_64" },
  // A Linux arm64 VM of 5 vCPU and 10 GB, two to a Mini (the default macOS size's shape).
  { name: "outrun-ubuntu-24.04-arm-5-vcpu-10gb", os: "linux", arch: "arm64" },
  // A Linux arm64 VM of 10 vCPU and 18 GB taking a whole Mini (the large macOS size's shape).
  { name: "outrun-ubuntu-24.04-arm-10-vcpu-18gb", os: "linux", arch: "arm64" },
  // A macOS arm64 VM of its own on a Mini, 5 vCPU and 10 GB.
  { name: "outrun-macos-26-5-vcpu-10gb", os: "macos", arch: "arm64" },
  // A macOS arm64 VM taking a whole Mini, 10 vCPU and 18 GB.
  { name: "outrun-macos-26-10-vcpu-18gb", os: "macos", arch: "arm64" },
] as const satisfies readonly LabelRunner[];

/**
 * A runner's name: its label at the standard tier. Read by the control plane too (control-plane/src/kinds.ts, private).
 * @public
 */
export type RunnerName = (typeof RUNNERS)[number]["name"];

const TIERS: readonly LabelTier[] = ["standard", "priority", "flex"];

/** A label a job may ask for, resolved. */
export interface OutrunLabel {
  /** The label itself, as the job asked for it and as its runner is registered. */
  readonly label: string;
  /** The runner it asks for (its name: the label at the standard tier). */
  readonly runner: RunnerName;
  readonly tier: LabelTier;
  readonly os: LabelOs;
  readonly arch: LabelArch;
}

// A runner's label at a tier: its own for standard, with the tier after it otherwise.
const tierLabel = (base: string, tier: LabelTier) => (tier === "standard" ? base : `${base}-${tier}`);

/** Every label outrun answers to: each runner's name, at each tier. */
export const LABELS: readonly OutrunLabel[] = RUNNERS.flatMap((runner) =>
  TIERS.map((tier) => ({ label: tierLabel(runner.name, tier), runner: runner.name, tier, os: runner.os, arch: runner.arch })),
);

// The labels GitHub may add to `runs-on` by itself for a runner of this OS and architecture; any
// other asks for another runner. Never `linux` or `x64` with macOS.
const implied = (label: OutrunLabel): readonly string[] =>
  label.os === "macos" ? ["self-hosted"] : ["self-hosted", "linux", label.arch === "arm64" ? "arm64" : "x64"];

/** The outrun label a job's `runs-on` asks for, resolved; undefined when the job is not ours. */
export const outrunLabel = (labels: readonly string[]): OutrunLabel | undefined => {
  const lower = labels.map((label) => label.toLowerCase());
  const own = LABELS.filter((entry) => lower.includes(entry.label));
  if (own.length !== 1) return undefined;
  const entry = own[0]!;
  return lower.every((label) => label === entry.label || implied(entry).includes(label)) ? entry : undefined;
};

/** A label outrun answers to, by its exact name (a stored job's), or undefined. */
export const labelNamed = (label: string): OutrunLabel | undefined => LABELS.find((entry) => entry.label === label);
