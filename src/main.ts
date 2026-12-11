#!/usr/bin/env bun
import { appendFile } from "node:fs/promises";
// The outrun command.
//
//   outrun plan --out plan.json [--max-runners n] [--target s] [--start s] [--slots n]
//                                the lookups, once: how many runners the misses need (none when all
//                                hit) and which runs what; in GitHub Actions, outputs runners/matrix/misses
//   outrun test [--plan plan.json] [--shard i/n] [--slots n] [--dry-run] [--local] [--no-write]
//               [--audit fraction] [--trace file] [--only path]... [--summary file]
//   outrun lookup <command>   (GitHub outputs run, key)
//   outrun record <command> [--key k] [--since epoch-seconds] [--no-write] [--failed]
//                                the command unit's step passed: write its pass
//   outrun verdicts lookup <spec.json|->   units a script runs itself: {units: [{id, run, inputs}]} in,
//                                {tier, units: [{id, key, inputs, hit}]} out
//   outrun verdicts record <passes.json|-> [--no-write]   their passes: {passes: [{id, key, durationMs}]}
//   outrun units [--json]        every unit, its key and how many files its key holds
//   --e2e (plan, test, units)    no outrun.json: the checkout's TesterArmy e2e configs are the suites
//   outrun e2e-app-key --build <cmd> --inputs <glob>... [--cache <path>]...
//                                the key of an app the e2e workflow builds once (and its build cache's entry)
//   outrun tier restore <entry> <file> | outrun tier save <file> <entry>
//                                a file from or into the job's cache tiers ($OUTRUN_CACHE, $OUTRUN_CACHE_PROTECTED)
//   outrun junit-merge --out f <reports...>
//                                one JUnit report from several (a run's shards)
//   outrun xcode-reads --trace-dir d --build unit [--run unit]... --out file
//                                a traced xcodebuild's per-target read sets as each xcode test file's
//                                observation, for `outrun test --trace`
//   outrun report <run URL | id --repo owner/name> [--attempt n] [--json]
//                                where a run's time went: its critical path, each job's pickup, setup,
//                                work and post, its speed of light (GH_TOKEN or GITHUB_TOKEN)
//   outrun nx-cache [--port n]   Nx's self-hosted remote cache API on 127.0.0.1, stored in outrun's cache
//   outrun bazel-cache [--port n] Bazel's HTTP remote cache on 127.0.0.1, stored in outrun's cache
//
// The remote verdict cache: OUTRUN_CACHE_URL (a Turborepo remote cache, v8), OUTRUN_CACHE_TEAM
// (its namespace, "outrun" by default), and either OUTRUN_CACHE_TOKEN or, in a GitHub Actions job
// with `id-token: write`, the job's OIDC token (audience OUTRUN_CACHE_AUDIENCE, by default the
// URL). Without a URL, only this machine's cache.
import { BunServices } from "@effect/platform-bun";
import { runMain } from "@effect/platform-bun/BunRuntime";
import { Console, Effect, Exit, Option, Runtime, Schema } from "effect";
import { Argument, CliError, Command, Flag } from "effect/cli";
import pkg from "../package.json" with { type: "json" };
import { BAZEL, buildCacheApp, NX } from "./build-cache.ts";
import { DEFAULT_CACHE_URL, githubOidc, resolveRemoteCache, runnerSidecarToken } from "./cache.ts";
import { appKey, buildCacheEntry } from "./discover.ts";
import { e2eEnvLines } from "./e2e-env.ts";
import { blocking, keyUnits, lookupCommand, lookupVerdicts, plan, planCached, recordCommand, recordVerdicts, test } from "./engine.ts";
import { CacheUnavailable, FileFailed, TestsFailed, UsageInvalid } from "./errors.ts";
import { executorExpand, executorRun, type ExpandRequest, type RunRequest } from "./executor.ts";
import * as Git from "./git.ts";
import { mergeJunit, parseJunit } from "./junit.ts";
import { hashedEnv, keyedEnv, machineFingerprint } from "./machine.ts";
import { reportCommand } from "./report.ts";
import { runCommand } from "./run.ts";
import { restoreEntry, saveEntry } from "./tier.ts";
import { xcodeReads } from "./xcode-reads.ts";

const env = process.env as Readonly<Record<string, string | undefined>>;

const remoteOf = (local: boolean) =>
  local
    ? Effect.succeed(undefined)
    : resolveRemoteCache(env).pipe(
        Effect.catchTag("CacheUnavailable", (e) => Console.error(`outrun: ${e.message}; using this machine's cache only`).pipe(Effect.as(undefined))),
      );

const parseShard = (text: string) => {
  const match = /^(\d+)\/(\d+)$/.exec(text);
  return match
    ? Effect.succeed({ index: Number(match[1]), count: Number(match[2]) })
    : Effect.fail(new UsageInvalid({ message: `--shard ${text}: write it i/n (1/4)` }));
};

const runIdOf = () => env.OUTRUN_RUN_ID ?? (env.GITHUB_RUN_ID ? `${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT ?? "1"}` : `local-${crypto.randomUUID()}`);

const audit = Flag.Finite("audit").pipe(Flag.withDescription("the share of hits re-executed to check the cache, on idle capacity"), Flag.withDefault(0.01));
const local = Flag.Boolean("local").pipe(Flag.withDescription("ignore the remote cache"), Flag.withDefault(false));
const slots = Flag.Int("slots").pipe(Flag.withDescription("batches a runner runs at once (default: its CPUs)"), Flag.optional);
const only = Flag.String("only").pipe(Flag.withDescription("only the units under this path (repeatable)"), Flag.atLeast(0));

const e2e = Flag.Boolean("e2e").pipe(
  Flag.withDescription("no outrun.json: every TesterArmy e2e.config of the checkout is a suite, its tests listed by its CLI"),
  Flag.withDefault(false),
);

const config = Flag.String("config").pipe(Flag.withDescription("the configuration (default: outrun.json at the repository's root)"), Flag.optional);

const testCommand = Command.make(
  "test",
  {
    config,
    shard: Flag.String("shard").pipe(Flag.withDescription("this runner's share, i/n (1-based; with --plan, i/any)"), Flag.withDefault("1/1")),
    plan: Flag.String("plan").pipe(Flag.withDescription("run what this plan (outrun plan) assigns to this shard's index"), Flag.optional),
    slots,
    dryRun: Flag.Boolean("dry-run").pipe(Flag.withDescription("plan and print, run nothing"), Flag.withDefault(false)),
    local,
    noWrite: Flag.Boolean("no-write").pipe(Flag.withDescription("never write the remote cache"), Flag.withDefault(false)),
    audit,
    trace: Flag.String("trace").pipe(Flag.withDescription("the tracer's JSON lines for this run: read sets to record"), Flag.optional),
    summary: Flag.String("summary").pipe(Flag.withDescription("write the run's summary (JSON) there"), Flag.optional),
    only,
    e2e,
  },
  (flags) =>
    Effect.gen(function* () {
      const remote = yield* remoteOf(flags.local);
      const summary = yield* test({
        cwd: process.cwd(),
        config: Option.getOrUndefined(flags.config),
        shard: yield* parseShard(flags.shard),
        plan: Option.getOrUndefined(flags.plan),
        slots: Option.getOrUndefined(flags.slots),
        dryRun: flags.dryRun,
        remote,
        write: !flags.noWrite,
        audit: flags.audit,
        trace: Option.getOrUndefined(flags.trace),
        runId: runIdOf(),
        summary: Option.getOrUndefined(flags.summary),
        env,
        only: flags.only.length > 0 ? flags.only : undefined,
        e2e: flags.e2e,
      });
      const count = blocking(summary);
      if (count > 0) return yield* new TestsFailed({ count });
    }),
).pipe(Command.withDescription("Replay every passing verdict whose key is cached, run this runner's share of the rest in batches, record what it learned"));

const planCommand = Command.make(
  "plan",
  {
    config,
    out: Flag.String("out").pipe(Flag.withDescription("where the plan is written")),
    maxRunners: Flag.Int("max-runners").pipe(Flag.withDescription("the most runners to start (default 8; 16 with --e2e)"), Flag.optional),
    target: Flag.Finite("target").pipe(Flag.withDescription("the wall time to aim for, in seconds (default 120; 300 with --e2e)"), Flag.optional),
    start: Flag.Finite("start").pipe(
      Flag.withDescription("what starting a runner costs before its first test, in seconds (default 30; 60 with --e2e)"),
      Flag.optional,
    ),
    slots: Flag.Int("slots").pipe(Flag.withDescription("batches each runner runs at once (default 4; 1 with --e2e)"), Flag.optional),
    local,
    audit,
    only,
    e2e,
    cachedListings: Flag.Boolean("cached-listings").pipe(
      Flag.withDescription("with --e2e: never run e2e's CLI; with a config never listed with these inputs, write planned=false and no plan"),
      Flag.withDefault(false),
    ),
  },
  (flags) =>
    Effect.gen(function* () {
      yield* (flags.cachedListings ? planCached : plan)({
        cwd: process.cwd(),
        config: Option.getOrUndefined(flags.config),
        remote: yield* remoteOf(flags.local),
        runId: runIdOf(),
        env,
        audit: flags.audit,
        only: flags.only.length > 0 ? flags.only : undefined,
        out: flags.out,
        e2e: flags.e2e,
        // An e2e runner costs its pickup and setup (browsers, a simulator) and runs one CLI at a time;
        // 16 is the most macOS VMs one run takes of the fleet (outrun/skills/outrun-alpha/README.md "End-to-end tests").
        runners: {
          max: Option.getOrElse(flags.maxRunners, () => (flags.e2e ? 16 : 8)),
          targetMs: Option.getOrElse(flags.target, () => (flags.e2e ? 300 : 120)) * 1000,
          startMs: Option.getOrElse(flags.start, () => (flags.e2e ? 60 : 30)) * 1000,
          slots: Option.getOrElse(flags.slots, () => (flags.e2e ? 1 : 4)),
        },
      });
    }),
).pipe(
  Command.withDescription(
    "Standalone test planner: look every unit up once, how many runners misses need, and which runs what (pairs best with Reqfile: https://reqfile.dev)",
  ),
);

const recordCommandCommand = Command.make(
  "record",
  {
    config,
    name: Argument.String("command").pipe(Argument.withDescription("the command unit (outrun.json commands[].name)")),
    key: Flag.String("key").pipe(Flag.withDescription("the key `outrun plan` gave it (its `keys` output), when the step changed the checkout"), Flag.optional),
    since: Flag.Int("since").pipe(Flag.withDescription("when the step started (Unix seconds): its duration"), Flag.optional),
    noWrite: Flag.Boolean("no-write").pipe(Flag.withDescription("never write the remote cache"), Flag.withDefault(false)),
    failed: Flag.Boolean("failed").pipe(Flag.withDescription("the step failed (a quarantined command only)"), Flag.withDefault(false)),
    local,
  },
  (flags) =>
    Effect.gen(function* () {
      const since = Option.getOrUndefined(flags.since);
      yield* recordCommand({
        cwd: process.cwd(),
        config: Option.getOrUndefined(flags.config),
        remote: yield* remoteOf(flags.local),
        env,
        name: flags.name,
        key: Option.getOrUndefined(flags.key),
        runId: runIdOf(),
        write: !flags.noWrite,
        durationMs: since === undefined ? 0 : Date.now() - since * 1000,
        failed: flags.failed,
      });
    }),
).pipe(Command.withDescription("Write the pass of a command unit whose step just succeeded (or, quarantined, its failure)"));

const lookupCommandCommand = Command.make(
  "lookup",
  { config, name: Argument.String("command").pipe(Argument.withDescription("the command unit (outrun.json commands[].name)")), local },
  (flags) =>
    Effect.gen(function* () {
      yield* lookupCommand({
        cwd: process.cwd(),
        config: Option.getOrUndefined(flags.config),
        remote: yield* remoteOf(flags.local),
        env,
        name: flags.name,
        runId: runIdOf(),
      });
    }),
).pipe(Command.withDescription("Whether a command unit's pass is cached (GitHub outputs run and key), without the plan"));

const unitsCommand = Command.make(
  "units",
  { config, e2e, json: Flag.Boolean("json").pipe(Flag.withDefault(false)), file: Argument.String("file").pipe(Argument.variadic()) },
  (flags) =>
    Effect.gen(function* () {
      const keyed = yield* keyUnits({
        cwd: process.cwd(),
        config: Option.getOrUndefined(flags.config),
        env,
        remote: yield* remoteOf(false),
        e2e: flags.e2e,
      });
      const units = flags.file.length > 0 ? keyed.units.filter((u) => flags.file.some((f) => u.id.endsWith(f))) : keyed.units;
      for (const u of units)
        yield* Console.log(
          flags.json
            ? JSON.stringify({
                id: u.id,
                suite: u.suite.name,
                key: u.key,
                weak: u.weak,
                // What the weak key holds, to compare two runners' keys of one unit (a variable by its digest).
                runner: u.runner,
                file: u.file,
                toolchain: keyed.toolchains[u.runner] ?? "",
                env: [...keyedEnv(env, [...(keyed.config.env ?? []), ...(u.suite.env ?? [])]), ...hashedEnv(env, u.suite.hashedEnv ?? [])],
                suiteDigest: u.suiteDigest,
                candidates: u.candidates.length,
                inputs: u.inputs,
                cacheable: u.cacheable,
              })
            : `${u.key.slice(0, 16)} ${String(u.inputs.length).padStart(5)} ${u.id}`,
        );
      yield* Console.error(
        `outrun: ${keyed.units.length} units (${Object.entries(keyed.phases)
          .map(([k, v]) => `${k} ${Math.round(v)} ms`)
          .join(", ")})`,
      );
    }),
).pipe(Command.withDescription("Every unit with its key and how many files the key holds"));

/** A build tool's remote cache protocol on 127.0.0.1, stored in outrun's cache (build-cache.ts). */
const buildCacheCommand = (protocol: typeof NX, port: number, description: string) =>
  Command.make(protocol.name, { port: Flag.Int("port").pipe(Flag.withDescription("the port on 127.0.0.1"), Flag.withDefault(port)) }, (flags) =>
    Effect.gen(function* () {
      const url = (env.OUTRUN_CACHE_URL ?? DEFAULT_CACHE_URL).replace(/\/$/, "");
      const fixed = env.OUTRUN_CACHE_TOKEN;
      const token = fixed
        ? Effect.succeed(fixed)
        : env.ACTIONS_ID_TOKEN_REQUEST_URL && env.ACTIONS_ID_TOKEN_REQUEST_TOKEN
          ? githubOidc(env.OUTRUN_CACHE_AUDIENCE ?? url, env).pipe(
              Effect.flatMap((t) => (t ? Effect.succeed(t) : Effect.fail(new CacheUnavailable({ message: "no OIDC token (id-token: write?)" })))),
            )
          : runnerSidecarToken(env).pipe(
              Effect.flatMap((s) =>
                s
                  ? Effect.succeed(s.token)
                  : Effect.fail(new CacheUnavailable({ message: "no cache token (set `permissions: id-token: write` or OUTRUN_CACHE_TOKEN)" })),
              ),
            );
      const app = buildCacheApp(protocol, { url, team: env.OUTRUN_CACHE_TEAM ?? "outrun", token });
      // Bun closes a connection idle for 10 s by default, before a slow cache answers: Nx then fails
      // the run ("Failed to send request", TanStack/query, ARK-81). 255 s is Bun's maximum, above
      // the cache client's own timeout.
      const server = Bun.serve({ hostname: "127.0.0.1", port: flags.port, fetch: app.fetch, maxRequestBodySize: 2 ** 31, idleTimeout: 255 });
      yield* Console.error(`outrun ${protocol.name}: listening on http://127.0.0.1:${server.port} (team ${env.OUTRUN_CACHE_TEAM ?? "outrun"})`);
      return yield* Effect.never;
    }),
  ).pipe(Command.withDescription(description));

const nxCacheCommand = buildCacheCommand(NX, 7070, "Serve Nx's self-hosted remote cache API from outrun's cache");
const bazelCacheCommand = buildCacheCommand(BAZEL, 7071, "Serve Bazel's HTTP remote cache from outrun's cache");

const xcodeReadsCommand = Command.make(
  "xcode-reads",
  {
    config,
    traceDir: Flag.String("trace-dir").pipe(Flag.withDescription("the tracer's output folder (reads.jsonl, and targets.jsonl from OUTRUN_TRACE_MODULES=1)")),
    build: Flag.String("build").pipe(Flag.withDescription("the tracer unit that built for testing")),
    run: Flag.String("run").pipe(Flag.withDescription("a tracer unit that ran the tests (repeatable)"), Flag.atLeast(0)),
    out: Flag.String("out").pipe(Flag.withDescription("where the observations are written (JSON lines)")),
  },
  (flags) =>
    xcodeReads({
      cwd: process.cwd(),
      config: Option.getOrUndefined(flags.config),
      traceDir: flags.traceDir,
      build: flags.build,
      runs: flags.run,
      out: flags.out,
    }),
).pipe(Command.withDescription("Each xcode test file's observation from a traced build's per-target read sets"));

const junitMergeCommand = Command.make(
  "junit-merge",
  {
    out: Flag.String("out").pipe(Flag.withDescription("where the merged report is written")),
    name: Flag.String("name").pipe(Flag.withDescription("the report's name"), Flag.withDefault("outrun")),
    reports: Argument.String("report").pipe(Argument.withDescription("JUnit reports (a missing one is skipped)"), Argument.variadic()),
  },
  (flags) =>
    Effect.gen(function* () {
      const texts = yield* Effect.forEach(flags.reports, (path) =>
        Effect.tryPromise({
          try: async () => ((await Bun.file(path).exists()) ? await Bun.file(path).text() : ""),
          catch: () => new FileFailed({ message: `${path}: unreadable` }),
        }),
      );
      const merged = mergeJunit(texts, flags.name);
      yield* Effect.tryPromise({
        try: () => Bun.write(flags.out, merged),
        catch: () => new FileFailed({ message: `${flags.out}: not writable` }),
      });
      // On stdout, a summary in Markdown (a job's $GITHUB_STEP_SUMMARY).
      const files = [...parseJunit(merged)].filter(([file]) => file !== "run");
      const failed = files.filter(([, r]) => r.failures > 0);
      const lines = [
        `### ${flags.name}`,
        "",
        `${files.length} test files from ${texts.filter(Boolean).length} reports, ${failed.length} failed.`,
        ...failed.map(([file, r]) => `- ❌ \`${file}\`: ${r.failures} of ${r.tests} tests failed`),
      ];
      yield* Console.log(lines.join("\n"));
    }),
).pipe(Command.withDescription("One JUnit report from several: a run's shards, merged for its summary"));

const e2eEnvCommand = Command.make("e2e-env", {}, () =>
  Effect.gen(function* () {
    const result = e2eEnvLines(env.VARIABLES ?? "", env.NAMES ?? "", env.SECRETS ?? "", `OUTRUN_EOF_${crypto.randomUUID()}`);
    if (result instanceof UsageInvalid) return yield* result;
    // Masked before anything else runs: the runner reads workflow commands on stderr too, and stdout is $GITHUB_ENV.
    for (const value of result.masks) yield* Console.error(`::add-mask::${value}`);
    if (result.lines) yield* Console.log(result.lines.replace(/\n$/, ""));
  }),
).pipe(
  Command.withDescription(
    "$GITHUB_ENV's lines for the e2e workflow: VARIABLES (NAME=value per line), the secrets NAMES lists and the NAME=value lines of the `env` secret, read from SECRETS (the secrets context as JSON); each secret value is masked on stderr first",
  ),
);

const e2eAppKeyCommand = Command.make(
  "e2e-app-key",
  {
    build: Flag.String("build").pipe(Flag.withDescription("the command that builds the app")),
    inputs: Flag.String("inputs").pipe(
      Flag.withDescription("a glob of the files the build reads, from the root; `!glob` excludes (repeatable)"),
      Flag.atLeast(1),
    ),
    cache: Flag.String("cache").pipe(
      Flag.withDescription("a folder the build keeps its own cache in, from the root (repeatable): writes `cache=<entry>`, its tier entry"),
      Flag.atLeast(0),
    ),
  },
  (flags) =>
    Effect.gen(function* () {
      const repo = yield* Git.root(process.cwd());
      const blobs = yield* Git.blobs(repo);
      const machine = machineFingerprint(env, []);
      const key = appKey(blobs, flags.build, flags.inputs, machine);
      const lines = [`key=${key}`, ...(flags.cache.length > 0 ? [`cache=${buildCacheEntry(flags.build, flags.cache, machine)}`] : [])];
      yield* toOutput(lines);
      yield* Console.log(key);
    }),
).pipe(
  Command.withDescription(
    "The key of an app built once per e2e run (its build command, the machine, its inputs' content): the cache's key and OUTRUN_E2E_APP; with --cache, its build cache's entry",
  ),
);

/** Appends `name=value` lines to the step's outputs ($GITHUB_OUTPUT), when there is one. */
const toOutput = (lines: readonly string[]) =>
  Effect.gen(function* () {
    const output = env.GITHUB_OUTPUT;
    if (!output) return;
    yield* Effect.tryPromise({
      try: () => appendFile(output, lines.map((l) => `${l}\n`).join("")),
      catch: () => new FileFailed({ message: `${output}: not writable` }),
    });
  });

const tierRestoreCommand = Command.make("restore", { entry: Argument.String("entry"), file: Argument.String("file") }, (args) =>
  Effect.gen(function* () {
    const from = yield* restoreEntry(env, args.entry, args.file);
    yield* toOutput([`hit=${from !== undefined}`]);
    yield* Console.error(from ? `outrun: ${args.entry} from the ${from === "own" ? "job's" : "protected"} tier` : `outrun: ${args.entry} is in no tier`);
  }),
).pipe(Command.withDescription("Copies an entry of the job's cache tiers to a file (the job's own, then the protected); writes hit=true|false"));

const tierSaveCommand = Command.make("save", { file: Argument.String("file"), entry: Argument.String("entry") }, (args) =>
  Effect.gen(function* () {
    const saved = yield* saveEntry(env, args.file, args.entry);
    yield* Console.error(saved ? `outrun: ${args.entry} saved into the job's tier` : `outrun: no cache tier on this runner; ${args.entry} not saved`);
  }),
).pipe(Command.withDescription("Saves a file as an entry of the job's own cache tier, promoted to the tier after the job"));

// `outrun verdicts`: the cache for units a script runs itself (OUT-56: a presubmit's Dart files and
// backend packages), each a command unit given in JSON rather than in outrun.json.
const VerdictsSpec = Schema.Struct({
  units: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      /** Part of the key: the command the script runs and its toolchain's version. */
      run: Schema.String,
      /** Globs from the root whose content is the key (`!glob` excludes). */
      inputs: Schema.Array(Schema.String),
      env: Schema.optional(Schema.Array(Schema.String)),
    }),
  ),
  trustedRef: Schema.optional(Schema.String),
});
const VerdictsPasses = Schema.Struct({
  passes: Schema.Array(Schema.Struct({ id: Schema.String, key: Schema.String, durationMs: Schema.Finite })),
  trustedRef: Schema.optional(Schema.String),
});
const readJson = <S extends Schema.Top>(schema: S, path: string) =>
  Effect.gen(function* () {
    const text = yield* Effect.tryPromise({
      try: () => (path === "-" ? Bun.stdin.text() : Bun.file(path).text()),
      catch: () => new FileFailed({ message: `${path}: unreadable` }),
    });
    return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(text).pipe(
      Effect.mapError((e) => new UsageInvalid({ message: `${path}: ${e.message}` })),
    );
  });

const verdictsLookupCommand = Command.make(
  "lookup",
  { spec: Argument.String("spec").pipe(Argument.withDescription("{units: [{id, run, inputs}]} as JSON, a file or - for stdin")), local },
  (flags) =>
    Effect.gen(function* () {
      const spec = yield* readJson(VerdictsSpec, flags.spec);
      const result = yield* lookupVerdicts({
        cwd: process.cwd(),
        env,
        remote: yield* remoteOf(flags.local),
        commands: spec.units.map((u) => ({ name: u.id, run: u.run, inputs: u.inputs, ...(u.env ? { env: u.env } : {}) })),
        runId: runIdOf(),
        ...(spec.trustedRef ? { trustedRef: spec.trustedRef } : {}),
      });
      yield* Console.log(JSON.stringify(result));
      const hits = result.units.filter((u) => u.hit).length;
      yield* Console.error(`outrun: ${result.units.length} units, ${hits} hit, ${result.units.length - hits} to run (tier ${result.tier})`);
    }),
).pipe(Command.withDescription("Whether each unit a script runs has a cached pass: prints {tier, units: [{id, key, inputs, hit}]}"));

const verdictsRecordCommand = Command.make(
  "record",
  {
    passes: Argument.String("passes").pipe(Argument.withDescription("{passes: [{id, key, durationMs}]} as JSON, a file or - for stdin")),
    noWrite: Flag.Boolean("no-write").pipe(Flag.withDescription("never write the remote cache"), Flag.withDefault(false)),
    local,
  },
  (flags) =>
    Effect.gen(function* () {
      const given = yield* readJson(VerdictsPasses, flags.passes);
      const result = yield* recordVerdicts({
        cwd: process.cwd(),
        env,
        remote: yield* remoteOf(flags.local),
        passes: given.passes,
        runId: runIdOf(),
        write: !flags.noWrite,
        ...(given.trustedRef ? { trustedRef: given.trustedRef } : {}),
      });
      yield* Console.error(`outrun: ${result.recorded} pass(es) recorded (tier ${result.tier}${result.refused ? `, ${result.refused} refused remotely` : ""})`);
    }),
).pipe(Command.withDescription("Write the passes of units a script ran, under the keys `outrun verdicts lookup` gave"));

const verdictsCommand = Command.make("verdicts").pipe(
  Command.withDescription("The verdict cache for units a script runs itself (a test file, a package): lookup, then record the passes"),
  Command.withSubcommands([verdictsLookupCommand, verdictsRecordCommand]),
);

const tierCommand = Command.make("tier").pipe(
  Command.withDescription("Files in the job's cache tiers on outrun's Mac runners ($OUTRUN_CACHE, $OUTRUN_CACHE_PROTECTED)"),
  Command.withSubcommands([tierRestoreCommand, tierSaveCommand]),
);

const executorCommand = Command.make(
  "executor",
  {
    verb: Argument.String("verb").pipe(Argument.withDescription("Reqfile executor verb: expand or run (JSON on stdin, or pass units/tasks as arguments)")),
    units: Argument.String("units").pipe(
      Argument.withDescription("Optional units for `run` (e.g. `//#test`) or tasks for `expand` (e.g. `test`), skipping stdin JSON"),
      Argument.atLeast(0),
    ),
  },
  ({ verb, units }) =>
    Effect.gen(function* () {
      if (verb === "run" && units.length > 0) {
        const verdicts = yield* executorRun({ layer: "ci", units }, process.cwd(), env);
        let failed = 0;
        for (const v of verdicts) {
          yield* Console.log(JSON.stringify(v));
          if (v.status !== "pass") {
            failed++;
            if (v.log) yield* Console.error(v.log);
          }
        }
        if (failed > 0) return yield* new TestsFailed({ count: failed });
        return;
      }
      if (verb === "expand" && units.length > 0) {
        const expanded = yield* executorExpand({ tasks: units }, process.cwd(), env);
        for (const u of expanded) yield* Console.log(JSON.stringify(u));
        return;
      }
      const raw = yield* Effect.tryPromise({
        try: () => Bun.stdin.text(),
        catch: (e) => new FileFailed({ message: `stdin: ${e instanceof Error ? e.message : String(e)}` }),
      });
      const trimmed = raw.trim();
      if (verb === "expand") {
        const req = (trimmed ? JSON.parse(trimmed) : { tasks: [] }) as ExpandRequest;
        const expanded = yield* executorExpand(req, process.cwd(), env);
        for (const u of expanded) yield* Console.log(JSON.stringify(u));
        return;
      }
      if (verb === "run") {
        const req = (trimmed ? JSON.parse(trimmed) : { layer: "presubmit", units: [] }) as RunRequest;
        const verdicts = yield* executorRun(req, process.cwd(), env);
        for (const v of verdicts) yield* Console.log(JSON.stringify(v));
        return;
      }
      return yield* Effect.fail(new UsageInvalid({ message: `unknown executor verb "${verb}": expected "expand" or "run"` }));
    }),
).pipe(Command.withDescription("Reqfile external executor (expand + run JSONL contract, or direct CLI units) with test-file-grain verdict caching"));

const outrun = Command.make("outrun").pipe(
  Command.withDescription(
    "outrun's CI compute & runner CLI: works standalone, and pairs best with Reqfile (https://reqfile.dev) for change-impact planning and verification",
  ),
  Command.withSubcommands([
    planCommand,
    testCommand,
    lookupCommandCommand,
    recordCommandCommand,
    unitsCommand,
    xcodeReadsCommand,
    nxCacheCommand,
    bazelCacheCommand,
    junitMergeCommand,
    e2eEnvCommand,
    e2eAppKeyCommand,
    tierCommand,
    verdictsCommand,
    executorCommand,
    runCommand,
    reportCommand,
  ]),
);

// The CLI boundary: failing tests exit 1; a refusal is one line on stderr and exit 2 (as a usage
// error printed by Effect CLI); a defect is left to runMain, which prints the Cause.
const main = Command.run(outrun, { version: pkg.version }).pipe(
  Effect.as(0),
  Effect.catchTags({
    TestsFailed: (e) => Console.error(`outrun: ${e.count} failed`).pipe(Effect.as(1)),
    ConfigInvalid: (e) => Console.error(`outrun: ${e.message}`).pipe(Effect.as(2)),
    GitFailed: (e) => Console.error(`outrun: ${e.message}`).pipe(Effect.as(2)),
    SpawnFailed: (e) => Console.error(`outrun: ${e.message}`).pipe(Effect.as(2)),
    FileFailed: (e) => Console.error(`outrun: ${e.message}`).pipe(Effect.as(2)),
    UsageInvalid: (e) => Console.error(`outrun: ${e.message}`).pipe(Effect.as(2)),
    RunFailed: () => Effect.succeed(1),
    RunRefused: (e) => Console.error(`outrun run: refused before anything ran:\n${e.message}`).pipe(Effect.as(2)),
    NotRun: (e) => Console.error(`outrun: not run on the fleet: ${e.message}`).pipe(Effect.as(3)),
    ReportFailed: (e) => Console.error(`outrun report: ${e.message}`).pipe(Effect.as(1)),
  }),
  Effect.catchIf(CliError.isCliError, () => Effect.succeed(2)),
  Effect.provide(BunServices.layer),
);

// effect-lint-allow no-run-outside-boundary: the CLI's entry point.
runMain(main, {
  teardown: (exit, onExit) => (Exit.isSuccess(exit) && typeof exit.value === "number" ? onExit(exit.value) : Runtime.defaultTeardown(exit, onExit)),
});
