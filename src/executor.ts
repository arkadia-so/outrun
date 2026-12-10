// Two-verb external Reqfile executor (`outrun executor expand` and `outrun executor run`),
// implementing the JSONL contract of `reqfile/oss/src/shell/executor.rs`.
//
// Works standalone in any Bun/Vitest workspace repository without `outrun.json` or Turbo:
// - Discovers workspace packages from root `package.json` `workspaces`.
// - Keys Vitest `test` packages at individual test-file grain using `ImportGraph`, `computeUnits`,
//   and observed `ReadSet`s (`outrun/oss`), backed by `LocalCache` (+ optional Turborepo v8 `Remote`).
// - Soundness guard: any module in a test's import closure that performs dynamic fs/process/path reads
//   without an explicit `// vitest-related:` annotation (or an observed eBPF `ReadSet`) folds its
//   package's tracked files into that test file's strong key so editing a fixture always invalidates.
// - Anti-false-green: every requested unit in `run` emits exactly one JSONL verdict line.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { availableParallelism, hostname, tmpdir } from "node:os";
import { join, posix } from "node:path";
import { Console, Effect } from "effect";
import { vitestAdapter } from "./adapters/vitest.ts";
import { type CacheEntry, get as getRemote, githubOidc, LocalCache, type Put, put, query } from "./cache.ts";
import type { Config, Suite } from "./config.ts";
import { FileFailed } from "./errors.ts";
import { exec } from "./exec.ts";
import * as Git from "./git.ts";
import { computeUnits, type ReadSet, type Unit } from "./keys.ts";
import { machineFingerprint } from "./machine.ts";
import { loadReadSets, saveReadSets } from "./readsets.ts";
import { ImportGraph, scanSource } from "./sources/imports.ts";
import { loadScans, saveScans, stateDir } from "./state.ts";
import { detectTracerBin, formatAuditLine, processTraceOutput, runWithShadowTrace, writeVitestUnitMarkerReporter } from "./trace-audit.ts";
import type { Remote } from "./upstream.ts";
import { signVerdict, verifyVerdict } from "./verdict-sign.ts";
import { formatTag, parseTag, tierOf, usable, type Verdict } from "./verdict.ts";

export interface ExpandRequest {
  readonly tasks: readonly string[];
  readonly base?: string | null;
  readonly paths?: readonly string[];
}

interface ExpandedUnit {
  readonly unit: string;
  readonly task: string;
  readonly cached: boolean;
}

export interface RunRequest {
  readonly layer: string;
  readonly units: readonly string[];
}

interface ExecutedUnit {
  readonly unit: string;
  readonly status: "pass" | "fail" | "error";
  readonly error_kind?: string;
  readonly cached: boolean;
  readonly seconds?: number;
  readonly report?: string | Record<string, unknown>;
  readonly log?: string;
}

interface WorkspacePackage {
  readonly name: string;
  readonly dir: string; // "." for root, otherwise repo-relative posix path
  readonly scripts: Readonly<Record<string, string>>;
  readonly workspaceDeps: readonly string[];
}

interface PackageJsonShape {
  readonly name?: string;
  readonly workspaces?: readonly string[] | { readonly packages?: readonly string[] };
  readonly scripts?: Record<string, string>;
  readonly dependencies?: Record<string, string>;
  readonly devDependencies?: Record<string, string>;
  readonly peerDependencies?: Record<string, string>;
}

const sha256 = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

// Modules that may read repository files outside the static ES import graph (matches platform/runners/vitest-related.sh).
const DYNAMIC_ESCAPE =
  /import\.meta\.(?:glob|dirname|filename|url|dir|path|resolve)|\b(?:__dirname|__filename|createRequire|ls-files|child_process|worker_threads)\b|process\.cwd\(|require\.resolve|\bimport\(\s*[^"' )]|Bun\.(?:spawn|\$|file|write)|new Worker\(|node:fs|from ["']fs["']|(?:readFileSync|readFile|readdirSync|readdir|existsSync|statSync|createReadStream)\(\s*["'`][^/$]/;
const ANNOTATED_SAFE = /^\s*\/\/\s*vitest-related:\s/m;
const ANNOTATED_READS = /^\s*\/\/\s*vitest-related reads:\s*(.+)$/gm;
const GLOBAL_TRIGGERS =
  /(?:^|\/)(?:package\.json|bun\.lock|pnpm-lock\.yaml|package-lock\.json|yarn\.lock|tsconfig[^/]*\.json|mise\.toml|bunfig\.toml|\.env[^/]*)$|^patches\//;
const GLOBAL_INPUTS = ["bun.lock", "pnpm-lock.yaml", "package-lock.json", "yarn.lock", "package.json", "mise.toml", "bunfig.toml", "patches/**"] as const;
const VITEST_TESTS = ["**/*.test.{ts,tsx,mts,cts,js,jsx,mjs,cjs}", "**/*.spec.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"] as const;
const VITEST_EXCLUDES = ["**/node_modules/**", "**/dist/**", "**/.next/**", "**/.turbo/**"] as const;
const VITEST_PACKAGE_INPUTS = ["package.json", "tsconfig*.json", "vitest.config.*", "vite.config.*"] as const;
// Pure verification workspace tasks (no build artifacts written to disk) safe for verdict caching.
const CACHEABLE_WORKSPACE_TASKS = new Set(["typecheck", "knip", "effect-types", "lint", "fmt", "check"]);
const WORKSPACE_TASK_IGNORES = /(?:^|\/)(?:node_modules|dist|\.next|\.turbo|skills|agents)(?:\/|$)|\.md$|(?:^|\/)Reqfile\.yaml$/;

interface PlannedReqUnit {
  readonly unit: string;
  readonly reqfile: string;
  readonly dir: string;
  readonly layer: string;
  readonly inputs: readonly string[] | null;
}

const parseJsonSafe = <T>(text: string | undefined): T | undefined => {
  if (!text) return undefined;
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
};

/** Discovers workspace packages (plus root `//` if it has scripts) from tracked `package.json` files. */
export const discoverWorkspaces = (blobs: Git.Blobs, read: (path: string) => string | undefined): WorkspacePackage[] => {
  const rootPkg = parseJsonSafe<PackageJsonShape>(read("package.json"));
  const ws = rootPkg?.workspaces;
  const rawGlobs: readonly string[] = Array.isArray(ws) ? ws : ws && typeof ws === "object" && "packages" in ws ? (ws.packages ?? []) : [];
  const matchers = rawGlobs.map((g) => new Bun.Glob(g.replace(/\/+$/, "")));

  const pkgDirs: string[] = [];
  for (const path of blobs.keys()) {
    if (path === "package.json" || path.endsWith("/package.json")) {
      const dir = posix.dirname(path);
      if (dir !== "." && matchers.some((m) => m.match(dir))) pkgDirs.push(dir);
    }
  }
  pkgDirs.sort();

  const rawPackages: Array<{ name: string; dir: string; pkg: PackageJsonShape }> = [];
  if (rootPkg?.scripts && Object.keys(rootPkg.scripts).length > 0) {
    rawPackages.push({ name: "//", dir: ".", pkg: rootPkg });
  }
  const knownNames = new Set<string>();
  for (const dir of pkgDirs) {
    const pkg = parseJsonSafe<PackageJsonShape>(read(`${dir}/package.json`));
    if (!pkg?.name) continue;
    knownNames.add(pkg.name);
    rawPackages.push({ name: pkg.name, dir, pkg });
  }

  return rawPackages.map(({ name, dir, pkg }) => {
    const deps = new Set<string>();
    for (const section of [pkg.dependencies, pkg.devDependencies, pkg.peerDependencies]) {
      for (const depName of Object.keys(section ?? {})) {
        if (knownNames.has(depName) && depName !== name) deps.add(depName);
      }
    }
    return {
      name,
      dir,
      scripts: pkg.scripts ?? {},
      workspaceDeps: [...deps].sort(),
    };
  });
};

const matchesAnyPath = (dir: string, paths: readonly string[]): boolean => {
  if (paths.length === 0) return true;
  const cleanDir = dir === "." ? "" : dir.replace(/^\.\/?/, "").replace(/\/+$/, "");
  for (const raw of paths) {
    const clean = raw.replace(/^\.\/?/, "").replace(/\/+$/, "");
    if (clean === "" || clean === ".") return true;
    if (cleanDir === clean || cleanDir.startsWith(`${clean}/`) || clean.startsWith(`${cleanDir}/`)) return true;
  }
  return false;
};

const isVitestPackage = (pkg: WorkspacePackage, read: (path: string) => string | undefined): boolean => {
  const script = pkg.scripts.test ?? "";
  // Sharded or custom-config scripts (`--shard=1/2`, `--config=...`) run via the package runner so their flags stay intact.
  if (/--shard\b|--config\b|\s-c\s/.test(script)) return false;
  if (/\bvitest\b|vitest-related\.sh|vitest-junit\.sh/.test(script)) return true;
  const prefix = pkg.dir === "." ? "" : `${pkg.dir}/`;
  return (
    read(`${prefix}vitest.config.ts`) !== undefined ||
    read(`${prefix}vitest.config.mts`) !== undefined ||
    read(`${prefix}vitest.config.js`) !== undefined ||
    read(`${prefix}vitest.config.mjs`) !== undefined
  );
};

interface VitestConfigHints {
  readonly include?: readonly string[];
  readonly exclude?: readonly string[];
  readonly setupInputs: readonly string[];
  readonly timeouts: readonly string[];
  readonly needsList: boolean;
}

const extractStringArray = (text: string, key: string): string[] | undefined => {
  const re = new RegExp(`\\b${key}\\s*:\\s*\\[([^\\]]*)\\]`);
  const match = re.exec(text);
  if (!match) return undefined;
  const items: string[] = [];
  for (const m of match[1]!.matchAll(/["']([^"']+)["']/g)) {
    if (m[1]) items.push(m[1]);
  }
  return items.length > 0 ? items : undefined;
};

const EXTERNAL_CONFIG_IMPORT = /\bfrom\s+["']([^"']+)["']/g;
const BUILTIN_VITEST_IMPORTS = new Set(["vitest", "vitest/config", "vite"]);

const readVitestConfig = (repo: string, dir: string, blobs?: Git.Blobs): VitestConfigHints => {
  const pkgDir = dir === "." ? repo : join(repo, dir);
  let configText = "";
  for (const name of ["vitest.config.ts", "vitest.config.mts", "vitest.config.js", "vitest.config.mjs", "vite.config.ts"]) {
    const full = join(pkgDir, name);
    if (existsSync(full)) {
      configText = readFileSync(full, "utf8");
      break;
    }
  }
  const timeouts: string[] = [];
  if (!configText.includes("testTimeout")) timeouts.push("--testTimeout=30000");
  if (!configText.includes("hookTimeout")) timeouts.push("--hookTimeout=30000");
  const hasProjects = /\bprojects\s*:/.test(configText);
  const include = hasProjects ? undefined : extractStringArray(configText, "include");
  const exclude = hasProjects ? undefined : extractStringArray(configText, "exclude");
  const setupFiles = extractStringArray(configText, "setupFiles") ?? [];
  const globalSetup = extractStringArray(configText, "globalSetup") ?? [];
  const setupInputs = [...setupFiles, ...globalSetup].filter((p) => !p.startsWith("@"));
  let hasExternalImport = false;
  for (const m of configText.matchAll(EXTERNAL_CONFIG_IMPORT)) {
    const spec = m[1];
    if (spec && !BUILTIN_VITEST_IMPORTS.has(spec) && !spec.startsWith("node:")) {
      hasExternalImport = true;
      break;
    }
  }
  let hasNestedConfig = false;
  if (blobs) {
    const prefix = dir === "." ? "" : `${dir}/`;
    for (const p of blobs.keys()) {
      if (!p.startsWith(prefix)) continue;
      const rel = p.slice(prefix.length);
      if (rel.includes("/") && /(?:^|\/)vitest\.config\.(?:ts|mts|js|mjs|cjs)$/.test(rel)) {
        hasNestedConfig = true;
        break;
      }
    }
  }
  const needsList = include === undefined && (hasProjects || hasExternalImport || hasNestedConfig);
  return { ...(include ? { include } : {}), ...(exclude ? { exclude } : {}), setupInputs, timeouts, needsList };
};

const isBunRepo = (blobs: Git.Blobs): boolean => blobs.has("bun.lock") || blobs.has("bun.lockb") || blobs.has("bunfig.toml");

const findVitestBin = (repo: string, pkgDir: string): string => {
  const rootBin = join(repo, "node_modules/.bin/vitest");
  if (existsSync(rootBin) || pkgDir === ".") return rootBin;
  const localBin = join(repo, pkgDir, "node_modules/.bin/vitest");
  return existsSync(localBin) ? localBin : rootBin;
};

/**
 * Pure (modulo PATH/execPath lookup): builds the command prefix for running `vitestBin`.
 * - Bun repos (`bun.lock` / `bunfig.toml`) invoke `vitestBin` under `bun` (or `process.execPath`
 *   when Bun is private) so `Bun.*` globals remain available inside tests.
 * - Non-Bun repos (pnpm / npm / yarn / nub) execute `vitestBin` directly when `node` is on `PATH`
 *   so both Node shebangs and pnpm shell wrappers work without requiring `bun` on `PATH`; if `node`
 *   is absent (e.g. Bun-only container/runner), falls back to `bun`.
 */
export const vitestCommandPrefix = (vitestBin: string, blobs: Git.Blobs, env: Readonly<Record<string, string | undefined>>): readonly string[] => {
  const pathEnv = env.PATH ?? "";
  if (isBunRepo(blobs)) {
    if (Bun.which("bun", { PATH: pathEnv })) return ["bun", vitestBin];
    if (posix.basename(process.execPath) === "bun" && existsSync(process.execPath)) return [process.execPath, vitestBin];
  }
  if (!Bun.which("node", { PATH: pathEnv })) {
    if (Bun.which("bun", { PATH: pathEnv })) return ["bun", vitestBin];
    if (posix.basename(process.execPath) === "bun" && existsSync(process.execPath)) return [process.execPath, vitestBin];
  }
  return [vitestBin];
};

const scriptRunnerPrefix = (blobs: Git.Blobs, env: Readonly<Record<string, string | undefined>>): readonly string[] => {
  const pathEnv = env.PATH ?? "";
  if (isBunRepo(blobs)) {
    if (Bun.which("bun", { PATH: pathEnv })) return ["bun", "run"];
    if (posix.basename(process.execPath) === "bun" && existsSync(process.execPath)) return [process.execPath, "run"];
  }
  if (blobs.has("pnpm-lock.yaml") && Bun.which("pnpm", { PATH: pathEnv })) return ["pnpm", "run"];
  if (blobs.has("yarn.lock") && Bun.which("yarn", { PATH: pathEnv })) return ["yarn", "run"];
  if (blobs.has("package-lock.json") && Bun.which("npm", { PATH: pathEnv })) return ["npm", "run"];
  for (const pm of ["bun", "pnpm", "npm", "yarn"] as const) {
    if (Bun.which(pm, { PATH: pathEnv })) return [pm, "run"];
  }
  if (posix.basename(process.execPath) === "bun" && existsSync(process.execPath)) return [process.execPath, "run"];
  return ["npm", "run"];
};

const ANSI_ESCAPE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

/**
 * Pure: parses `vitest list --filesOnly` output into tracked paths relative to `pkgDir`.
 * - Strips optional `[project-name] ` prefixes emitted by Vitest 3/4/5 `test.projects` workspaces.
 * - Deduplicates paths across projects while preserving order.
 * - Fail-safe: returns `undefined` (triggering glob fallback) if non-empty lines were emitted
 *   but none matched tracked blobs, so a format mismatch can never silently pass 0 tests.
 */
export const parseVitestFilesOnly = (output: string, pkgDir: string, blobs: Git.Blobs): readonly string[] | undefined => {
  const prefix = pkgDir === "." ? "" : `${pkgDir}/`;
  const seen = new Set<string>();
  const matched: string[] = [];
  let nonEmptyLines = 0;
  for (const raw of output.split(/\r?\n/)) {
    const trimmed = raw.trim().replace(ANSI_ESCAPE, "");
    if (!trimmed) continue;
    nonEmptyLines++;
    const rel = trimmed.replace(/^\[[^\]]+\]\s+/, "").replace(/^\.\//, "");
    if (!rel) continue;
    if (blobs.has(`${prefix}${rel}`) && !seen.has(rel)) {
      seen.add(rel);
      matched.push(rel);
    }
  }
  if (nonEmptyLines > 0 && matched.length === 0) return undefined;
  return matched;
};

const resolveVitestIncludedFiles = (
  repo: string,
  pkgDir: string,
  blobs: Git.Blobs,
  env: Readonly<Record<string, string | undefined>>,
): Effect.Effect<readonly string[] | undefined> =>
  Effect.gen(function* () {
    const vitestBin = findVitestBin(repo, pkgDir);
    if (!existsSync(vitestBin)) return undefined;
    const cwd = pkgDir === "." ? repo : join(repo, pkgDir);
    const res = yield* exec({
      argv: [...vitestCommandPrefix(vitestBin, blobs, env), "list", "--filesOnly"],
      cwd,
      env,
      timeoutMs: 30_000,
      idleMs: 30_000,
    }).pipe(Effect.result);
    if (res._tag === "Failure" || res.success.code !== 0) return undefined;
    return parseVitestFilesOnly(res.success.output, pkgDir, blobs);
  });

const globToRegExp = (pattern: string): RegExp => {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "__ANY__")
    .replace(/\*/g, "[^/]*")
    .replace(/__ANY__/g, "(?:.*/)?");
  return new RegExp(`^${escaped}(?:/|$)`);
};

const ownerDirOf = (file: string, pkgDirs: readonly string[]): string | undefined => {
  let best: string | undefined;
  for (const d of pkgDirs) {
    if (d === ".") continue;
    if (file === d || file.startsWith(`${d}/`)) {
      if (!best || d.length > best.length) best = d;
    }
  }
  return best;
};

interface EscapeInfo {
  readonly unannotated: boolean;
  readonly reads: readonly string[];
}

const analyzeEscapes = (blobs: Git.Blobs, read: (path: string) => string | undefined, cache: Map<string, EscapeInfo>, file: string): EscapeInfo => {
  const blob = blobs.get(file);
  const cacheKey = `${file}\0${blob ?? "missing"}`;
  const hit = cache.get(cacheKey);
  if (hit) return hit;

  const text = read(file);
  if (!text) {
    const empty: EscapeInfo = { unannotated: false, reads: [] };
    cache.set(cacheKey, empty);
    return empty;
  }

  const reads: string[] = [];
  for (const m of text.matchAll(ANNOTATED_READS)) {
    const rel = m[1]?.trim();
    if (rel) {
      const normalized = posix.normalize(posix.join(posix.dirname(file), rel));
      if (!normalized.startsWith("..")) reads.push(normalized);
    }
  }

  const hasSafeAnnotation = ANNOTATED_SAFE.test(text);
  const unannotated = !hasSafeAnnotation && reads.length === 0 && DYNAMIC_ESCAPE.test(text);
  const info: EscapeInfo = { unannotated, reads };
  cache.set(cacheKey, info);
  return info;
};

interface SoundUnit {
  readonly unit: Unit;
  /** Final content-addressed strong keys (soundness-adjusted closure key + any traced keys). */
  readonly keys: readonly string[];
  /** Primary key to write on pass. */
  readonly writeKey: string;
  /** Whether this unit fell back to whole-package hashing due to an unannotated dynamic escape. */
  readonly escaped: boolean;
  /** Repo-relative paths covered by static closure + escape guard (for shadow trace divergence audits). */
  readonly covered: ReadonlySet<string>;
}

/**
 * Keys all Vitest test files in `pkg`, applying the soundness dynamic-escape guard:
 * - Pure static import closures key ONLY their transitive imported files + lockfile + package config.
 * - Closures containing `// vitest-related reads: <path>` fold matching tracked blobs into the key.
 * - Closures containing unannotated dynamic fs/process/path reads (and no traced ReadSet) fold all
 *   tracked blobs of the test's package (and escaping module's package) into the key so editing any
 *   fixture or helper always invalidates the test (zero false greens).
 */
const keyVitestPackage = (input: {
  readonly repo: string;
  readonly pkg: WorkspacePackage;
  readonly allPkgDirs: readonly string[];
  readonly blobs: Git.Blobs;
  readonly graph: ImportGraph;
  readonly read: (path: string) => string | undefined;
  readonly readSets: ReadonlyMap<string, readonly ReadSet[]>;
  readonly toolchain: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly escapeCache: Map<string, EscapeInfo>;
  readonly exactTests?: readonly string[];
}): SoundUnit[] => {
  const { repo, pkg, allPkgDirs, blobs, graph, read, readSets, toolchain, env, escapeCache, exactTests } = input;
  const vitestBin = findVitestBin(repo, pkg.dir);
  const hints = readVitestConfig(repo, pkg.dir, blobs);
  const suite: Suite = {
    name: pkg.name,
    adapter: "vitest",
    dir: pkg.dir,
    tests: exactTests ? [...exactTests] : hints.include ? [...hints.include] : [...VITEST_TESTS],
    exclude: [...VITEST_EXCLUDES, ...(hints.exclude ?? [])],
    run: [...vitestCommandPrefix(vitestBin, blobs, env), "run", ...hints.timeouts],
    inputs: [...VITEST_PACKAGE_INPUTS, ...hints.setupInputs],
  };
  const config: Config = {
    inputs: [...GLOBAL_INPUTS],
    suites: [suite],
    commands: [],
  };
  const units = computeUnits({ config, blobs, graph, readSets, toolchain: { vitest: toolchain }, env });

  const pkgFilesCache = new Map<string, readonly [string, string][]>();
  const blobsInDir = (dir: string): readonly [string, string][] => {
    const cached = pkgFilesCache.get(dir);
    if (cached) return cached;
    const prefix = dir === "." ? "" : `${dir}/`;
    const list: [string, string][] = [];
    for (const [p, b] of blobs) {
      if (p.startsWith(prefix) && !p.includes("node_modules/")) list.push([p, b]);
    }
    list.sort((a, b) => a[0].localeCompare(b[0]));
    pkgFilesCache.set(dir, list);
    return list;
  };

  return units.map((unit) => {
    const hasTraced = (readSets.get(unit.weak)?.length ?? 0) > 0;
    const extraDirs = new Set<string>();
    const extraPatterns: RegExp[] = [];
    let escaped = false;

    for (const file of unit.inputs) {
      const info = analyzeEscapes(blobs, read, escapeCache, file);
      for (const pattern of info.reads) extraPatterns.push(globToRegExp(pattern));
      if (info.unannotated && !hasTraced) {
        escaped = true;
        extraDirs.add(pkg.dir);
        const owner = ownerDirOf(file, allPkgDirs);
        if (owner) extraDirs.add(owner);
      }
    }

    if (extraDirs.size === 0 && extraPatterns.length === 0) {
      return { unit, keys: unit.candidates, writeKey: unit.key, escaped: false, covered: new Set(unit.inputs) };
    }

    const extraEntries = new Map<string, string>();
    for (const dir of extraDirs) {
      for (const [p, b] of blobsInDir(dir)) extraEntries.set(p, b);
    }
    if (extraPatterns.length > 0) {
      for (const [p, b] of blobs) {
        if (extraPatterns.some((re) => re.test(p))) extraEntries.set(p, b);
      }
    }
    const sortedExtra = [...extraEntries.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    const soundClosureKey = sha256(JSON.stringify(["outrun-exec-1", unit.key, sortedExtra]));
    const tracedCandidates = unit.candidates.slice(1);
    const covered = new Set<string>([...unit.inputs, ...extraEntries.keys()]);
    return {
      unit,
      keys: [soundClosureKey, ...tracedCandidates],
      writeKey: soundClosureKey,
      escaped,
      covered,
    };
  });
};

/**
 * Computes the set of workspace package names affected by `changedFiles`, walking both:
 * 1. Reverse `package.json` workspace dependencies, and
 * 2. Cross-package relative imports (via `graph`, when provided) for changed files outside any
 *    owning workspace package (e.g. shared root modules or standalone subtrees).
 */
export const affectedPackages = (
  packages: readonly WorkspacePackage[],
  changedFiles: readonly string[],
  graph?: ImportGraph,
  blobs?: Git.Blobs,
): Set<string> => {
  if (changedFiles.some((f) => GLOBAL_TRIGGERS.test(f))) {
    return new Set(packages.map((p) => p.name));
  }
  const reverseDeps = new Map<string, string[]>();
  for (const pkg of packages) {
    for (const dep of pkg.workspaceDeps) {
      const list = reverseDeps.get(dep) ?? [];
      list.push(pkg.name);
      reverseDeps.set(dep, list);
    }
  }
  const direct = new Set<string>();
  const nonRoot = packages.filter((p) => p.dir !== ".");
  const externalChanged = new Set<string>();
  for (const file of changedFiles) {
    let matched: WorkspacePackage | undefined;
    for (const pkg of nonRoot) {
      if (file === pkg.dir || file.startsWith(`${pkg.dir}/`)) {
        if (!matched || pkg.dir.length > matched.dir.length) matched = pkg;
      }
    }
    if (matched) {
      direct.add(matched.name);
    } else {
      externalChanged.add(file);
      if (packages.some((p) => p.name === "//")) direct.add("//");
    }
  }
  // If any changed file lives outside workspace packages (e.g. `../product.ts` or `../oss/src/labels.ts`),
  // mark every workspace package whose static import closure reaches it.
  if (externalChanged.size > 0 && graph && blobs) {
    for (const pkg of nonRoot) {
      if (direct.has(pkg.name)) continue;
      const prefix = `${pkg.dir}/`;
      const sources: string[] = [];
      for (const p of blobs.keys()) {
        if (p.startsWith(prefix) && SOURCE_EXT.test(p) && !WORKSPACE_TASK_IGNORES.test(p)) sources.push(p);
      }
      if (sources.length === 0) continue;
      const { files } = graph.closure(sources);
      for (const ext of externalChanged) {
        if (files.has(ext)) {
          direct.add(pkg.name);
          break;
        }
      }
    }
  }
  const affected = new Set<string>(direct);
  const queue = [...direct];
  while (queue.length > 0) {
    const cur = queue.pop()!;
    for (const dependent of reverseDeps.get(cur) ?? []) {
      if (!affected.has(dependent)) {
        affected.add(dependent);
        queue.push(dependent);
      }
    }
  }
  return affected;
};

const EXEC_TIMEOUT_MS = 10 * 60_000;
const EXEC_IDLE_MS = 5 * 60_000;

const changedSince = (repo: string, base: string, env: Readonly<Record<string, string | undefined>>) =>
  Effect.gen(function* () {
    const [diff, untracked] = yield* Effect.all(
      [
        exec({ argv: ["git", "diff", "--name-only", "--no-renames", base, "--"], cwd: repo, env, timeoutMs: 30_000, idleMs: 30_000 }),
        exec({ argv: ["git", "ls-files", "--others", "--exclude-standard"], cwd: repo, env, timeoutMs: 30_000, idleMs: 30_000 }),
      ],
      { concurrency: 2 },
    );
    if (diff.code !== 0) return undefined;
    const files = new Set<string>();
    for (const line of `${diff.output}\n${untracked.output}`.split("\n")) {
      const trimmed = line.trim();
      if (trimmed) files.add(trimmed);
    }
    return [...files].sort();
  });

const resolveRemote = (env: Readonly<Record<string, string | undefined>>) =>
  Effect.gen(function* () {
    const url = (env.OUTRUN_CACHE_URL ?? env.TURBO_API)?.replace(/\/$/, "");
    if (!url) return undefined;
    const team = env.OUTRUN_CACHE_TEAM ?? env.TURBO_TEAM ?? "outrun";
    const token =
      env.OUTRUN_CACHE_TOKEN ??
      env.TURBO_TOKEN ??
      (yield* githubOidc(env.OUTRUN_CACHE_AUDIENCE ?? url, env).pipe(Effect.catchTag("CacheUnavailable", () => Effect.succeed(undefined))));
    if (!token) return undefined;
    return { url, team, token } satisfies Remote;
  });

const lookupHashes = (hashes: readonly string[], local: LocalCache, remote: Remote | undefined, tier: ReturnType<typeof tierOf>, runId: string) =>
  Effect.gen(function* () {
    const unique = [...new Set(hashes)];
    if (unique.length === 0) return new Set<string>();
    const localEntries = yield* local.get(unique).pipe(Effect.catchTag("FileFailed", () => Effect.succeed(new Map<string, CacheEntry>())));
    const remoteEntries = remote
      ? yield* query(remote, unique).pipe(Effect.catchTag("CacheUnavailable", () => Effect.succeed(new Map<string, CacheEntry>())))
      : new Map<string, CacheEntry>();
    const at = Date.now();
    const hits = new Set<string>();
    for (const hash of unique) {
      const hit = [remoteEntries.get(hash), localEntries.get(hash)].some((entry) => {
        if (!entry) return false;
        const tag = parseTag(entry.tag);
        return usable(tag, tier, at) && tag.run !== runId;
      });
      if (hit) hits.add(hash);
    }
    return hits;
  });

/** Collects transitive workspace dependency package dirs (including `pkg` itself). */
const transitiveWorkspaceDirs = (pkg: WorkspacePackage, byName: ReadonlyMap<string, WorkspacePackage>): string[] => {
  const seen = new Set<string>([pkg.name]);
  const dirs = new Set<string>([pkg.dir]);
  const stack = [...pkg.workspaceDeps];
  while (stack.length > 0) {
    const depName = stack.pop()!;
    if (seen.has(depName)) continue;
    seen.add(depName);
    const dep = byName.get(depName);
    if (!dep) continue;
    dirs.add(dep.dir);
    for (const next of dep.workspaceDeps) if (!seen.has(next)) stack.push(next);
  }
  return [...dirs].sort();
};

const globalInputBlobs = (blobs: Git.Blobs): readonly [string, string][] => {
  const globs = [...GLOBAL_INPUTS, "tsconfig*.json"].map((g) => new Bun.Glob(g));
  const out: [string, string][] = [];
  for (const [p, b] of blobs) {
    if (globs.some((g) => g.match(p))) out.push([p, b]);
  }
  out.sort((a, b) => a[0].localeCompare(b[0]));
  return out;
};

const SOURCE_EXT = /\.(?:[cm]?[jt]sx?)$/;

/** Content-addressed strong key for a pure workspace verification task (`typecheck`, `knip`, `effect-types`, `lint`, `fmt`). */
const workspaceTaskKey = (input: {
  readonly pkg: WorkspacePackage;
  readonly task: string;
  readonly byName: ReadonlyMap<string, WorkspacePackage>;
  readonly blobs: Git.Blobs;
  readonly graph: ImportGraph;
  readonly globals: readonly [string, string][];
  readonly toolchain: string;
}): string => {
  const included = new Map<string, string>();
  const script = input.pkg.scripts[input.task] ?? "";

  if (input.pkg.dir === ".") {
    for (const [p, b] of input.blobs) {
      if (!WORKSPACE_TASK_IGNORES.test(p)) included.set(p, b);
    }
  } else {
    const dirs = transitiveWorkspaceDirs(input.pkg, input.byName);
    const pkgPrefix = `${input.pkg.dir}/`;
    const pkgSources: string[] = [];
    for (const dir of dirs) {
      const prefix = dir === "." ? "" : `${dir}/`;
      for (const [p, b] of input.blobs) {
        if (!p.startsWith(prefix) || WORKSPACE_TASK_IGNORES.test(p)) continue;
        if (dir === "." && p.includes("/")) continue;
        included.set(p, b);
        if (p.startsWith(pkgPrefix) && SOURCE_EXT.test(p)) pkgSources.push(p);
      }
    }
    // Fold cross-package relative imports (e.g. `../product.ts` or `../oss/src/...`) via static ImportGraph.
    const { files: reachedFiles, wholes } = input.graph.closure(pkgSources);
    for (const reached of reachedFiles) {
      const b = input.blobs.get(reached);
      if (b !== undefined) included.set(reached, b);
    }
    for (const whole of wholes) {
      for (const f of input.graph.filesUnder(whole)) {
        const b = input.blobs.get(f);
        if (b !== undefined && !WORKSPACE_TASK_IGNORES.test(f)) included.set(f, b);
      }
    }
    // Fold relative script paths referenced directly in the package script (e.g. `../../platform/runners/effect-diagnostics.sh`).
    for (const token of script.split(/\s+/)) {
      if (!token.startsWith("./") && !token.startsWith("../")) continue;
      const clean = token.replace(/^["']|["']$/g, "");
      const resolved = posix.normalize(posix.join(input.pkg.dir, clean));
      const b = input.blobs.get(resolved);
      if (b !== undefined) included.set(resolved, b);
    }
  }

  const files = [...included.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  return sha256(JSON.stringify(["outrun-ws-task-1", input.pkg.name, input.task, script, input.toolchain, input.globals, files]));
};

const reqUnitKey = (unit: PlannedReqUnit, binHash: string, blobs: Git.Blobs, toolchain: string): string => {
  const included = new Map<string, string>();
  const addExact = (p: string) => {
    const b = blobs.get(p);
    if (b !== undefined) included.set(p, b);
  };
  addExact("package.json");
  addExact(".reqfile/config.yaml");
  addExact(unit.reqfile);
  if (unit.dir !== "") {
    addExact("Reqfile.yaml");
    const parts = unit.dir.split("/");
    for (let i = 1; i < parts.length; i++) {
      const prefix = parts.slice(0, i).join("/");
      addExact(`${prefix}/Reqfile.yaml`);
      addExact(`${prefix}/.reqfile/config.yaml`);
    }
  }
  const reqfileDirPrefix = unit.dir === "" ? ".reqfile/" : `${unit.dir}/.reqfile/`;
  for (const [p, b] of blobs) {
    if (p.startsWith(reqfileDirPrefix)) included.set(p, b);
  }
  if (unit.inputs === null) {
    for (const [p, b] of blobs) included.set(p, b);
  } else {
    const pos = unit.inputs.filter((pat) => !pat.startsWith("!")).map((pat) => new Bun.Glob(pat.replace(/^\/+/, "")));
    const neg = unit.inputs.filter((pat) => pat.startsWith("!")).map((pat) => new Bun.Glob(pat.slice(1).replace(/^\/+/, "")));
    for (const [p, b] of blobs) {
      if (pos.some((g) => g.match(p)) && !neg.some((g) => g.match(p))) included.set(p, b);
    }
  }
  const sorted = [...included.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  return sha256(JSON.stringify(["outrun-req-1", unit.unit, binHash, toolchain, sorted]));
};

const hashFile = (filePath: string): string => {
  try {
    return new Bun.CryptoHasher("sha256").update(readFileSync(filePath)).digest("hex");
  } catch {
    return "missing";
  }
};

const appendPassedLedger = (
  state: string,
  items: readonly { readonly hash: string; readonly durationMs: number; readonly tag: string; readonly team: string; readonly body: string }[],
) =>
  items.length === 0
    ? Effect.void
    : Effect.try({
        try: () => {
          mkdirSync(state, { recursive: true });
          const lines = `${items.map((item) => JSON.stringify(item)).join("\n")}\n`;
          appendFileSync(join(state, "passed-verdicts.jsonl"), lines);
        },
        catch: () => new FileFailed({ message: "append passed-verdicts.jsonl failed" }),
      }).pipe(Effect.catchTag("FileFailed", () => Effect.void));

const recordGenericPass = (
  unitId: string,
  key: string,
  durationMs: number,
  local: LocalCache,
  remote: Remote | undefined,
  tier: ReturnType<typeof tierOf>,
  runId: string,
  commit: string,
  env: Readonly<Record<string, string | undefined>>,
  writeRemote: boolean,
  report?: Record<string, unknown>,
  state?: string,
  signingKeyPem?: string,
) =>
  Effect.gen(function* () {
    const at = Math.floor(Date.now() / 1000);
    const producedAt = new Date().toISOString();
    const tag = formatTag({ run: runId, at, tier });
    const rawVerdict: Verdict = {
      v: 1,
      unit: unitId,
      key,
      outcome: "pass",
      durationMs,
      producedAt,
      tier,
      producer: { commit, runner: env.RUNNER_NAME ?? hostname(), image: env.OUTRUN_IMAGE ?? `${process.platform}-${process.arch}` },
    };
    const verdict = signingKeyPem ? signVerdict(rawVerdict, signingKeyPem) : rawVerdict;
    const payload = report ? JSON.stringify({ verdict, report }) : JSON.stringify(verdict);
    if (report && state) {
      const reportDir = join(state, "req-reports");
      yield* Effect.try({
        try: () => {
          mkdirSync(reportDir, { recursive: true });
          writeFileSync(join(reportDir, `${key}.json`), JSON.stringify(report));
        },
        catch: () => new FileFailed({ message: "write req-report cache failed" }),
      }).pipe(Effect.catchTag("FileFailed", () => Effect.void));
    }
    if (state && env.OUTRUN_RUN === "true") {
      yield* appendPassedLedger(state, [{ hash: key, durationMs, tag, team: remote?.team ?? "outrun", body: payload }]);
    }
    yield* local.set(new Map([[key, { durationMs, tag }]])).pipe(Effect.catchTag("FileFailed", () => Effect.void));
    if (remote && writeRemote) {
      yield* put(remote, [{ hash: key, body: payload, durationMs, tag }]);
    }
  });

const readCachedReqReport = (state: string, key: string, remote: Remote | undefined, trustedPublicKeys?: readonly string[]) =>
  Effect.gen(function* () {
    const localFile = join(state, "req-reports", `${key}.json`);
    if (existsSync(localFile) && (!trustedPublicKeys || trustedPublicKeys.length === 0)) {
      const parsed = parseJsonSafe<Record<string, unknown>>(readFileSync(localFile, "utf8"));
      if (parsed) return parsed;
    }
    if (!remote) return undefined;
    const raw = yield* getRemote(remote, key, 10_000).pipe(Effect.catchTag("CacheUnavailable", () => Effect.succeed(undefined)));
    const envelope = parseJsonSafe<{ verdict?: Verdict; report?: Record<string, unknown> }>(raw);
    if (trustedPublicKeys && trustedPublicKeys.length > 0) {
      if (!envelope?.verdict || !verifyVerdict(envelope.verdict, trustedPublicKeys)) return undefined;
    }
    if (envelope?.report && typeof envelope.report === "object") {
      yield* Effect.try({
        try: () => {
          mkdirSync(join(state, "req-reports"), { recursive: true });
          writeFileSync(localFile, JSON.stringify(envelope.report));
        },
        catch: () => new FileFailed({ message: "cache remote req-report failed" }),
      }).pipe(Effect.catchTag("FileFailed", () => Effect.void));
      return envelope.report;
    }
    return undefined;
  });

const recordPasses = (
  passes: readonly { readonly unit: SoundUnit; readonly durationMs: number }[],
  local: LocalCache,
  remote: Remote | undefined,
  tier: ReturnType<typeof tierOf>,
  runId: string,
  commit: string,
  env: Readonly<Record<string, string | undefined>>,
  writeRemote: boolean,
  signingKeyPem?: string,
  state?: string,
) =>
  Effect.gen(function* () {
    if (passes.length === 0) return;
    const at = Math.floor(Date.now() / 1000);
    const producedAt = new Date().toISOString();
    const tag = formatTag({ run: runId, at, tier });
    const localEntries = new Map<string, CacheEntry>();
    const items: Put[] = passes.map(({ unit, durationMs }) => {
      const raw: Verdict = {
        v: 1,
        unit: unit.unit.id,
        key: unit.writeKey,
        outcome: "pass",
        durationMs,
        producedAt,
        tier,
        producer: { commit, runner: env.RUNNER_NAME ?? hostname(), image: env.OUTRUN_IMAGE ?? `${process.platform}-${process.arch}` },
      };
      const body = signingKeyPem ? signVerdict(raw, signingKeyPem) : raw;
      localEntries.set(unit.writeKey, { durationMs, tag });
      return { hash: unit.writeKey, body: JSON.stringify(body), durationMs, tag };
    });
    if (state && env.OUTRUN_RUN === "true") {
      const team = remote?.team ?? "outrun";
      yield* appendPassedLedger(
        state,
        items.map((item) => ({ hash: item.hash, durationMs: item.durationMs, tag: item.tag, team, body: item.body })),
      );
    }
    yield* local.set(localEntries).pipe(Effect.catchTag("FileFailed", () => Effect.void));
    if (remote && writeRemote) {
      yield* put(remote, items);
    }
  });

const buildContext = (cwd: string, env: Readonly<Record<string, string | undefined>>) =>
  Effect.gen(function* () {
    const repo = yield* Git.root(cwd);
    const blobs = yield* Git.blobs(repo);
    const state = stateDir(env);
    const scans = yield* loadScans(state).pipe(Effect.catchTag("FileFailed", () => Effect.succeed(new Map<string, readonly string[] | null>())));
    const beforeScans = scans.size;
    const read = (path: string) => {
      try {
        return readFileSync(join(repo, path), "utf8");
      } catch {
        return undefined;
      }
    };
    const graph = new ImportGraph(
      blobs,
      (path, blob) => {
        const cached = scans.get(blob);
        if (cached !== undefined) return cached ?? undefined;
        const text = read(path);
        if (text === undefined) return undefined;
        const specs = scanSource(text, path);
        scans.set(blob, specs ?? null);
        return specs;
      },
      read,
    );
    const packages = discoverWorkspaces(blobs, read);
    const allPkgDirs = packages.map((p) => p.dir);
    const remote = yield* resolveRemote(env);
    const local = new LocalCache(state);
    const tier = tierOf(env, "refs/heads/main", hostname());
    const runId = env.OUTRUN_RUN_ID ?? `exec-${crypto.randomUUID().slice(0, 12)}`;
    const head = yield* Git.head(repo).pipe(Effect.catchTag("GitFailed", () => Effect.succeed("unknown")));
    const saveScansIfChanged = () =>
      scans.size !== beforeScans ? saveScans(state, scans).pipe(Effect.catchTag("FileFailed", () => Effect.void)) : Effect.void;
    return { repo, blobs, state, read, graph, packages, allPkgDirs, remote, local, tier, runId, head, saveScansIfChanged };
  });

/** Implements `outrun executor expand`: discovers workspace units and reports per-unit cache status. */
export const executorExpand = (req: ExpandRequest, cwd: string, env: Readonly<Record<string, string | undefined>>) =>
  Effect.gen(function* () {
    if (!req.tasks || req.tasks.length === 0) return [] as ExpandedUnit[];
    const ctx = yield* buildContext(cwd, env);
    const wantedTasks = new Set(req.tasks);
    const paths = req.paths ?? [];

    let affected: Set<string> | undefined;
    if (req.base) {
      const changed = yield* changedSince(ctx.repo, req.base, env);
      if (changed) affected = affectedPackages(ctx.packages, changed, ctx.graph, ctx.blobs);
    }

    const candidates = ctx.packages.filter((pkg) => {
      if (!matchesAnyPath(pkg.dir, paths)) return false;
      if (affected && !affected.has(pkg.name)) return false;
      return true;
    });

    const byName = new Map(ctx.packages.map((p) => [p.name, p]));
    const machine = machineFingerprint(env, []);
    const wsToolchain = `bun-${Bun.version} ${process.platform}-${process.arch} ${machine} ${env.BUN_OPTIONS ?? ""}`;
    const globals = globalInputBlobs(ctx.blobs);

    const vitestCandidates = wantedTasks.has("test") ? candidates.filter((pkg) => isVitestPackage(pkg, ctx.read)) : [];
    const vitestByPkg = new Map<string, SoundUnit[]>();
    const wsTaskKeys = new Map<string, string>();
    const allHashes: string[] = [];

    if (vitestCandidates.length > 0) {
      const toolchain = `${yield* vitestAdapter.toolchain(env)} ${machine}`;
      const readSets = yield* loadReadSets(ctx.state, new Map(vitestCandidates.map((p) => [p.name, toolchain])), ctx.remote);
      const escapeCache = new Map<string, EscapeInfo>();
      const exactTestsByPkg = new Map<string, readonly string[]>();
      const toList = vitestCandidates.filter((p) => readVitestConfig(ctx.repo, p.dir, ctx.blobs).needsList);
      if (toList.length > 0) {
        const listed = yield* Effect.forEach(
          toList,
          (p) => resolveVitestIncludedFiles(ctx.repo, p.dir, ctx.blobs, env).pipe(Effect.map((files) => [p.name, files] as const)),
          { concurrency: 8 },
        );
        for (const [name, files] of listed) if (files !== undefined) exactTestsByPkg.set(name, files);
      }

      for (const pkg of vitestCandidates) {
        const keyed = keyVitestPackage({
          repo: ctx.repo,
          pkg,
          allPkgDirs: ctx.allPkgDirs,
          blobs: ctx.blobs,
          graph: ctx.graph,
          read: ctx.read,
          readSets,
          toolchain,
          env,
          escapeCache,
          ...(exactTestsByPkg.has(pkg.name) ? { exactTests: exactTestsByPkg.get(pkg.name)! } : {}),
        });
        vitestByPkg.set(pkg.name, keyed);
        for (const u of keyed) for (const k of u.keys) allHashes.push(k);
      }
    }

    for (const pkg of candidates) {
      for (const task of req.tasks) {
        if (!(task in pkg.scripts) || !CACHEABLE_WORKSPACE_TASKS.has(task)) continue;
        const unitId = pkg.name === "//" ? `//#${task}` : `${pkg.name}#${task}`;
        const key = workspaceTaskKey({ pkg, task, byName, blobs: ctx.blobs, graph: ctx.graph, globals, toolchain: wsToolchain });
        wsTaskKeys.set(unitId, key);
        allHashes.push(key);
      }
    }

    const hits = allHashes.length > 0 ? yield* lookupHashes(allHashes, ctx.local, ctx.remote, ctx.tier, ctx.runId) : new Set<string>();
    const vitestCached = new Map<string, boolean>();
    for (const [pkgName, units] of vitestByPkg) {
      vitestCached.set(pkgName, units.length > 0 && units.every((u) => u.unit.cacheable && u.keys.some((k) => hits.has(k))));
    }

    yield* ctx.saveScansIfChanged();

    const out: ExpandedUnit[] = [];
    for (const pkg of candidates) {
      for (const task of req.tasks) {
        if (!(task in pkg.scripts)) continue;
        const unitId = pkg.name === "//" ? `//#${task}` : `${pkg.name}#${task}`;
        const wsKey = wsTaskKeys.get(unitId);
        const cached = task === "test" ? (vitestCached.get(pkg.name) ?? false) : wsKey !== undefined ? hits.has(wsKey) : false;
        out.push({ unit: unitId, task, cached });
      }
    }
    out.sort((a, b) => a.unit.localeCompare(b.unit));
    return out;
  });

const tailText = (text: string, maxLines = 40): string | undefined => {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  return trimmed.split("\n").slice(-maxLines).join("\n").trim();
};

const parseReqLayer = (unitId: string, fallbackLayer: string): string => {
  const at = unitId.lastIndexOf("@");
  return at >= 0 ? unitId.slice(at + 1) : fallbackLayer;
};

interface ReqPlanJson {
  readonly units?: readonly {
    readonly unit?: string;
    readonly kind?: string;
    readonly reqfile?: string;
    readonly dir?: string;
    readonly layer?: string;
    readonly inputs?: readonly string[] | null;
  }[];
}

const loadPlannedReqUnits = (
  reqfileBin: string,
  reqUnits: readonly string[],
  defaultLayer: string,
  repo: string,
  env: Readonly<Record<string, string | undefined>>,
) =>
  Effect.gen(function* () {
    const byUnit = new Map<string, PlannedReqUnit>();
    const layers = [...new Set([defaultLayer, ...reqUnits.map((u) => parseReqLayer(u, defaultLayer))])];
    for (const layer of layers) {
      if (reqUnits.every((u) => byUnit.has(u))) break;
      const planRun = yield* exec({
        argv: [reqfileBin, "plan", "--layer", layer, "--format", "json"],
        cwd: repo,
        env,
        timeoutMs: 60_000,
        idleMs: 30_000,
      }).pipe(Effect.result);
      if (planRun._tag === "Failure" || planRun.success.code !== 0) continue;
      const parsed = parseJsonSafe<ReqPlanJson>(planRun.success.output);
      for (const u of parsed?.units ?? []) {
        if (u.kind !== "req" || !u.unit || !u.reqfile || u.dir === undefined || !u.layer) continue;
        byUnit.set(u.unit, {
          unit: u.unit,
          reqfile: u.reqfile,
          dir: u.dir,
          layer: u.layer,
          inputs: u.inputs ?? null,
        });
      }
    }
    return byUnit;
  });

/** Implements `outrun executor run`: runs requested units (`req:*`, Vitest file-grain `test`, and workspace tasks) and emits one verdict per unit. */
export const executorRun = (
  req: RunRequest,
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
  options?: {
    readonly writeRemote?: boolean;
    readonly concurrency?: number;
    readonly signingKeyPem?: string;
    readonly trustedPublicKeys?: readonly string[];
    readonly tracerBin?: string;
  },
) =>
  Effect.gen(function* () {
    if (!req.units || req.units.length === 0) return [] as ExecutedUnit[];
    const ctx = yield* buildContext(cwd, env);
    const byName = new Map(ctx.packages.map((p) => [p.name, p]));
    const writeRemote = options?.writeRemote ?? true;
    const signingKeyPem = options?.signingKeyPem;
    const trustedPublicKeys = options?.trustedPublicKeys;
    const concurrency = Math.max(1, options?.concurrency ?? Number(env.REQFILE_EXECUTOR_CONCURRENCY ?? availableParallelism()));
    const machine = machineFingerprint(env, []);
    const wsToolchain = `bun-${Bun.version} ${process.platform}-${process.arch} ${machine} ${env.BUN_OPTIONS ?? ""}`;
    const globals = globalInputBlobs(ctx.blobs);

    const parsed = req.units.map((unitId) => {
      const isReq = unitId.startsWith("req:");
      const hashIdx = isReq ? -1 : unitId.indexOf("#");
      const pkgName = hashIdx >= 0 ? unitId.slice(0, hashIdx) : "";
      const task = hashIdx >= 0 ? unitId.slice(hashIdx + 1) : "";
      const pkg = isReq ? undefined : byName.get(pkgName);
      return {
        unitId,
        isReq,
        pkgName,
        task,
        pkg,
        isVitest: !isReq && task === "test" && pkg !== undefined && isVitestPackage(pkg, ctx.read),
        isCacheableWsTask: !isReq && pkg !== undefined && CACHEABLE_WORKSPACE_TASKS.has(task),
      };
    });

    const reqUnits = parsed.filter((p) => p.isReq).map((p) => p.unitId);
    const reqfileBin = env.REQFILE ?? join(ctx.repo, "reqfile/oss/target/turbo/reqfile");
    const plannedReq = reqUnits.length > 0 ? yield* loadPlannedReqUnits(reqfileBin, reqUnits, req.layer, ctx.repo, env) : new Map<string, PlannedReqUnit>();
    const reqBinHash = reqUnits.length > 0 ? hashFile(reqfileBin) : "";

    const vitestPkgs = [...new Set(parsed.filter((p) => p.isVitest).map((p) => p.pkg!))];
    let vitestToolchain = "";
    let readSets: ReadonlyMap<string, readonly ReadSet[]> = new Map();
    const escapeCache = new Map<string, EscapeInfo>();
    const exactTestsByPkg = new Map<string, readonly string[]>();
    if (vitestPkgs.length > 0) {
      vitestToolchain = `${yield* vitestAdapter.toolchain(env)} ${machine}`;
      readSets = yield* loadReadSets(ctx.state, new Map(vitestPkgs.map((p) => [p.name, vitestToolchain])), ctx.remote);
      const toList = vitestPkgs.filter((p) => readVitestConfig(ctx.repo, p.dir, ctx.blobs).needsList);
      if (toList.length > 0) {
        const listed = yield* Effect.forEach(
          toList,
          (p) => resolveVitestIncludedFiles(ctx.repo, p.dir, ctx.blobs, env).pipe(Effect.map((files) => [p.name, files] as const)),
          { concurrency: 8 },
        );
        for (const [name, files] of listed) if (files !== undefined) exactTestsByPkg.set(name, files);
      }
    }

    const tracerBin = options?.tracerBin ?? detectTracerBin();
    const runOne = (item: (typeof parsed)[number]): Effect.Effect<ExecutedUnit> =>
      Effect.gen(function* () {
        const t0 = performance.now();

        if (item.isReq) {
          const planned = plannedReq.get(item.unitId);
          if (!planned) {
            return {
              unit: item.unitId,
              status: "error",
              error_kind: "missing",
              cached: false,
              log: `unknown req unit ${item.unitId} (reqfile bin: ${reqfileBin})`,
            };
          }
          const key = reqUnitKey(planned, reqBinHash, ctx.blobs, wsToolchain);
          const hits = yield* lookupHashes([key], ctx.local, ctx.remote, ctx.tier, ctx.runId);
          if (hits.has(key)) {
            const cachedReport = yield* readCachedReqReport(ctx.state, key, ctx.remote, trustedPublicKeys);
            if (cachedReport) {
              return {
                unit: item.unitId,
                status: "pass",
                cached: true,
                seconds: Number(((performance.now() - t0) / 1000).toFixed(3)),
                report: cachedReport,
              };
            }
          }

          const scratch = yield* Effect.tryPromise({
            try: () => mkdtemp(join(tmpdir(), "outrun-req-")),
            catch: (cause) => new FileFailed({ message: `scratch dir: ${String(cause)}` }),
          }).pipe(Effect.catchTag("FileFailed", () => Effect.succeed("")));
          if (!scratch) {
            return { unit: item.unitId, status: "error", error_kind: "tool", cached: false, log: "could not create scratch dir" };
          }

          const reportFile = join(scratch, "report.json");
          const leafRun = yield* Effect.gen(function* () {
            const exit = yield* exec({
              argv: [reqfileBin, "check", "--leaf", "--reqfile", planned.reqfile, "--layer-only", planned.layer, "--report", reportFile, "--quiet"],
              cwd: ctx.repo,
              env: { ...env, CI: "1" },
              timeoutMs: EXEC_TIMEOUT_MS,
              idleMs: EXEC_IDLE_MS,
            });
            const report = existsSync(reportFile) ? parseJsonSafe<Record<string, unknown>>(readFileSync(reportFile, "utf8")) : undefined;
            return { exit, report };
          }).pipe(
            Effect.ensuring(
              Effect.tryPromise({
                try: () => rm(scratch, { recursive: true, force: true }),
                catch: () => new FileFailed({ message: "cleanup failed" }),
              }).pipe(Effect.catchTag("FileFailed", () => Effect.void)),
            ),
            Effect.result,
          );

          const durationMs = Math.round(performance.now() - t0);
          const seconds = Number((durationMs / 1000).toFixed(3));
          if (leafRun._tag === "Failure") {
            return { unit: item.unitId, status: "error", error_kind: "tool", cached: false, seconds, log: String(leafRun.failure) };
          }

          const { exit, report } = leafRun.success;
          if (exit.code === 0) {
            if (report) {
              yield* recordGenericPass(
                item.unitId,
                key,
                durationMs,
                ctx.local,
                ctx.remote,
                ctx.tier,
                ctx.runId,
                ctx.head,
                env,
                writeRemote,
                report,
                ctx.state,
                signingKeyPem,
              );
            }
            return {
              unit: item.unitId,
              status: "pass",
              cached: false,
              seconds,
              ...(report ? { report } : {}),
            };
          }
          const log = tailText(exit.output);
          const timedOut = exit.killed !== undefined || exit.code === 124;
          const killed = exit.code === 137 || exit.code === 143 || exit.signal !== null;
          if (timedOut || killed) {
            return {
              unit: item.unitId,
              status: "error",
              error_kind: timedOut ? "timeout" : "killed",
              cached: false,
              seconds,
              ...(report ? { report } : {}),
              ...(log ? { log } : {}),
            };
          }
          if (exit.code !== 1) {
            return {
              unit: item.unitId,
              status: "error",
              error_kind: "tool",
              cached: false,
              seconds,
              ...(report ? { report } : {}),
              ...(log ? { log } : {}),
            };
          }
          return {
            unit: item.unitId,
            status: "fail",
            cached: false,
            seconds,
            ...(report ? { report } : {}),
            ...(log ? { log } : {}),
          };
        }

        if (!item.pkg || !(item.task in item.pkg.scripts)) {
          return {
            unit: item.unitId,
            status: "error",
            error_kind: "missing",
            cached: false,
            log: `unknown unit ${item.unitId}`,
          };
        }

        if (item.isVitest) {
          const keyed = keyVitestPackage({
            repo: ctx.repo,
            pkg: item.pkg,
            allPkgDirs: ctx.allPkgDirs,
            blobs: ctx.blobs,
            graph: ctx.graph,
            read: ctx.read,
            readSets,
            toolchain: vitestToolchain,
            env,
            escapeCache,
            ...(exactTestsByPkg.has(item.pkg.name) ? { exactTests: exactTestsByPkg.get(item.pkg.name)! } : {}),
          });
          if (keyed.length === 0) {
            return {
              unit: item.unitId,
              status: "pass",
              cached: true,
              seconds: Number(((performance.now() - t0) / 1000).toFixed(3)),
            };
          }

          const allHashes = keyed.flatMap((u) => u.keys);
          const hits = yield* lookupHashes(allHashes, ctx.local, ctx.remote, ctx.tier, ctx.runId);
          const misses = keyed.filter((u) => !(u.unit.cacheable && u.keys.some((k) => hits.has(k))));

          if (misses.length === 0) {
            return {
              unit: item.unitId,
              status: "pass",
              cached: true,
              seconds: Number(((performance.now() - t0) / 1000).toFixed(3)),
            };
          }

          const scratch = yield* Effect.tryPromise({
            try: () => mkdtemp(join(tmpdir(), "outrun-exec-")),
            catch: (cause) => new FileFailed({ message: `scratch dir: ${String(cause)}` }),
          }).pipe(Effect.catchTag("FileFailed", () => Effect.succeed("")));
          if (!scratch) {
            return { unit: item.unitId, status: "error", error_kind: "tool", cached: false, log: "could not create scratch dir" };
          }

          const spec = vitestAdapter.batch(
            misses[0]!.unit.suite,
            ctx.repo,
            misses.map((m) => m.unit.file),
            scratch,
          );
          // When shadow eBPF tracing is active, inject a reporter whose `onInit` prepends the
          // per-file unit-marker setup module onto every project's `setupFiles` without clobbering
          // project config, so `outrun-trace` attributes syscalls per test file across batches.
          const markerReporter = tracerBin ? writeVitestUnitMarkerReporter(scratch, ctx.repo) : undefined;
          // Keep human/agent failure diffs on stdout alongside JUnit per-file reporting.
          const argv = spec.argv.flatMap((arg) =>
            arg === "--reporter=junit"
              ? ["--reporter=default", "--reporter=junit", ...(markerReporter ? [`--reporter=${markerReporter}`] : [])]
              : arg.startsWith("--outputFile=")
                ? [`--outputFile.junit=${arg.slice("--outputFile=".length)}`]
                : [arg],
          );
          if (misses.length < keyed.length) argv.push("--passWithNoTests");
          const batchRun = yield* Effect.gen(function* () {
            const job = { argv, cwd: spec.cwd, env, timeoutMs: EXEC_TIMEOUT_MS, idleMs: EXEC_IDLE_MS };
            const unitLabel = misses.length === 1 ? misses[0]!.unit.id : item.pkg!.name;
            const traced = tracerBin ? yield* runWithShadowTrace(tracerBin, unitLabel, job, scratch) : { exit: yield* exec(job) };
            const results = yield* spec.results(traced.exit).pipe(Effect.catchTag("FileFailed", () => Effect.succeed(new Map())));
            return { exit: traced.exit, results, readsJsonl: traced.readsJsonl };
          }).pipe(
            Effect.ensuring(
              Effect.tryPromise({
                try: () => rm(scratch, { recursive: true, force: true }),
                catch: () => new FileFailed({ message: "cleanup failed" }),
              }).pipe(Effect.catchTag("FileFailed", () => Effect.void)),
            ),
            Effect.result,
          );
          if (batchRun._tag === "Failure") {
            return {
              unit: item.unitId,
              status: "error",
              error_kind: "tool",
              cached: false,
              seconds: Number(((performance.now() - t0) / 1000).toFixed(3)),
              log: String(batchRun.failure),
            };
          }

          const { exit, results, readsJsonl } = batchRun.success;
          if (readsJsonl) {
            const { readSets: learned, audits } = processTraceOutput(readsJsonl, ctx.repo, misses);
            const auditLine = formatAuditLine(item.pkg.name, audits);
            if (auditLine) yield* Console.error(auditLine);
            if (learned.size > 0) {
              yield* saveReadSets(ctx.state, new Map([[item.pkg.name, { toolchain: vitestToolchain, sets: learned }]]), writeRemote ? ctx.remote : undefined);
            }
          }
          const passed: Array<{ unit: SoundUnit; durationMs: number }> = [];
          let anyFailed = exit.code !== 0;

          for (const m of misses) {
            const r = results.get(m.unit.file);
            if (r?.passed) {
              passed.push({ unit: m, durationMs: r.durationMs });
            } else if (exit.code === 0) {
              // Vitest exited 0 without reporting a requested file in JUnit: only cache files JUnit confirmed.
            } else {
              anyFailed = true;
            }
          }

          if (passed.length > 0) {
            yield* recordPasses(passed, ctx.local, ctx.remote, ctx.tier, ctx.runId, ctx.head, env, writeRemote, signingKeyPem, ctx.state);
          }

          const seconds = Number(((performance.now() - t0) / 1000).toFixed(3));
          if (!anyFailed) {
            return { unit: item.unitId, status: "pass", cached: false, seconds };
          }
          const log = tailText(exit.output);
          const timedOut = exit.killed !== undefined || exit.code === 124;
          const killed = exit.code === 137 || exit.code === 143 || exit.signal !== null;
          return {
            unit: item.unitId,
            status: timedOut || killed ? "error" : "fail",
            ...(timedOut ? { error_kind: "timeout" } : killed ? { error_kind: "killed" } : {}),
            cached: false,
            seconds,
            ...(log ? { log } : {}),
          };
        }

        // Pure workspace verification tasks (`typecheck`, `knip`, `effect-types`, `lint`, `fmt`, `check`) with verdict caching.
        const wsKey = item.isCacheableWsTask
          ? workspaceTaskKey({ pkg: item.pkg, task: item.task, byName, blobs: ctx.blobs, graph: ctx.graph, globals, toolchain: wsToolchain })
          : undefined;
        if (wsKey) {
          const hits = yield* lookupHashes([wsKey], ctx.local, ctx.remote, ctx.tier, ctx.runId);
          if (hits.has(wsKey)) {
            return {
              unit: item.unitId,
              status: "pass",
              cached: true,
              seconds: Number(((performance.now() - t0) / 1000).toFixed(3)),
            };
          }
        }

        const pkgCwd = item.pkg.dir === "." ? ctx.repo : join(ctx.repo, item.pkg.dir);
        const ran = yield* exec({
          argv: [...scriptRunnerPrefix(ctx.blobs, env), item.task],
          cwd: pkgCwd,
          env,
          timeoutMs: EXEC_TIMEOUT_MS,
          idleMs: EXEC_IDLE_MS,
        }).pipe(Effect.result);
        const durationMs = Math.round(performance.now() - t0);
        const seconds = Number((durationMs / 1000).toFixed(3));
        if (ran._tag === "Failure") {
          return { unit: item.unitId, status: "error", error_kind: "tool", cached: false, seconds, log: String(ran.failure) };
        }
        const exit = ran.success;
        if (exit.code === 0) {
          if (wsKey) {
            yield* recordGenericPass(
              item.unitId,
              wsKey,
              durationMs,
              ctx.local,
              ctx.remote,
              ctx.tier,
              ctx.runId,
              ctx.head,
              env,
              writeRemote,
              undefined,
              ctx.state,
              signingKeyPem,
            );
          }
          return { unit: item.unitId, status: "pass", cached: false, seconds };
        }
        const log = tailText(exit.output);
        const timedOut = exit.killed !== undefined || exit.code === 124;
        const killed = exit.code === 137 || exit.code === 143 || exit.signal !== null;
        return {
          unit: item.unitId,
          status: timedOut || killed ? "error" : "fail",
          ...(timedOut ? { error_kind: "timeout" } : killed ? { error_kind: "killed" } : {}),
          cached: false,
          seconds,
          ...(log ? { log } : {}),
        };
      });

    const verdicts = yield* Effect.forEach(parsed, runOne, { concurrency });
    yield* ctx.saveScansIfChanged();
    return verdicts;
  });
