// The fleet check transport used by `outrun run` (run.ts): the control plane's check routes
// (`/v1/installations/:id/checks`), the local repository's patch/message/base helpers (`Repo`,
// `repoLive`, `treeOf`), and the event poller (`waitFor`).
//
// Needs OUTRUN_API_TOKEN, an installation's API token (`ort_…`), and its installation id
// (OUTRUN_INSTALLATION or --installation); OUTRUN_API, the control plane (https://api.outrun.sh). No GitHub
// token: the control plane reads the repository with its own (its GitHub App's `contents: read`), so
// OUTRUN_GITHUB_TOKEN, sent until 2026-11-19, is ignored with a warning (`ignoredGithubToken`).
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { repositoryOf, shownOrigin } from "./git.ts";

// The check protocol this client speaks (the control plane refuses another).
const CHECK_PROTOCOL = 2;

/** The fleet did not run the check (exit 3): why. */
export class NotRun extends Schema.TaggedError<NotRun>()("NotRun", { message: Schema.String }) {}

export interface CheckEvent {
  readonly seq: number;
  readonly worker: string;
  readonly step: "up" | "apply" | "shard" | "down" | "warm" | "lost";
  readonly code: number;
  readonly ms: number;
  readonly json: Readonly<Record<string, unknown>>;
  readonly log: string;
}
export interface Created {
  readonly id: string;
  readonly sha: string;
  // `sha`: the warm commit this worker starts from, when not the check's (a control plane that takes
  // one patch per base, `bases`).
  readonly workers: readonly { readonly name: string; readonly mini: string; readonly sha?: string }[];
  // What the repository's units took on their last run on the fleet (ms, by unit id): the split's
  // times (absent from a control plane before 1.6).
  readonly durations?: Readonly<Record<string, number>>;
}

// The control plane's check routes (/v1/installations/:id/checks).
export class CheckApi extends Context.Service<
  CheckApi,
  {
    // `run`: a job of `outrun run` (run.ts): its workers on Minis whose agent runs a job's script,
    // and no worker plans.
    // `main`: the commit of main the change is on (the push's base), so the fleet rebuilds warms
    // behind it (outrun 1.9.4).
    // `os`: a macOS VM (a run's `runs-on: outrun-macos-26-5-vcpu-10gb` job), else Linux.
    // `exclude`: Minis not to place a worker on (a run's cell again after its worker failed there).
    readonly create: (repo: string, workers: number, run?: boolean, main?: string, os?: "macos", exclude?: readonly string[]) => Effect.Effect<Created, NotRun>;
    // `patches`: HEAD's tree as a patch on each warm commit the workers start from (by sha);
    // `message`: the commit messages of the change (Repo `messageFrom`), the VM's commit's;
    // `change`: the push's base to HEAD (Repo `base`), absent when the clone has no remote main.
    readonly patch: (id: string, sha: string, patches: Readonly<Record<string, string>>, message: string, change?: string) => Effect.Effect<void, NotRun>;
    // `script`, `timeoutMs`: a job of `outrun run`, its script run instead of the declaration's `run`.
    readonly shards: (id: string, shards: readonly ShardRequest[]) => Effect.Effect<void, NotRun>;
    readonly events: (id: string, after: number) => Effect.Effect<readonly CheckEvent[], NotRun>;
    readonly end: (id: string) => Effect.Effect<void>;
  }
>()("outrun/cli/CheckApi") {}

export interface ShardRequest {
  readonly worker: number;
  readonly tasks: readonly string[];
  readonly script?: string;
  readonly timeoutMs?: number;
}

// The local repository: its GitHub name, and the tree checked (HEAD's, or `repoLive`'s) as a patch on a given commit.
export class Repo extends Context.Service<
  Repo,
  {
    readonly name: Effect.Effect<string, NotRun>;
    readonly patchFrom: (sha: string) => Effect.Effect<string, NotRun>;
    // The messages of the commits HEAD has and `sha` lacks, newest first: what the checks see as the
    // change's commits (a trailer such as `No-Changelog:`), as a local run reads them with git log.
    readonly messageFrom: (sha: string) => Effect.Effect<string, NotRun>;
    // The push's base: where HEAD leaves the remote's main (merge-base with origin/HEAD, else
    // origin/main or origin/master), and HEAD's tree as a patch on it; none without such a ref.
    readonly base: Effect.Effect<{ readonly sha: string; readonly change: string } | undefined, NotRun>;
  }
>()("outrun/cli/Repo") {}

const s = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

// The events until `done` says the check has what it waits for; a worker lost ends it.
export const waitFor = (id: string, from: number, done: (events: readonly CheckEvent[]) => boolean, deadline: number, since: number) =>
  Effect.gen(function* () {
    const api = yield* CheckApi;
    const seen: CheckEvent[] = [];
    let after = from;
    while (!done(seen)) {
      if (Date.now() >= deadline) return yield* new NotRun({ message: `the check took too long (over ${s(deadline - since)})` });
      // Never waits past the deadline for an answer (a poll waits up to 20 s for an event).
      const answer = yield* api.events(id, after).pipe(Effect.timeoutOption(Math.max(0, deadline - Date.now())));
      if (answer._tag === "None") continue;
      for (const event of answer.value) {
        after = Math.max(after, event.seq);
        // A worker whose `up` failed is lost at its next step (its VM destroyed): that `up` says why.
        const cause = seen.find((e) => e.worker === event.worker && e.code > 0 && (e.step === "up" || e.step === "apply"));
        if (event.step === "lost" && cause)
          return yield* new NotRun({ message: `worker ${event.worker}: ${cause.step} exit ${cause.code}: ${cause.log.slice(-1500)}` });
        if (event.step === "lost") return yield* new NotRun({ message: `worker ${event.worker} was lost: ${event.log}` });
        // A step its Mini could not finish (its VM died, its guest stopped answering): says nothing of
        // the change (a control plane before OUT-45's sent it as is, read as a failure by 1.6.0).
        if (event.code < 0) return yield* new NotRun({ message: `${event.worker} ${event.step} did not finish: ${event.log.slice(-500)}` });
        seen.push(event);
      }
    }
    return { events: seen, after };
  });

const exec = (program: string, args: readonly string[], env?: Readonly<Record<string, string>>) =>
  Effect.callback<string, NotRun>((resume) => {
    const child = spawn(program, args, { stdio: ["ignore", "pipe", "pipe"], ...(env ? { env: { ...process.env, ...env } } : {}) });
    const out: Buffer[] = [];
    let err = "";
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.on("error", (error) => resume(Effect.fail(new NotRun({ message: `${program}: ${error.message}` }))));
    child.on("close", (code) =>
      resume(
        code === 0 ? Effect.succeed(Buffer.concat(out).toString("utf8")) : Effect.fail(new NotRun({ message: `${program} ${args.join(" ")}: ${err.trim()}` })),
      ),
    );
  });

// The tree a run checks: a commit (`--ref`), or HEAD with the working tree's changes, untracked files
// included and ignored ones not, written as a tree object through a throwaway index (the real index
// untouched).
export const treeOf = (ref: string | undefined) =>
  ref
    ? exec("git", ["rev-parse", "--verify", `${ref}^{commit}`]).pipe(Effect.map((sha) => sha.trim()))
    : Effect.gen(function* () {
        const index = (yield* exec("git", ["rev-parse", "--path-format=absolute", "--git-path", "index"])).trim();
        const scratch = join(tmpdir(), `outrun-index-${process.pid}-${Date.now()}`);
        return yield* Effect.gen(function* () {
          yield* Effect.tryPromise({ try: () => copyFile(index, scratch), catch: () => new NotRun({ message: `git's index not read: ${index}` }) }).pipe(
            Effect.catchTag("NotRun", () => Effect.void),
          );
          const top = (yield* exec("git", ["rev-parse", "--show-toplevel"])).trim();
          yield* exec("git", ["-C", top, "add", "-A"], { GIT_INDEX_FILE: scratch });
          return (yield* exec("git", ["-C", top, "write-tree"], { GIT_INDEX_FILE: scratch })).trim();
        }).pipe(Effect.ensuring(Effect.sync(() => rmSync(scratch, { force: true }))));
      });

// The local repository; `head`, the tree or commit checked.
export const repoLive = (head = "HEAD") =>
  Layer.succeed(Repo, {
    name: exec("git", ["remote", "get-url", "origin"]).pipe(
      Effect.flatMap((url) => {
        const name = repositoryOf(url);
        return name ? Effect.succeed(name) : Effect.fail(new NotRun({ message: `origin is not a GitHub repository: ${shownOrigin(url)}` }));
      }),
    ),
    // The warm commit fetched if this clone lacks it; then the whole tree against it.
    patchFrom: (sha) =>
      exec("git", ["cat-file", "-e", `${sha}^{commit}`]).pipe(
        Effect.catchTag("NotRun", () => exec("git", ["fetch", "-q", "origin", sha])),
        Effect.andThen(exec("git", ["diff", "--binary", "--no-color", "--no-ext-diff", sha, head])),
      ),
    // After patchFrom, which fetched `sha` when this clone lacked it. The commits' messages: HEAD's
    // when the tree is HEAD's with uncommitted changes. `head` is then a tree (treeOf), and `git log
    // <sha>..<tree>` answers nothing with exit 0 (outrun run up to 1.9.2 sent no message, so a cell's
    // `git log` found none of the push's trailers, OUT-56): only a commit stands for the tip.
    messageFrom: (sha) =>
      exec("git", ["cat-file", "-t", head]).pipe(
        Effect.map((type) => (type.trim() === "commit" ? head : "HEAD")),
        Effect.catchTag("NotRun", () => Effect.succeed("HEAD")),
        Effect.flatMap((tip) =>
          Effect.all([
            exec("git", ["log", "--no-merges", "--format=%B", `${sha}..${tip}`]),
            exec("git", ["log", "--no-merges", "--format=%(trailers:only,unfold)", `${sha}..${tip}`]),
          ]),
        ),
        Effect.map(([bodies, trailers]) => changeMessage(bodies, trailers)),
      ),
    base: Effect.gen(function* () {
      for (const ref of ["origin/HEAD", "origin/main", "origin/master"]) {
        const sha = yield* exec("git", ["merge-base", "HEAD", ref]).pipe(Effect.catchTag("NotRun", () => Effect.succeed("")));
        if (sha.trim()) return { sha: sha.trim(), change: yield* exec("git", ["diff", "--binary", "--no-color", "--no-ext-diff", sha.trim(), head]) };
      }
      return undefined;
    }),
  });

// The control plane's bound on a check's message (control-plane checks.ts MESSAGE_MAX_CHARS).
export const MESSAGE_MAX_CHARS = 64 * 1024;

// The one commit message standing for the change's commits on the VM: their messages, newest first,
// then every trailer of them as the last paragraph, which git reads as the commit's trailers (a check
// reading `%(trailers)` of the range sees those of every commit, not only the oldest's). Cut to
// MESSAGE_MAX_CHARS, the trailers kept.
export const changeMessage = (bodies: string, trailers: string) => {
  const body = bodies.trim();
  const block = [
    ...new Set(
      trailers
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean),
    ),
  ].join("\n");
  if (!block || body.endsWith(`\n\n${block}`) || body === block) return body.slice(0, MESSAGE_MAX_CHARS);
  return `${body.slice(0, Math.max(0, MESSAGE_MAX_CHARS - block.length - 2))}\n\n${block}`.slice(0, MESSAGE_MAX_CHARS);
};

// The body of a check's patch. `patch`, the check's own commit's, for a control plane before 1.6,
// which reads no `patches`; `patches` whenever a worker starts from another commit than the check's
// (`outrun run`'s one worker may, with no patch on the check's own commit: the control plane then
// answered 404). `change`: ignored by a control plane before 1.8, whose VMs plan against the warm's commit.
export const patchBody = (sha: string, patches: Readonly<Record<string, string>>, message: string, change?: string) => ({
  patch: patches[sha] ?? "",
  ...(Object.keys(patches).some((other) => other !== sha) ? { patches } : {}),
  message,
  ...(change === undefined ? {} : { change }),
});

// OUTRUN_GITHUB_TOKEN, once sent with each check: never a person's GitHub identity to the control plane
// (2026-11-19). Still set, it is said once and sent nowhere.
export const githubTokenWarning = (command: "outrun run", env: Readonly<Record<string, string | undefined>>) =>
  env.OUTRUN_GITHUB_TOKEN ? `${command}: OUTRUN_GITHUB_TOKEN is ignored: outrun reads the repository with its own GitHub App; unset it` : undefined;

export const ignoredGithubToken = (command: "outrun run") => {
  const warning = githubTokenWarning(command, process.env);
  return warning ? Console.error(warning) : Effect.void;
};

export const checkApiLive = (api: string, installation: string, token: string) => {
  const base = `${api}/v1/installations/${installation}/checks`;
  const request = (path: string, init: { method: string; body?: unknown; headers?: Record<string, string> }, timeoutMs = 30_000) =>
    Effect.tryPromise({
      try: async (signal) => {
        const response = await fetch(`${base}${path}`, {
          method: init.method,
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...init.headers },
          ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
          signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
        });
        return { status: response.status, body: (await response.json().catch(() => ({}))) as Record<string, unknown> };
      },
      catch: (cause) => new NotRun({ message: `the control plane: ${String(cause)}` }),
    }).pipe(
      Effect.flatMap((answer) =>
        answer.status < 300
          ? Effect.succeed(answer.body)
          : Effect.fail(
              new NotRun({
                message: `${init.method} ${path || "/"}: ${answer.status} ${String(answer.body.refused ?? "")} ${String(answer.body.error ?? "")}`.trim(),
              }),
            ),
      ),
    );
  return Layer.succeed(CheckApi, {
    create: (repo, workers, run, main, os, exclude) =>
      request("", {
        method: "POST",
        // `bases`: this CLI sends a patch for each warm commit, so workers may start from several.
        body: {
          protocol: CHECK_PROTOCOL,
          repo,
          workers,
          bases: true,
          ...(run ? { run: true } : {}),
          ...(main ? { main } : {}),
          ...(os ? { os } : {}),
          ...(exclude && exclude.length > 0 ? { exclude } : {}),
        },
      }).pipe(Effect.map((body) => body as unknown as Created)),
    patch: (id, sha, patches, message, change) =>
      request(`/${id}/patch`, { method: "POST", body: patchBody(sha, patches, message, change) }).pipe(Effect.asVoid),
    shards: (id, shards) => request(`/${id}/shards`, { method: "POST", body: { shards } }).pipe(Effect.asVoid),
    events: (id, after) =>
      request(`/${id}/events?after=${after}`, { method: "GET" }, 40_000).pipe(Effect.map((body) => (body.events ?? []) as readonly CheckEvent[])),
    // The end is a courtesy: the control plane drops a check its caller left (DEMAND_STALE_MS).
    end: (id) =>
      request(`/${id}`, { method: "DELETE" }).pipe(
        Effect.asVoid,
        Effect.catchTag("NotRun", () => Effect.void),
      ),
  });
};
