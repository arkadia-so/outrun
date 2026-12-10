import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { computeUnits, type ReadSet } from "./keys.ts";
import { ImportGraph, scanSource } from "./sources/imports.ts";
import {
  auditObservation,
  detectTracerBin,
  formatAuditLine,
  processTraceOutput,
  runWithShadowTrace,
  writeVitestUnitMarkerReporter,
  writeVitestUnitMarkerSetup,
} from "./trace-audit.ts";

const temps: string[] = [];
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), "outrun-trace-audit-"));
  temps.push(d);
  return d;
};

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe("trace-audit (shadow eBPF read-set audit & narrowing)", () => {
  it("detects planted undeclared reads, flags network use, and ignores ephemeral paths", () => {
    const finding = auditObservation(
      { id: "pkg/src/a.test.ts", inputs: ["pkg/src/a.test.ts", "pkg/src/a.ts", "pkg/src/unused.ts"] },
      {
        unit: "pkg/src/a.test.ts",
        reads: ["pkg/src/a.test.ts", "pkg/src/a.ts", "pkg/src/secret-fixture.json", ".git/HEAD", "node_modules/vitest/index.js"],
        statOnly: [],
        missing: [],
        complete: true,
        env: [],
        exec: [],
        net: ["1.1.1.1:443"],
      },
      new Set(["pkg/src/a.test.ts", "pkg/src/a.ts", "pkg/src/unused.ts"]),
    );

    expect(finding.undeclaredReads).toEqual(["pkg/src/secret-fixture.json"]);
    expect(finding.overdeclaredCount).toBe(1);
    expect(finding.usedNetwork).toBe(true);
    expect(finding.complete).toBe(true);
    expect(formatAuditLine("@test/pkg", [finding])).toContain("a.test.ts:+pkg/src/secret-fixture.json");
    expect(formatAuditLine("@test/pkg", [finding])).toContain("1 unit(s) used network");
  });

  it("refuses to persist incomplete traces and narrows tracedKey on complete traces (fault-injection proof)", () => {
    const blobs = new Map<string, string>([
      ["package.json", "b0"],
      ["bun.lock", "lock1"],
      ["pkg/package.json", "p0"],
      ["pkg/src/a.test.ts", "t0"],
      ["pkg/src/a.ts", "a0"],
      ["pkg/src/b.ts", "b0"],
    ]);
    const files: Record<string, string> = {
      "package.json": JSON.stringify({ workspaces: ["pkg"] }),
      "pkg/package.json": JSON.stringify({ name: "@t/pkg" }),
      "pkg/src/a.test.ts": 'import { a } from "./a.ts";\nimport { b } from "./b.ts";\nconsole.log(a, b);',
      "pkg/src/a.ts": "export const a = 1;",
      "pkg/src/b.ts": "export const b = 2;",
    };
    const graph = new ImportGraph(
      blobs,
      (p) => scanSource(files[p] ?? "", p),
      (p) => files[p],
    );
    const config = {
      inputs: ["bun.lock"],
      suites: [{ name: "@t/pkg", adapter: "vitest" as const, dir: "pkg", tests: ["**/*.test.ts"], run: ["vitest"] }],
      commands: [],
    };
    const [unit] = computeUnits({ config, blobs, graph, readSets: new Map(), toolchain: { vitest: "bun-1" }, env: {} });
    expect(unit).toBeDefined();

    // 1. Incomplete trace (ring overflow) -> audited, NOT persisted into ReadSets.
    const incompleteJsonl = JSON.stringify({
      unit: "/repo/pkg/src/a.test.ts",
      reads: ["/repo/pkg/src/a.test.ts", "/repo/pkg/src/a.ts"],
      stat_only: [],
      missing: [],
      complete: false,
      env: [],
      exec: [],
      net: [],
    });
    const incomplete = processTraceOutput(incompleteJsonl, "/repo", [{ unit: unit!, covered: new Set(unit!.inputs) }]);
    expect(incomplete.readSets.size).toBe(0);
    expect(incomplete.audits[0]?.complete).toBe(false);

    // 2. Complete trace reading ONLY a.ts (not b.ts) -> persisted ReadSet narrows tracedKey.
    const completeJsonl = JSON.stringify({
      unit: "/repo/pkg/src/a.test.ts",
      reads: ["/repo/pkg/src/a.test.ts", "/repo/pkg/src/a.ts"],
      stat_only: [],
      missing: [],
      complete: true,
      env: [],
      exec: [],
      net: [],
    });
    const complete = processTraceOutput(completeJsonl, "/repo", [{ unit: unit!, covered: new Set(unit!.inputs) }]);
    expect(complete.readSets.size).toBe(1);
    const readSets = new Map<string, readonly ReadSet[]>([[unit!.weak, [complete.readSets.get(unit!.weak)!]]]);

    const [withTrace1] = computeUnits({ config, blobs, graph, readSets, toolchain: { vitest: "bun-1" }, env: {} });
    // Edit unread file b.ts -> closure key changes, but tracedKey stays identical!
    const blobsEditB = new Map(blobs);
    blobsEditB.set("pkg/src/b.ts", "b1-changed");
    const [withTraceB] = computeUnits({ config, blobs: blobsEditB, graph, readSets, toolchain: { vitest: "bun-1" }, env: {} });
    expect(withTraceB!.key).not.toBe(withTrace1!.key);
    expect(withTraceB!.candidates[1]).toBe(withTrace1!.candidates[1]);

    // Edit actually-read file a.ts -> tracedKey MUST change (no false green!).
    const blobsEditA = new Map(blobs);
    blobsEditA.set("pkg/src/a.ts", "a1-changed");
    const [withTraceA] = computeUnits({ config, blobs: blobsEditA, graph, readSets, toolchain: { vitest: "bun-1" }, env: {} });
    expect(withTraceA!.candidates[1]).not.toBe(withTrace1!.candidates[1]);
  });

  it("runs with a stub tracer binary, captures reads.jsonl, and falls back gracefully when tracer fails to start", async () => {
    const dir = tempDir();
    // 1. Working stub tracer
    const goodTracer = join(dir, "good-tracer.sh");
    writeFileSync(
      goodTracer,
      `#!/usr/bin/env bash
set -euo pipefail
cmd=$1; shift
dir=""
while [ $# -gt 0 ]; do
  case "$1" in
    --dir) dir=$2; shift 2 ;;
    --unit) shift 2 ;;
    --) shift; break ;;
    *) shift ;;
  esac
done
case "$cmd" in
  daemon)
    touch "$dir/ready"
    sleep 30
    ;;
  run)
    exec "$@"
    ;;
  stop)
    echo '{"unit":"pkg/a.test.ts","reads":["pkg/a.test.ts"],"stat_only":[],"missing":[],"complete":true,"env":[],"exec":[],"net":[]}' > "$dir/reads.jsonl"
    ;;
esac
`,
    );
    chmodSync(goodTracer, 0o755);

    const scratch1 = join(dir, "s1");
    const res1 = await Effect.runPromise(
      runWithShadowTrace(goodTracer, "pkg", { argv: ["echo", "hello"], cwd: dir, env: process.env, timeoutMs: 10_000, idleMs: 10_000 }, scratch1),
    );
    expect(res1.exit.code).toBe(0);
    expect(res1.exit.output).toContain("hello");
    expect(res1.readsJsonl).toContain("pkg/a.test.ts");

    // 2. Broken / unprivileged tracer -> falls back cleanly to direct exec with zero failure!
    const badTracer = join(dir, "bad-tracer.sh");
    writeFileSync(badTracer, "#!/usr/bin/env bash\nexit 1\n");
    chmodSync(badTracer, 0o755);

    const scratch2 = join(dir, "s2");
    const res2 = await Effect.runPromise(
      runWithShadowTrace(badTracer, "pkg", { argv: ["echo", "fallback-ok"], cwd: dir, env: process.env, timeoutMs: 10_000, idleMs: 10_000 }, scratch2),
    );
    expect(res2.exit.code).toBe(0);
    expect(res2.exit.output).toContain("fallback-ok");
    expect(res2.readsJsonl).toBeUndefined();

    // 3. Vitest unit marker setup script written cleanly
    const setupFile = writeVitestUnitMarkerSetup(scratch2, "/repo");
    expect(setupFile).toContain("outrun-unit-marker.mjs");
    expect(detectTracerBin("darwin")).toBeUndefined();
  });

  it("detects outrun-trace daemon readiness via ctl.sock (Unix domain socket) without hitting the 3s timeout", async () => {
    const dir = tempDir();
    const sockTracer = join(dir, "sock-tracer.sh");
    writeFileSync(
      sockTracer,
      `#!/usr/bin/env bash
set -euo pipefail
cmd=$1; shift
dir=""
while [ $# -gt 0 ]; do
  case "$1" in
    --dir) dir=$2; shift 2 ;;
    --unit) shift 2 ;;
    --) shift; break ;;
    *) shift ;;
  esac
done
case "$cmd" in
  daemon)
    exec ${JSON.stringify(process.execPath)} -e '
      import { createServer } from "node:net";
      import { join } from "node:path";
      const s = createServer();
      s.listen(join(process.argv[1], "ctl.sock"));
      process.on("SIGTERM", () => { s.close(); process.exit(0); });
      setTimeout(() => { s.close(); process.exit(0); }, 30000);
    ' "$dir"
    ;;
  run)
    exec "$@"
    ;;
  stop)
    rm -f "$dir/ctl.sock"
    echo '{"unit":"pkg/a.test.ts","reads":["pkg/a.test.ts"],"stat_only":[],"missing":[],"complete":true,"env":[],"exec":[],"net":[]}' > "$dir/reads.jsonl"
    ;;
esac
`,
    );
    chmodSync(sockTracer, 0o755);

    const scratch = join(dir, "s-sock");
    const t0 = performance.now();
    const res = await Effect.runPromise(
      runWithShadowTrace(sockTracer, "pkg", { argv: ["echo", "ctl-sock-ok"], cwd: dir, env: process.env, timeoutMs: 10_000, idleMs: 10_000 }, scratch),
    );
    const elapsedMs = performance.now() - t0;
    expect(res.exit.code).toBe(0);
    expect(res.exit.output).toContain("ctl-sock-ok");
    expect(res.readsJsonl).toContain("pkg/a.test.ts");
    expect(elapsedMs).toBeLessThan(2_500);
  });

  it("injects unit marker setup via Vitest reporter without clobbering existing project setupFiles", () => {
    const repo = tempDir();
    const scratch = tempDir();
    const markerLog = join(scratch, "existing-setup.log");
    mkdirSync(join(repo, "pkg-a"), { recursive: true });
    writeFileSync(join(repo, "existing-setup.mjs"), `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(markerLog)}, "EXISTING\\n");\n`);
    writeFileSync(
      join(repo, "vitest.config.mjs"),
      `export default { test: { projects: [{ test: { name: "p1", include: ["pkg-a/*.test.mjs"], setupFiles: ["./existing-setup.mjs"] } }] } };\n`,
    );
    writeFileSync(join(repo, "pkg-a/one.test.mjs"), `import { expect, it } from "vitest"; it("ok", () => expect(1).toBe(1));\n`);

    const reporterFile = writeVitestUnitMarkerReporter(scratch, repo);
    const setupFile = join(scratch, "outrun-unit-marker.mjs");
    // Also verify the setup module itself executes cleanly with realpath normalization.
    expect(readFileSync(setupFile, "utf8")).toContain("/.outrun-unit/");
    expect(readFileSync(setupFile, "utf8")).not.toContain('from "vitest"');

    const vitestBin = resolve(import.meta.dirname, "../node_modules/.bin/vitest");
    const run = spawnSync(vitestBin, ["run", "--reporter=default", `--reporter=${reporterFile}`], {
      cwd: realpathSync(repo),
      encoding: "utf8",
    });
    expect(run.status).toBe(0);
    expect(readFileSync(markerLog, "utf8").trim()).toBe("EXISTING");
  }, 30_000);
});
