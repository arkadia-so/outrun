// Shadow eBPF tracer integration & read-set divergence audit (P4 of Outrun CI Engine Endgame).
//
// When `outrun-trace` (outrun/spikes/tracer, eBPF CO-RE on Linux) is installed on a runner VM:
// 1. `outrun executor run` starts `outrun-trace daemon` in shadow mode around missed Vitest batches,
//    injecting a lightweight Vitest setup file that opens `/.outrun-unit/<repo-relative-test-file>`
//    so every kernel open/stat/ENOENT/connect syscall is attributed to its exact test file.
// 2. After the batch finishes, `reads.jsonl` is parsed via `parseObserved` + `readSetOf`:
//    - `auditObservation` compares observed repo reads against declared/static inputs to flag any
//      undeclared read (divergence) or network access, without ever breaking the test run.
//    - Complete `ReadSet`s are persisted via `saveReadSets` so subsequent runs unlock narrow traced
//      keys (`tracedKey`) automatically.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import { Effect } from "effect";
import { FileFailed } from "./errors.ts";
import { type Exec, exec, type Exited } from "./exec.ts";
import type { ReadSet, Unit } from "./keys.ts";
import { type Observation, parseObserved, readSetOf } from "./sources/observed.ts";

const EPHEMERAL_PREFIXES = [".git/", "node_modules/", ".turbo/", ".cache/", ".state/"] as const;
const isEphemeral = (rel: string) => EPHEMERAL_PREFIXES.some((p) => rel.startsWith(p) || rel.includes(`/${p}`)) || rel === ".git" || rel === "node_modules";

export interface TraceAuditFinding {
  readonly unit: string;
  readonly complete: boolean;
  readonly usedNetwork: boolean;
  /** Repo-relative files opened at runtime that were NOT covered by the unit's static/guarded inputs. */
  readonly undeclaredReads: readonly string[];
  /** Number of static inputs that were never read at runtime (potential key narrowing gain). */
  readonly overdeclaredCount: number;
  readonly observedReadCount: number;
}

/**
 * Pure: compares an eBPF `Observation` against the set of repo-relative paths already covered by
 * `unit`'s static closure (plus any suite/global/escape-guarded inputs).
 */
export const auditObservation = (unit: Pick<Unit, "id" | "inputs">, obs: Observation, coveredInputs: ReadonlySet<string>): TraceAuditFinding => {
  const observedRepoReads = obs.reads.filter((r) => !r.endsWith("/") && !isEphemeral(r));
  const undeclaredReads = observedRepoReads.filter((r) => r !== unit.id && !coveredInputs.has(r)).sort();
  const observedSet = new Set(observedRepoReads);
  const overdeclaredCount = unit.inputs.filter((p) => p !== unit.id && !observedSet.has(p)).length;
  return {
    unit: unit.id,
    complete: obs.complete,
    usedNetwork: obs.net.length > 0,
    undeclaredReads,
    overdeclaredCount,
    observedReadCount: observedRepoReads.length,
  };
};

/**
 * Pure: extracts persistable `ReadSet`s (weak key -> ReadSet) and audit findings from `reads.jsonl`
 * for the given units. Incomplete traces (`complete === false`) produce an audit finding but are
 * NEVER persisted as a `ReadSet` (preventing false-green keys).
 */
export const processTraceOutput = (
  readsJsonl: string,
  repo: string,
  units: readonly { readonly unit: Unit; readonly covered: ReadonlySet<string> }[],
): { readonly readSets: Map<string, ReadSet>; readonly audits: TraceAuditFinding[] } => {
  const observed = parseObserved(readsJsonl, repo);
  const readSets = new Map<string, ReadSet>();
  const audits: TraceAuditFinding[] = [];
  for (const { unit, covered } of units) {
    const obs = observed.get(unit.id);
    if (!obs) continue;
    audits.push(auditObservation(unit, obs, covered));
    const rs = readSetOf(obs, "presence");
    if (rs) readSets.set(unit.weak, rs);
  }
  return { readSets, audits };
};

/**
 * Generates a Vitest `setupFiles` module that opens `/.outrun-unit/<repo-relative-test-file>` before
 * each test file runs, allowing `outrun-trace` eBPF hooks to attribute syscalls per test file inside
 * a batched Vitest worker process. Uses only Node built-ins so it loads cleanly from `scratch` outside
 * the repo's `node_modules`.
 */
export const writeVitestUnitMarkerSetup = (scratch: string, repoRoot: string): string => {
  const file = join(scratch, "outrun-unit-marker.mjs");
  const script = `import { accessSync, realpathSync } from "node:fs";
import { relative, sep } from "node:path";
const repo = ${JSON.stringify(repoRoot)};
const repoReal = (() => { try { return realpathSync(repo); } catch { return repo; } })();
const mark = (p) => {
  if (!p) return;
  let rel = relative(repo, p).split(sep).join("/");
  if (!rel || rel.startsWith("..")) {
    let realP = p;
    try { realP = realpathSync(p); } catch {}
    rel = relative(repoReal, realP).split(sep).join("/");
  }
  if (!rel || rel.startsWith("..")) return;
  try { accessSync("/.outrun-unit/" + rel); } catch {}
};
mark(globalThis.__vitest_worker__?.filepath);
`;
  writeFileSync(file, script);
  return file;
};

/**
 * Generates a lightweight Vitest reporter (`--reporter=<path>`) whose `onInit` hook prepends
 * `writeVitestUnitMarkerSetup` onto every project's `setupFiles` without clobbering existing
 * `setupFiles` or touching `--config` (Vitest CLI disables `--setupFiles`).
 */
export const writeVitestUnitMarkerReporter = (scratch: string, repoRoot: string): string => {
  const setupFile = writeVitestUnitMarkerSetup(scratch, repoRoot);
  const reporterFile = join(scratch, "outrun-unit-marker-reporter.mjs");
  const script = `const setupFile = ${JSON.stringify(setupFile)};
const scratch = ${JSON.stringify(scratch)};
const inject = (cfg) => {
  if (!cfg || typeof cfg !== "object") return;
  const cur = Array.isArray(cfg.setupFiles) ? cfg.setupFiles : typeof cfg.setupFiles === "string" ? [cfg.setupFiles] : [];
  if (!cur.includes(setupFile)) cfg.setupFiles = [setupFile, ...cur];
};
const allowFs = (vite) => {
  const allow = vite?.config?.server?.fs?.allow;
  if (Array.isArray(allow) && !allow.includes(scratch)) allow.push(scratch);
};
export default class OutrunUnitMarkerReporter {
  onInit(ctx) {
    if (Array.isArray(ctx?.projects)) {
      for (const p of ctx.projects) {
        inject(p?.config);
        inject(p?._serializedConfig);
        allowFs(p?.vite);
      }
    }
    inject(ctx?.config);
    allowFs(ctx?.vite);
  }
}
`;
  writeFileSync(reporterFile, script);
  return reporterFile;
};

/** Locates `outrun-trace` on Linux when installed in the VM image or on PATH. */
export const detectTracerBin = (platform: NodeJS.Platform = process.platform): string | undefined => {
  if (platform !== "linux") return undefined;
  if (existsSync("/usr/local/bin/outrun-trace")) return "/usr/local/bin/outrun-trace";
  return Bun.which("outrun-trace") ?? undefined;
};

const waitForFile = async (path: string, timeoutMs: number): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return true;
    await Bun.sleep(25);
  }
  return existsSync(path);
};

/**
 * Runs a command under `outrun-trace` in shadow mode:
 * - Starts `outrun-trace daemon --dir <traceDir>` (waiting up to 3 s for `ctl.sock` readiness).
 * - Runs `outrun-trace run --dir <traceDir> --unit <unitLabel> -- <job.argv...>`.
 * - Stops the daemon and reads `<traceDir>/reads.jsonl`.
 * - If the daemon fails to start (e.g., missing CAP_BPF / unprivileged container), falls back
 *   transparently to direct `exec(job)` with `readsJsonl: undefined` so shadow tracing never breaks CI.
 */
export const runWithShadowTrace = (
  tracerBin: string,
  unitLabel: string,
  job: Exec,
  scratch: string,
): Effect.Effect<{ readonly exit: Exited; readonly readsJsonl?: string }, ReturnType<typeof exec> extends Effect.Effect<unknown, infer E> ? E : never> =>
  Effect.gen(function* () {
    const traceDir = join(scratch, "trace");
    const sockFile = join(traceDir, "ctl.sock");
    const readyFile = join(traceDir, "ready");
    const readsFile = join(traceDir, "reads.jsonl");
    const pidFile = join(traceDir, "daemon.pid");

    const started = yield* Effect.tryPromise({
      try: async () => {
        mkdirSync(traceDir, { recursive: true });
        const daemon = spawn(tracerBin, ["daemon", "--dir", traceDir], {
          cwd: job.cwd,
          env: job.env as NodeJS.ProcessEnv,
          stdio: "ignore",
          detached: true,
        });
        let exitedEarly = false;
        daemon.once("exit", () => {
          exitedEarly = true;
        });
        daemon.once("error", () => {
          exitedEarly = true;
        });
        // `outrun-trace daemon` binds `ctl.sock` once eBPF probes are attached (~40 ms);
        // `ready` / `daemon.pid` are also accepted for stub tracers.
        const deadline = Date.now() + 3_000;
        while (Date.now() < deadline && !exitedEarly) {
          if (existsSync(sockFile) || existsSync(readyFile) || existsSync(pidFile)) return daemon;
          await Bun.sleep(25);
        }
        try {
          daemon.kill("SIGTERM");
        } catch {
          // Already exited.
        }
        return null;
      },
      catch: (cause) => new FileFailed({ message: `outrun-trace daemon: ${String(cause)}` }),
    }).pipe(Effect.catchTag("FileFailed", () => Effect.succeed(null)));

    if (!started) {
      const exit = yield* exec(job);
      return { exit };
    }

    const wrapped: Exec = {
      ...job,
      argv: [tracerBin, "run", "--dir", traceDir, "--unit", unitLabel, "--", ...job.argv],
    };
    const exit = yield* exec(wrapped).pipe(
      Effect.ensuring(
        Effect.tryPromise({
          try: async () => {
            const stop = spawn(tracerBin, ["stop", "--dir", traceDir], { stdio: "ignore" });
            await new Promise<void>((resolve) => {
              const t = setTimeout(() => {
                try {
                  stop.kill("SIGKILL");
                  started.kill("SIGKILL");
                } catch {
                  // Ignore.
                }
                resolve();
              }, 5_000);
              const finish = () => {
                clearTimeout(t);
                resolve();
              };
              stop.once("exit", finish);
              stop.once("error", finish);
            });
            await waitForFile(readsFile, 1_000);
          },
          catch: () => new FileFailed({ message: "outrun-trace stop failed" }),
        }).pipe(Effect.catchTag("FileFailed", () => Effect.void)),
      ),
    );

    const readsJsonl = existsSync(readsFile) ? readFileSync(readsFile, "utf8") : undefined;
    return readsJsonl !== undefined ? { exit, readsJsonl } : { exit };
  });

/** Formats a compact single-line shadow-audit summary for stderr when undeclared reads or network use occur. */
export const formatAuditLine = (suiteName: string, audits: readonly TraceAuditFinding[]): string | undefined => {
  const diverged = audits.filter((a) => a.undeclaredReads.length > 0);
  const netUnits = audits.filter((a) => a.usedNetwork);
  if (diverged.length === 0 && netUnits.length === 0) return undefined;
  const parts: string[] = [];
  if (diverged.length > 0) {
    const sample = diverged
      .slice(0, 3)
      .map((d) => `${posix.basename(d.unit)}:+${d.undeclaredReads.slice(0, 2).join(",")}`)
      .join(" ");
    parts.push(`${diverged.length} unit(s) with undeclared reads (${sample})`);
  }
  if (netUnits.length > 0) parts.push(`${netUnits.length} unit(s) used network`);
  return `outrun trace-audit [${suiteName}]: ${parts.join("; ")}`;
};
