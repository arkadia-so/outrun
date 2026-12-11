import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { affectedPackages, discoverWorkspaces, executorExpand, executorRun, parseVitestFilesOnly, vitestCommandPrefix } from "./executor.ts";

const findNodeModules = (startDir: string): string => {
  let cur = resolve(startDir);
  for (;;) {
    const candidate = join(cur, "node_modules");
    if (existsSync(join(candidate, ".bin/vitest"))) return candidate;
    const parent = dirname(cur);
    if (parent === cur) throw new Error(`node_modules/.bin/vitest not found above ${startDir}`);
    cur = parent;
  }
};

const NODE_MODULES = findNodeModules(import.meta.dirname);
const temps: string[] = [];

const mkWorkspace = () => {
  const dir = mkdtempSync(join(tmpdir(), "outrun-executor-test-"));
  temps.push(dir);
  const stateDir = join(dir, ".state");
  mkdirSync(stateDir, { recursive: true });

  // Symlink workspace/standalone node_modules so real vitest runs with zero install time.
  symlinkSync(NODE_MODULES, join(dir, "node_modules"));

  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "root", private: true, workspaces: ["packages/*"] }, null, 2));
  writeFileSync(join(dir, ".gitignore"), ".state/\nnode_modules/\n");
  writeFileSync(join(dir, "bun.lock"), "lock-v1\n");

  // Package A: vitest package with 2 pure static test files + 1 dynamic fs fixture test file.
  const pkgA = join(dir, "packages/pkg-a");
  mkdirSync(join(pkgA, "src"), { recursive: true });
  writeFileSync(
    join(pkgA, "package.json"),
    JSON.stringify({
      name: "@test/pkg-a",
      type: "module",
      scripts: {
        test: "vitest run",
        lint: "bun -e 'console.log(\"lint ok\")'",
        "fail-check": "bun -e 'console.error(\"boom\"); process.exit(1)'",
      },
    }),
  );
  writeFileSync(join(pkgA, "src/a.ts"), "export const a = () => 1;\n");
  writeFileSync(join(pkgA, "src/b.ts"), "export const b = () => 2;\n");
  writeFileSync(join(pkgA, "src/fixture.txt"), "OK\n");
  writeFileSync(join(pkgA, "src/a.test.ts"), 'import { expect, it } from "vitest";\nimport { a } from "./a.ts";\nit("a", () => { expect(a()).toBe(1); });\n');
  writeFileSync(join(pkgA, "src/b.test.ts"), 'import { expect, it } from "vitest";\nimport { b } from "./b.ts";\nit("b", () => { expect(b()).toBe(2); });\n');
  writeFileSync(
    join(pkgA, "src/dynamic.test.ts"),
    'import { readFileSync } from "node:fs";\nimport { join } from "node:path";\nimport { expect, it } from "vitest";\nit("reads fixture dynamically", () => {\n  const text = readFileSync(join(import.meta.dirname, "fixture.txt"), "utf8").trim();\n  expect(text).toBe("OK");\n});\n',
  );

  // Package B: depends on @test/pkg-a.
  const pkgB = join(dir, "packages/pkg-b");
  mkdirSync(join(pkgB, "src"), { recursive: true });
  writeFileSync(
    join(pkgB, "package.json"),
    JSON.stringify({
      name: "@test/pkg-b",
      type: "module",
      dependencies: { "@test/pkg-a": "workspace:*" },
      scripts: { test: "vitest run" },
    }),
  );
  writeFileSync(join(pkgB, "src/index.test.ts"), 'import { expect, it } from "vitest";\nit("ok", () => { expect(true).toBe(true); });\n');

  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "test"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();

  const env: Record<string, string | undefined> = {
    ...process.env,
    OUTRUN_STATE_DIR: stateDir,
    OUTRUN_CACHE_URL: undefined,
    OUTRUN_CACHE_TOKEN: undefined,
    TURBO_API: undefined,
    TURBO_TOKEN: undefined,
  };
  return { dir, base, env, pkgA, pkgB };
};

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe("outrun executor (Reqfile 2-verb JSONL contract + file-grain verdict cache)", () => {
  it("discovers workspace packages and walks reverse workspace dependencies for affectedPackages", () => {
    const blobs = new Map([
      ["package.json", "b0"],
      ["packages/a/package.json", "b1"],
      ["packages/b/package.json", "b2"],
      ["packages/c/package.json", "b3"],
    ]);
    const files: Record<string, string> = {
      "package.json": JSON.stringify({ workspaces: ["packages/*"] }),
      "packages/a/package.json": JSON.stringify({ name: "@t/a", scripts: { test: "vitest run" } }),
      "packages/b/package.json": JSON.stringify({ name: "@t/b", dependencies: { "@t/a": "workspace:*" }, scripts: { test: "vitest run" } }),
      "packages/c/package.json": JSON.stringify({ name: "@t/c", scripts: { test: "vitest run" } }),
    };
    const pkgs = discoverWorkspaces(blobs, (p) => files[p]);
    expect(pkgs.map((p) => p.name)).toEqual(["@t/a", "@t/b", "@t/c"]);
    expect([...affectedPackages(pkgs, ["packages/a/src/x.ts"])].sort()).toEqual(["@t/a", "@t/b"]);
    expect([...affectedPackages(pkgs, ["packages/c/src/y.ts"])].sort()).toEqual(["@t/c"]);
  });

  it("caches Vitest verdicts at test-file grain, invalidates on dynamic fixture edits (fault injection), and enforces anti-false-green", async () => {
    const { dir, base, env, pkgA } = mkWorkspace();

    // 1. Cold expand: both packages discovered, neither cached yet.
    const expanded1 = await Effect.runPromise(executorExpand({ tasks: ["test"], paths: [] }, dir, env));
    expect(expanded1).toEqual([
      { unit: "@test/pkg-a#test", task: "test", cached: false },
      { unit: "@test/pkg-b#test", task: "test", cached: false },
    ]);

    // 2. Cold run of @test/pkg-a#test: runs all 3 test files and records their verdicts.
    const run1 = await Effect.runPromise(executorRun({ layer: "presubmit", units: ["@test/pkg-a#test"] }, dir, env, { writeRemote: false }));
    expect(run1).toHaveLength(1);
    expect(run1[0]).toMatchObject({ unit: "@test/pkg-a#test", status: "pass", cached: false });

    // 3. Warm expand & warm run with zero changes -> instant cache HIT!
    const expanded2 = await Effect.runPromise(executorExpand({ tasks: ["test"], paths: ["packages/pkg-a"] }, dir, env));
    expect(expanded2).toEqual([{ unit: "@test/pkg-a#test", task: "test", cached: true }]);

    const run2 = await Effect.runPromise(executorRun({ layer: "presubmit", units: ["@test/pkg-a#test"] }, dir, env, { writeRemote: false }));
    expect(run2[0]).toMatchObject({ unit: "@test/pkg-a#test", status: "pass", cached: true });

    // 4. Edit src/a.ts -> affected expands both pkg-a and dependent pkg-b, and pkg-a misses ONLY a.test.ts!
    writeFileSync(join(pkgA, "src/a.ts"), "export const a = () => 1; // touched\n");
    const affectedExpanded = await Effect.runPromise(executorExpand({ tasks: ["test"], base }, dir, env));
    expect(affectedExpanded.map((u) => `${u.unit}:${u.cached}`)).toEqual(["@test/pkg-a#test:false", "@test/pkg-b#test:false"]);

    const runAfterA = await Effect.runPromise(executorRun({ layer: "presubmit", units: ["@test/pkg-a#test"] }, dir, env, { writeRemote: false }));
    expect(runAfterA[0]).toMatchObject({ unit: "@test/pkg-a#test", status: "pass", cached: false });
    // Now warm again:
    const runAfterAWarm = await Effect.runPromise(executorRun({ layer: "presubmit", units: ["@test/pkg-a#test"] }, dir, env, { writeRemote: false }));
    expect(runAfterAWarm[0]).toMatchObject({ unit: "@test/pkg-a#test", status: "pass", cached: true });

    // 5. FAULT INJECTION: break fixture.txt read dynamically via readFileSync (no static import!).
    // Soundness guard MUST invalidate dynamic.test.ts and fail the unit (zero false green!).
    writeFileSync(join(pkgA, "src/fixture.txt"), "BROKEN\n");
    const faultRun = await Effect.runPromise(executorRun({ layer: "presubmit", units: ["@test/pkg-a#test"] }, dir, env, { writeRemote: false }));
    expect(faultRun[0]?.status).toBe("fail");
    expect(faultRun[0]?.cached).toBe(false);
    expect(faultRun[0]?.log).toContain("BROKEN");

    // Restore fixture.txt -> back to instant cache HIT (verdicts from before the fault are still valid!).
    writeFileSync(join(pkgA, "src/fixture.txt"), "OK\n");
    const restored = await Effect.runPromise(executorRun({ layer: "presubmit", units: ["@test/pkg-a#test"] }, dir, env, { writeRemote: false }));
    expect(restored[0]).toMatchObject({ unit: "@test/pkg-a#test", status: "pass", cached: true });

    // 6. Anti-false-green for generic scripts + missing units.
    const mixed = await Effect.runPromise(
      executorRun({ layer: "presubmit", units: ["@test/pkg-a#lint", "@test/pkg-a#fail-check", "@test/missing#test"] }, dir, env, {
        writeRemote: false,
      }),
    );
    expect(mixed.map((m) => `${m.unit}:${m.status}:${m.error_kind ?? ""}`)).toEqual([
      "@test/pkg-a#lint:pass:",
      "@test/pkg-a#fail-check:fail:",
      "@test/missing#test:error:missing",
    ]);
  }, 30_000);

  it("caches workspace verification tasks (typecheck/lint) and invalidates transitively on workspace dep edits (fault injection)", async () => {
    const { dir, env, pkgA, pkgB } = mkWorkspace();
    const callsFile = join(dir, ".state/typecheck-calls.txt");
    writeFileSync(
      join(pkgB, "package.json"),
      JSON.stringify({
        name: "@test/pkg-b",
        type: "module",
        dependencies: { "@test/pkg-a": "workspace:*" },
        scripts: {
          test: "vitest run",
          typecheck: `bun -e 'const fs = require("node:fs"); fs.appendFileSync(${JSON.stringify(callsFile)}, "1\\n"); const s = fs.readFileSync("../pkg-a/src/a.ts", "utf8"); if (s.includes("BROKEN_TYPE")) { console.error("type error in pkg-a"); process.exit(1); }'`,
        },
      }),
    );

    // 1. Cold expand reports cached: false, cold run executes once and caches verdict.
    const exp1 = await Effect.runPromise(executorExpand({ tasks: ["typecheck"], paths: ["packages/pkg-b"] }, dir, env));
    expect(exp1).toEqual([{ unit: "@test/pkg-b#typecheck", task: "typecheck", cached: false }]);

    const run1 = await Effect.runPromise(executorRun({ layer: "presubmit", units: ["@test/pkg-b#typecheck"] }, dir, env, { writeRemote: false }));
    expect(run1[0]).toMatchObject({ unit: "@test/pkg-b#typecheck", status: "pass", cached: false });
    expect(readFileSync(callsFile, "utf8").trim().split("\n")).toHaveLength(1);

    // 2. Warm expand reports cached: true, warm run replays with ZERO execution.
    const exp2 = await Effect.runPromise(executorExpand({ tasks: ["typecheck"], paths: ["packages/pkg-b"] }, dir, env));
    expect(exp2).toEqual([{ unit: "@test/pkg-b#typecheck", task: "typecheck", cached: true }]);

    const run2 = await Effect.runPromise(executorRun({ layer: "presubmit", units: ["@test/pkg-b#typecheck"] }, dir, env, { writeRemote: false }));
    expect(run2[0]).toMatchObject({ unit: "@test/pkg-b#typecheck", status: "pass", cached: true });
    expect(readFileSync(callsFile, "utf8").trim().split("\n")).toHaveLength(1);

    // 3. FAULT INJECTION: break upstream dependency @test/pkg-a -> @test/pkg-b#typecheck MUST miss and fail!
    writeFileSync(join(pkgA, "src/a.ts"), "export const a = (): BROKEN_TYPE => 1;\n");
    const faultRun = await Effect.runPromise(executorRun({ layer: "presubmit", units: ["@test/pkg-b#typecheck"] }, dir, env, { writeRemote: false }));
    expect(faultRun[0]).toMatchObject({ unit: "@test/pkg-b#typecheck", status: "fail", cached: false });
    expect(faultRun[0]?.log).toContain("type error in pkg-a");
    expect(readFileSync(callsFile, "utf8").trim().split("\n")).toHaveLength(2);
  }, 30_000);

  it("executes req:<dir>@<layer> units natively, caches inline leaf JSON reports, and invalidates on declared input edits (fault injection)", async () => {
    const { dir, env, pkgA, pkgB } = mkWorkspace();
    const callsFile = join(dir, ".state/req-calls.txt");
    const stubReqfile = join(dir, ".state/stub-reqfile.sh");
    writeFileSync(join(pkgA, "Reqfile.yaml"), "reqfile: 1\n");
    execFileSync("git", ["add", "packages/pkg-a/Reqfile.yaml"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "add reqfile"], { cwd: dir });

    writeFileSync(
      stubReqfile,
      `#!/usr/bin/env bash
set -euo pipefail
if [ "\${1:-}" = "plan" ]; then
  cat <<'JSON'
{"layer":"presubmit","units":[{"unit":"req:packages/pkg-a@presubmit","kind":"req","reqfile":"packages/pkg-a/Reqfile.yaml","dir":"packages/pkg-a","layer":"presubmit","inputs":["packages/pkg-a/**"]}]}
JSON
  exit 0
fi
if [ "\${1:-}" = "check" ]; then
  echo "1" >> ${JSON.stringify(callsFile)}
  report=""
  while [ "$#" -gt 0 ]; do
    if [ "$1" = "--report" ]; then report="$2"; shift 2; continue; fi
    shift
  done
  if grep -q "VIOLATION" packages/pkg-a/src/a.ts; then
    printf '{"findings":[{"id":"DEMO","file":"packages/pkg-a/src/a.ts"}],"errors":[]}\n' > "$report"
    echo "DEMO violation in packages/pkg-a/src/a.ts" >&2
    exit 1
  fi
  printf '{"findings":[],"errors":[],"checked":1}\n' > "$report"
  exit 0
fi
exit 2
`,
    );
    chmodSync(stubReqfile, 0o755);
    const reqEnv = { ...env, REQFILE: stubReqfile };

    // 1. Cold run: executes stub once and returns inline JSON report.
    const r1 = await Effect.runPromise(executorRun({ layer: "presubmit", units: ["req:packages/pkg-a@presubmit"] }, dir, reqEnv, { writeRemote: false }));
    expect(r1[0]).toMatchObject({
      unit: "req:packages/pkg-a@presubmit",
      status: "pass",
      cached: false,
      report: { findings: [], errors: [], checked: 1 },
    });
    expect(readFileSync(callsFile, "utf8").trim().split("\n")).toHaveLength(1);

    // 2. Warm run: replays cached verdict + inline report with ZERO stub executions.
    const r2 = await Effect.runPromise(executorRun({ layer: "presubmit", units: ["req:packages/pkg-a@presubmit"] }, dir, reqEnv, { writeRemote: false }));
    expect(r2[0]).toMatchObject({
      unit: "req:packages/pkg-a@presubmit",
      status: "pass",
      cached: true,
      report: { findings: [], errors: [], checked: 1 },
    });
    expect(readFileSync(callsFile, "utf8").trim().split("\n")).toHaveLength(1);

    // 3. Unrelated edit outside declared inputs (packages/pkg-b) STILL hits cache!
    writeFileSync(join(pkgB, "src/index.test.ts"), 'import { expect, it } from "vitest";\nit("ok2", () => { expect(true).toBe(true); });\n');
    const r3 = await Effect.runPromise(executorRun({ layer: "presubmit", units: ["req:packages/pkg-a@presubmit"] }, dir, reqEnv, { writeRemote: false }));
    expect(r3[0]).toMatchObject({ unit: "req:packages/pkg-a@presubmit", status: "pass", cached: true });
    expect(readFileSync(callsFile, "utf8").trim().split("\n")).toHaveLength(1);

    // 4. FAULT INJECTION: plant VIOLATION inside declared input packages/pkg-a/src/a.ts -> MUST miss, fail, and return failure report!
    writeFileSync(join(pkgA, "src/a.ts"), "export const a = () => 'VIOLATION';\n");
    const r4 = await Effect.runPromise(executorRun({ layer: "presubmit", units: ["req:packages/pkg-a@presubmit"] }, dir, reqEnv, { writeRemote: false }));
    expect(r4[0]).toMatchObject({
      unit: "req:packages/pkg-a@presubmit",
      status: "fail",
      cached: false,
      report: { findings: [{ id: "DEMO", file: "packages/pkg-a/src/a.ts" }], errors: [] },
    });
    expect(r4[0]?.log).toContain("DEMO violation");
    expect(readFileSync(callsFile, "utf8").trim().split("\n")).toHaveLength(2);
  }, 30_000);

  it("selects packages via ImportGraph reverse reachability when a shared file outside workspaces changes (fault injection)", async () => {
    const { dir, env, pkgA } = mkWorkspace();
    mkdirSync(join(dir, "shared"), { recursive: true });
    writeFileSync(join(dir, "shared/const.ts"), "export const SHARED = 1;\n");
    const externalSpec = ["..", "..", "..", "shared", "const.ts"].join("/");
    writeFileSync(join(pkgA, "src/a.ts"), `import { SHARED } from "${externalSpec}";\nexport const a = () => SHARED;\n`);
    execFileSync("git", ["add", "-A"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "add shared external import"], { cwd: dir });
    const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();

    // Edit shared/const.ts (outside packages/*) -> MUST select @test/pkg-a AND its workspace dependent @test/pkg-b!
    writeFileSync(join(dir, "shared/const.ts"), "export const SHARED = 2;\n");
    const expanded = await Effect.runPromise(executorExpand({ tasks: ["test"], base }, dir, env));
    expect(expanded.map((u) => u.unit)).toEqual(["@test/pkg-a#test", "@test/pkg-b#test"]);
  }, 30_000);

  it("uses vitest list --filesOnly for preset-imported configs so excluded e2e tests do not break warm cache hits", async () => {
    const { dir, env, pkgA } = mkWorkspace();
    writeFileSync(join(pkgA, "preset.ts"), 'export const preset = () => ({ test: { include: ["src/**/*.test.ts"] } });\n');
    writeFileSync(
      join(pkgA, "vitest.config.ts"),
      'import { defineConfig } from "vitest/config";\nimport { preset } from "./preset.ts";\nexport default defineConfig(preset());\n',
    );
    mkdirSync(join(pkgA, "e2e"), { recursive: true });
    writeFileSync(join(pkgA, "e2e/ignored.test.ts"), 'import { expect, it } from "vitest";\nit("excluded", () => { expect(false).toBe(true); });\n');
    execFileSync("git", ["add", "-A"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "add preset vitest config and excluded e2e test"], { cwd: dir });

    // Cold run: executes only src/*.test.ts (never e2e/ignored.test.ts) and caches them.
    const r1 = await Effect.runPromise(executorRun({ layer: "presubmit", units: ["@test/pkg-a#test"] }, dir, env, { writeRemote: false }));
    expect(r1[0]).toMatchObject({ unit: "@test/pkg-a#test", status: "pass", cached: false });

    // Warm run: 100% cache hit; MUST NOT pass e2e/ignored.test.ts to vitest and fail with "No test files found".
    const r2 = await Effect.runPromise(executorRun({ layer: "presubmit", units: ["@test/pkg-a#test"] }, dir, env, { writeRemote: false }));
    expect(r2[0]).toMatchObject({ unit: "@test/pkg-a#test", status: "pass", cached: true });
  }, 30_000);

  it("parses vitest list --filesOnly with [project-name] prefixes, deduplicates, and fails safe on format mismatch", () => {
    const blobs = new Map([
      ["packages/mini/src/tests/index.test.ts", "b1"],
      ["packages/zod/src/string.test.ts", "b2"],
    ]);
    const esc = String.fromCharCode(27);
    const output = [
      `[@zod/mini] packages/mini/src/tests/index.test.ts`,
      `${esc}[32m[compile-mode]${esc}[39m ./packages/mini/src/tests/index.test.ts`,
      `[zod] packages/zod/src/string.test.ts`,
      `[compile-mode] packages/zod/src/string.test.ts`,
    ].join("\n");
    expect(parseVitestFilesOnly(output, ".", blobs)).toEqual(["packages/mini/src/tests/index.test.ts", "packages/zod/src/string.test.ts"]);

    // Fail-safe guard: non-empty output that matches 0 blobs MUST return undefined (glob fallback), never [].
    expect(parseVitestFilesOnly("|unknown-format| packages/mini/src/tests/index.test.ts\n", ".", blobs)).toBeUndefined();
    expect(parseVitestFilesOnly("", ".", blobs)).toEqual([]);
  });

  it("runs Vitest test.projects workspaces without silently skipping tests and catches single-project failures", async () => {
    const dir = mkdtempSync(join(tmpdir(), "outrun-projects-test-"));
    temps.push(dir);
    const stateDir = join(dir, ".state");
    mkdirSync(stateDir, { recursive: true });
    symlinkSync(NODE_MODULES, join(dir, "node_modules"));

    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "proj-root", private: true, type: "module", scripts: { test: "vitest run" } }, null, 2));
    writeFileSync(join(dir, ".gitignore"), ".state/\nnode_modules/\n");
    writeFileSync(join(dir, "bun.lock"), "lock-v1\n");
    writeFileSync(
      join(dir, "vitest.config.mjs"),
      `export default {
  test: {
    projects: [
      { test: { name: "@mini/core", include: ["packages/mini/**/*.test.ts"], env: { MODE: "ok" } } },
      { test: { name: "compile-mode", include: ["packages/mini/**/*.test.ts"], env: { MODE: "compile" } } },
    ],
  },
};\n`,
    );
    mkdirSync(join(dir, "packages/mini/src"), { recursive: true });
    // Fails in compile-mode, passes in @mini/core — MUST fail (neither skipped nor overwritten by JUnit!).
    writeFileSync(
      join(dir, "packages/mini/src/index.test.ts"),
      'import { expect, it } from "vitest";\nit("runs in both projects", () => { expect(process.env.MODE).toBe("ok"); });\n',
    );
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "test"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    execFileSync("git", ["add", "-A"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });

    const env: Record<string, string | undefined> = {
      ...process.env,
      OUTRUN_STATE_DIR: stateDir,
      OUTRUN_CACHE_URL: undefined,
      OUTRUN_CACHE_TOKEN: undefined,
      TURBO_API: undefined,
      TURBO_TOKEN: undefined,
    };

    const failRun = await Effect.runPromise(executorRun({ layer: "presubmit", units: ["//#test"] }, dir, env, { writeRemote: false }));
    expect(failRun[0]).toMatchObject({ unit: "//#test", status: "fail", cached: false });

    // Fix test so both projects pass -> cold run passes, warm run hits cache!
    writeFileSync(
      join(dir, "packages/mini/src/index.test.ts"),
      'import { expect, it } from "vitest";\nit("runs in both projects", () => { expect(["ok", "compile"]).toContain(process.env.MODE); });\n',
    );
    const coldPass = await Effect.runPromise(executorRun({ layer: "presubmit", units: ["//#test"] }, dir, env, { writeRemote: false }));
    expect(coldPass[0]).toMatchObject({ unit: "//#test", status: "pass", cached: false });

    const warmPass = await Effect.runPromise(executorRun({ layer: "presubmit", units: ["//#test"] }, dir, env, { writeRemote: false }));
    expect(warmPass[0]).toMatchObject({ unit: "//#test", status: "pass", cached: true });
  }, 30_000);

  it("supports non-Bun (pnpm-lock.yaml) repos without bun on PATH and invalidates on lockfile changes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "outrun-pnpm-test-"));
    temps.push(dir);
    const stateDir = join(dir, ".state");
    mkdirSync(stateDir, { recursive: true });
    symlinkSync(NODE_MODULES, join(dir, "node_modules"));

    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "pnpm-root", private: true, type: "module", workspaces: ["packages/*"] }, null, 2));
    writeFileSync(join(dir, ".gitignore"), ".state/\nnode_modules/\n.bin-node-only/\n.bin-fake-node/\n");
    writeFileSync(join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");

    const pkg = join(dir, "packages/lib");
    mkdirSync(join(pkg, "src"), { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@pnpm/lib", type: "module", scripts: { test: "vitest run" } }));
    writeFileSync(join(pkg, "src/math.test.ts"), 'import { expect, it } from "vitest";\nit("adds", () => { expect(1 + 1).toBe(2); });\n');

    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "test"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    execFileSync("git", ["add", "-A"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });

    // Unit check of runner selection: synthetic node-only PATH (zero bun) -> direct vitestBin; bun-only PATH -> bun fallback.
    const fakeNodeBinDir = join(dir, ".bin-fake-node");
    mkdirSync(fakeNodeBinDir, { recursive: true });
    writeFileSync(join(fakeNodeBinDir, "node"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(fakeNodeBinDir, "node"), 0o755);
    const fakeNoBunPath = [fakeNodeBinDir, "/usr/bin", "/bin"].join(":");
    expect(Bun.which("bun", { PATH: fakeNoBunPath })).toBeNull();
    expect(Bun.which("node", { PATH: fakeNoBunPath })).toBeTruthy();
    expect(vitestCommandPrefix("/repo/node_modules/.bin/vitest", new Map([["pnpm-lock.yaml", "1"]]), { PATH: fakeNoBunPath })).toEqual([
      "/repo/node_modules/.bin/vitest",
    ]);
    expect(vitestCommandPrefix("/repo/node_modules/.bin/vitest", new Map([["bun.lock", "1"]]), process.env)).toEqual(["bun", "/repo/node_modules/.bin/vitest"]);

    // Live execution: when a real `node` exists on the host (skipping bun's `bun-node-*` shim), execute with zero `bun` on PATH;
    // on Bun-only CI images (e.g. pre-release standalone check), execute using the host PATH fallback.
    const cleanPath = (process.env.PATH ?? "")
      .split(":")
      .filter((d) => d && !d.includes("bun-node-"))
      .join(":");
    const nodeShim = Bun.which("node", { PATH: cleanPath });
    let runPath = process.env.PATH;
    if (nodeShim) {
      const realNode = execFileSync(nodeShim, ["-e", "process.stdout.write(process.execPath)"], { encoding: "utf8" }).trim();
      const binDir = join(dir, ".bin-node-only");
      mkdirSync(binDir, { recursive: true });
      symlinkSync(realNode, join(binDir, "node"));
      const noBunPath = [binDir, "/usr/bin", "/bin"].join(":");
      expect(Bun.which("bun", { PATH: noBunPath })).toBeNull();
      expect(Bun.which("node", { PATH: noBunPath })).toBeTruthy();
      runPath = noBunPath;
    }

    const env: Record<string, string | undefined> = {
      ...process.env,
      PATH: runPath,
      OUTRUN_STATE_DIR: stateDir,
      OUTRUN_CACHE_URL: undefined,
      OUTRUN_CACHE_TOKEN: undefined,
      TURBO_API: undefined,
      TURBO_TOKEN: undefined,
    };

    const r1 = await Effect.runPromise(executorRun({ layer: "presubmit", units: ["@pnpm/lib#test"] }, dir, env, { writeRemote: false }));
    expect(r1[0]).toMatchObject({ unit: "@pnpm/lib#test", status: "pass", cached: false });

    const r2 = await Effect.runPromise(executorRun({ layer: "presubmit", units: ["@pnpm/lib#test"] }, dir, env, { writeRemote: false }));
    expect(r2[0]).toMatchObject({ unit: "@pnpm/lib#test", status: "pass", cached: true });

    // Editing pnpm-lock.yaml MUST invalidate the cached verdict (GLOBAL_INPUTS soundness).
    writeFileSync(join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n# bumped\n");
    const r3 = await Effect.runPromise(executorRun({ layer: "presubmit", units: ["@pnpm/lib#test"] }, dir, env, { writeRemote: false }));
    expect(r3[0]).toMatchObject({ unit: "@pnpm/lib#test", status: "pass", cached: false });
  }, 30_000);

  it("wires shadow eBPF unit-marker reporter into multi-file Vitest batches and persists learned ReadSets", async () => {
    const { dir, env } = mkWorkspace();
    const argvLog = join(dir, ".state/tracer-argv.txt");
    const stubTracer = join(dir, ".state/stub-outrun-trace.sh");
    writeFileSync(
      stubTracer,
      `#!/usr/bin/env bash
set -euo pipefail
cmd=$1; shift
tdir=""
while [ $# -gt 0 ]; do
  case "$1" in
    --dir) tdir=$2; shift 2 ;;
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
    ' "$tdir"
    ;;
  run)
    printf '%s\\n' "$@" > ${JSON.stringify(argvLog)}
    exec "$@"
    ;;
  stop)
    rm -f "$tdir/ctl.sock"
    cat > "$tdir/reads.jsonl" <<'JSONL'
{"unit":"packages/pkg-a/src/a.test.ts","reads":["packages/pkg-a/src/a.test.ts","packages/pkg-a/src/a.ts"],"stat_only":[],"missing":[],"complete":true,"env":[],"exec":[],"net":[]}
{"unit":"packages/pkg-a/src/b.test.ts","reads":["packages/pkg-a/src/b.test.ts","packages/pkg-a/src/b.ts"],"stat_only":[],"missing":[],"complete":true,"env":[],"exec":[],"net":[]}
JSONL
    ;;
esac
`,
    );
    chmodSync(stubTracer, 0o755);

    const run = await Effect.runPromise(
      executorRun({ layer: "presubmit", units: ["@test/pkg-a#test"] }, dir, env, { writeRemote: false, tracerBin: stubTracer }),
    );
    expect(run[0]).toMatchObject({ unit: "@test/pkg-a#test", status: "pass", cached: false });
    expect(readFileSync(argvLog, "utf8")).toContain("--reporter=");
    expect(readFileSync(argvLog, "utf8")).toContain("outrun-unit-marker-reporter.mjs");

    // Learned ReadSets must be persisted under .state/readsets/.
    const readsetsDir = join(dir, ".state/readsets");
    expect(existsSync(readsetsDir)).toBe(true);
    const files = readdirSync(readsetsDir);
    expect(files.length).toBeGreaterThan(0);
  }, 30_000);

  it("supports direct CLI positional units (`outrun executor run <unit...>`) without stdin JSON and exits 1 on failure", () => {
    const { dir, env } = mkWorkspace();
    const mainTs = resolve(import.meta.dirname, "main.ts");
    const runCli = (args: readonly string[]) =>
      spawnSync(process.execPath, [mainTs, "executor", ...args], {
        cwd: dir,
        env: { ...env, OUTRUN_CACHE_URL: "" },
        encoding: "utf8",
      });

    const exp = runCli(["expand", "test"]);
    expect(exp.status).toBe(0);
    expect(
      exp.stdout
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l)),
    ).toEqual([
      { unit: "@test/pkg-a#test", task: "test", cached: false },
      { unit: "@test/pkg-b#test", task: "test", cached: false },
    ]);

    const cold = runCli(["run", "@test/pkg-a#test"]);
    expect(cold.status).toBe(0);
    expect(JSON.parse(cold.stdout.trim())).toMatchObject({ unit: "@test/pkg-a#test", status: "pass", cached: false });

    const warm = runCli(["run", "@test/pkg-a#test"]);
    expect(warm.status).toBe(0);
    expect(JSON.parse(warm.stdout.trim())).toMatchObject({ unit: "@test/pkg-a#test", status: "pass", cached: true });

    const fail = runCli(["run", "@test/pkg-a#fail-check"]);
    expect(fail.status).toBe(1);
    expect(JSON.parse(fail.stdout.trim())).toMatchObject({ unit: "@test/pkg-a#fail-check", status: "fail", cached: false });
    expect(fail.stderr).toContain("boom");
  }, 30_000);
});
