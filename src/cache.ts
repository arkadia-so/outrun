// The verdict cache, on Turborepo's remote cache protocol (v8): a passing unit's key is stored
// as an artifact, so any later run with the same key replays the pass. Each artifact carries its
// duration (x-artifact-duration) and a tag (x-artifact-tag) naming the run that wrote it; one
// batch query (POST /v8/artifacts) answers for 100 keys at once with both.
//
// Trust tiers are the server's: a run on the repository's main branch writes the shared level,
// any other run (a pull request, a branch, a fork) its own, which main never reads, and a
// developer's machine never writes what CI replays. The client only sends who it is: a GitHub
// Actions job its OIDC token, anything else a token from the environment.
//
// The artifacts: a unit's verdict (keyed by a strong key: present = passed, its body the Verdict
// record), its timing (keyed by its id and toolchain: the last duration measured, whatever the
// key), its quarantine marker, a suite's divergence marker and a suite's traced read sets. Tags
// (verdict.ts) carry the writing run, the time and the tier, so the batch query alone decides.
//
// Durations are one artifact per unit rather than one record per package: shards of a run write
// them at once, and per-unit artifacts need no merge (a lost merge would only cost balance).
import { mkdir } from "node:fs/promises";
import { Effect, Schedule } from "effect";
import { CacheUnavailable, FileFailed } from "./errors.ts";
import { type Remote, request, UPSTREAM_CONCURRENCY } from "./upstream.ts";

export interface CacheEntry {
  readonly durationMs: number;
  readonly tag: string;
}

// The most hashes the server's batch query answers for (platform/turbo-cache MAX_QUERY). The client
// asks for that many at once: a lookup is bound by its round trips, since it may have only
// UPSTREAM_CONCURRENCY requests in flight (upstream.ts: wider bursts of new connections lose SYNs
// on the fleet). Measured on opencode's plan (ARK-81, 2026-11-06, ~3,950 hashes): in 10-hash
// queries, 395 requests took 48-67 s, each 0.13 s (p50) in the Worker and 0.6-1.0 s more outside it.
const QUERY_SIZE = 100;
// A 100-hash query heads up to 200 objects in parallel inside the Worker, and may decide its
// caller's access first (up to 5 s, outrun/control-plane verdict-cache.ts): more than a request's
// default 20 s, and a query that times out costs its hashes, so up to a hundred units run again.
const QUERY_TIMEOUT_MS = 60_000;
const PUT_BATCH_SIZE = 100;
const PUT_BATCH_MAX_ITEM_BYTES = 64 * 1024;
const PUT_BATCH_MAX_BODY_BYTES = 2 * 1024 * 1024;
const PUT_BATCH_TIMEOUT_MS = 30_000;
const OIDC_TIMEOUT_MS = 10_000;

/** Pure: an answer worth asking again: the server or its storage was busy or briefly unreachable, not a refusal. */
const transient = (status: number) => status === 429 || status >= 500;
const retryable = (error: CacheUnavailable) => error.status === undefined || transient(error.status);

const sha256 = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
/** The artifact holding a unit's last measured duration. */
export const timingKey = (unitId: string, toolchain: string) => sha256(`outrun-timing-1\n${toolchain}\n${unitId}`);

/** The artifact marking a unit as flaky (quarantined): present and fresh = quarantined. */
export const quarantineKey = (unitId: string, toolchain: string) => sha256(`outrun-quarantine-1\n${toolchain}\n${unitId}`);
/** The artifact marking a suite whose audited verdict diverged: its verdicts are not replayed while fresh. */
export const divergenceKey = (suite: string, toolchain: string) => sha256(`outrun-diverged-1\n${toolchain}\n${suite}`);
/** The artifact holding a suite's traced read sets (keys.ts). */
export const readSetsKey = (suite: string, toolchain: string) => sha256(`outrun-readsets-1\n${toolchain}\n${suite}`);

/** The entries of these artifacts (null when absent), from the batch query. */
export const query = (remote: Remote, hashes: readonly string[]) =>
  Effect.gen(function* () {
    const chunks: string[][] = [];
    for (let i = 0; i < hashes.length; i += QUERY_SIZE) chunks.push(hashes.slice(i, i + QUERY_SIZE));
    const answers = yield* Effect.forEach(
      chunks,
      (chunk) =>
        request(
          remote,
          "/v8/artifacts",
          { method: "POST", body: JSON.stringify({ hashes: chunk }), headers: { "content-type": "application/json" } },
          QUERY_TIMEOUT_MS,
        ).pipe(
          Effect.flatMap((response) =>
            response.ok
              ? Effect.try({
                  try: () => JSON.parse(new TextDecoder().decode(response.body)) as Record<string, { taskDurationMs?: number; tag?: string } | null>,
                  catch: () => new CacheUnavailable({ message: "the batch query's answer is not JSON" }),
                })
              : Effect.fail(new CacheUnavailable({ message: `the batch query answered ${response.status}`, status: response.status })),
          ),
          // Transient 503/429/network errors are retried with exponential backoff; a chunk still
          // unanswered is only these hashes missing, not the whole lookup.
          Effect.retry({ times: 3, while: retryable, schedule: Schedule.exponential("250 millis") }),
          Effect.result,
        ),
      { concurrency: UPSTREAM_CONCURRENCY },
    ).pipe(
      Effect.flatMap((results) => {
        const ok = results.flatMap((r) => (r._tag === "Success" ? [r.success] : []));
        const failed = results.find((r) => r._tag === "Failure");
        return ok.length === 0 && failed?._tag === "Failure" ? Effect.fail(failed.failure) : Effect.succeed(ok);
      }),
    );
    const out = new Map<string, CacheEntry>();
    for (const answer of answers)
      for (const [hash, entry] of Object.entries(answer)) if (entry) out.set(hash, { durationMs: entry.taskDurationMs ?? 0, tag: entry.tag ?? "" });
    return out;
  });

export interface Put {
  readonly hash: string;
  readonly body: string;
  readonly durationMs: number;
  readonly tag: string;
}

/** An artifact's body, or undefined when absent. */
export const get = (remote: Remote, hash: string, timeoutMs?: number) =>
  request(remote, `/v8/artifacts/${hash}`, { method: "GET" }, timeoutMs).pipe(
    Effect.flatMap((response) =>
      response.status === 404
        ? Effect.succeed(undefined)
        : response.ok
          ? Effect.succeed(new TextDecoder().decode(response.body))
          : Effect.fail(new CacheUnavailable({ message: `GET ${hash} answered ${response.status}` })),
    ),
  );

export interface Refused {
  /** How many writes the server did not take. */
  readonly count: number;
  /** Their last answers' statuses, "503 ×2" ("unreachable" for no answer), for the log line that reports them. */
  readonly statuses: string;
}

const putSingle = (remote: Remote, puts: readonly Put[]) =>
  Effect.forEach(
    puts,
    (p) =>
      request(remote, `/v8/artifacts/${p.hash}`, {
        method: "PUT",
        body: p.body,
        headers: {
          "content-type": "application/octet-stream",
          "content-length": String(new TextEncoder().encode(p.body).byteLength),
          "x-artifact-duration": String(Math.max(0, Math.round(p.durationMs))),
          "x-artifact-tag": p.tag,
        },
      }).pipe(
        Effect.flatMap((response) =>
          transient(response.status)
            ? Effect.fail(new CacheUnavailable({ message: `PUT answered ${response.status}`, status: response.status }))
            : Effect.succeed(response),
        ),
        Effect.retry({ times: 3, schedule: Schedule.exponential("250 millis") }),
        Effect.map((response) => (response.ok ? undefined : String(response.status))),
        Effect.catchTag("CacheUnavailable", (e) => Effect.succeed(e.status === undefined ? "unreachable" : String(e.status))),
      ),
    { concurrency: UPSTREAM_CONCURRENCY },
  );

const packBatchChunks = (puts: readonly Put[]): { readonly batches: Put[][]; readonly large: Put[] } => {
  const encoder = new TextEncoder();
  const batches: Put[][] = [];
  const large: Put[] = [];
  let current: Put[] = [];
  let currentBytes = 16;

  for (const p of puts) {
    const bodyBytes = encoder.encode(p.body).byteLength;
    if (bodyBytes > PUT_BATCH_MAX_ITEM_BYTES) {
      large.push(p);
      continue;
    }
    // Conservative upper bound for JSON escaping + metadata overhead per item.
    const itemEstimate = bodyBytes + encoder.encode(p.tag).byteLength + p.hash.length + 96;
    if (current.length > 0 && (current.length >= PUT_BATCH_SIZE || currentBytes + itemEstimate > PUT_BATCH_MAX_BODY_BYTES)) {
      batches.push(current);
      current = [];
      currentBytes = 16;
    }
    current.push(p);
    currentBytes += itemEstimate;
  }
  if (current.length > 0) batches.push(current);
  return { batches, large };
};

interface BatchResponsePayload {
  readonly saved?: readonly string[];
  readonly refused?: Readonly<Record<string, string>>;
}

const parseBatchPayload = (body: Uint8Array): BatchResponsePayload | undefined => {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(body));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const obj = parsed as { saved?: unknown; refused?: unknown };
    if (!Array.isArray(obj.saved)) return undefined;
    return {
      saved: obj.saved.filter((h): h is string => typeof h === "string"),
      refused: obj.refused && typeof obj.refused === "object" && !Array.isArray(obj.refused) ? (obj.refused as Record<string, string>) : {},
    };
  } catch {
    return undefined;
  }
};

const sendBatch = (remote: Remote, items: readonly Put[]) =>
  request(
    remote,
    "/v8/artifacts/put",
    {
      method: "POST",
      body: JSON.stringify({
        items: items.map((p) => ({
          hash: p.hash,
          body: p.body,
          durationMs: Math.max(0, Math.round(p.durationMs)),
          tag: p.tag,
        })),
      }),
      headers: { "content-type": "application/json" },
    },
    PUT_BATCH_TIMEOUT_MS,
  ).pipe(
    Effect.flatMap((response) =>
      transient(response.status)
        ? Effect.fail(new CacheUnavailable({ message: `POST /v8/artifacts/put answered ${response.status}`, status: response.status }))
        : Effect.succeed(response),
    ),
    Effect.retry({ times: 3, schedule: Schedule.exponential("250 millis") }),
  );

const putBatchChunk = (remote: Remote, chunk: readonly Put[]): Effect.Effect<readonly (string | undefined)[]> =>
  Effect.gen(function* () {
    const statuses = new Map<string, string | undefined>();
    let pending: Put[] = [...chunk];

    for (let attempt = 0; attempt <= 3 && pending.length > 0; attempt++) {
      if (attempt > 0) yield* Effect.sleep(`${250 * 2 ** (attempt - 1)} millis`);
      const res = yield* sendBatch(remote, pending).pipe(Effect.result);
      if (res._tag === "Failure") {
        const label = res.failure.status === undefined ? "unreachable" : String(res.failure.status);
        for (const p of pending) statuses.set(p.hash, label);
        break;
      }
      const response = res.success;
      // Standard Turborepo v8 servers without batch PUT answer 404 or 405: fall back transparently.
      if (response.status === 404 || response.status === 405) {
        return yield* putSingle(remote, chunk);
      }
      const payload = parseBatchPayload(response.body);
      if (!response.ok) {
        for (const p of pending) statuses.set(p.hash, payload?.refused?.[p.hash] ?? String(response.status));
        break;
      }
      if (!payload) {
        return yield* putSingle(remote, chunk);
      }
      const savedSet = new Set(payload.saved ?? []);
      const nextPending: Put[] = [];
      for (const p of pending) {
        if (savedSet.has(p.hash)) {
          statuses.set(p.hash, undefined);
          continue;
        }
        const reason = payload.refused?.[p.hash] ?? "503";
        const numeric = Number(reason);
        if (Number.isFinite(numeric) && transient(numeric) && attempt < 3) {
          nextPending.push(p);
        } else {
          statuses.set(p.hash, reason);
        }
      }
      pending = nextPending;
    }

    return chunk.map((p) => statuses.get(p.hash));
  });

/**
 * Stores artifacts; returns what the server refused (reported, not fatal: a cache). Small artifacts
 * (<= 64 KiB) are sent in batches to POST /v8/artifacts/put with transparent fallback to individual
 * PUT /v8/artifacts/:hash when the server returns 404/405. Transient answers (503, 429, network)
 * are retried with exponential backoff.
 */
export const put = (remote: Remote, puts: readonly Put[]) => {
  if (puts.length === 0) return Effect.succeed<Refused>({ count: 0, statuses: "" });
  const { batches, large } = packBatchChunks(puts);
  return Effect.gen(function* () {
    const batchAnswers = yield* Effect.forEach(batches, (chunk) => putBatchChunk(remote, chunk), { concurrency: UPSTREAM_CONCURRENCY });
    const largeAnswers = large.length > 0 ? yield* putSingle(remote, large) : [];
    const answers = [...batchAnswers.flat(), ...largeAnswers];
    const counts = new Map<string, number>();
    for (const a of answers) if (a !== undefined) counts.set(a, (counts.get(a) ?? 0) + 1);
    return {
      count: [...counts.values()].reduce((a, b) => a + b, 0),
      statuses: [...counts].map(([s, n]) => (n > 1 ? `${s} ×${n}` : s)).join(", "),
    } satisfies Refused;
  });
};

/** Default outrun verdict-cache URL used when credentials are available and `OUTRUN_CACHE_URL` is unset. */
export const DEFAULT_CACHE_URL = "https://cache.outrun.sh";

const isPrivateSidecarHost = (hostname: string): boolean => {
  const h = hostname.toLowerCase();
  if (h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]" || h === "cache.outrun.internal") return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  const m = /^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(h);
  return m !== null && Number(m[1]) >= 16 && Number(m[1]) <= 31;
};

/**
 * Asks the outrun runner's local cache sidecar (`ACTIONS_RESULTS_URL`, when it points to a local/private
 * address rather than GitHub's hosted results API) for a repo+tier-scoped verdict-cache token.
 * Lets workflows on outrun runners use `cache.outrun.sh` with zero YAML (`OUTRUN_CACHE_URL` / `id-token: write`).
 */
export const runnerSidecarToken = (env: Readonly<Record<string, string | undefined>>) =>
  Effect.gen(function* () {
    const base = env.ACTIONS_RESULTS_URL?.trim();
    if (!base) return undefined;
    let target: string;
    try {
      const parsed = new URL(base);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
      if (!isPrivateSidecarHost(parsed.hostname)) return undefined;
      target = new URL("/outrun/verdict-token", parsed).toString();
    } catch {
      return undefined;
    }
    const response = yield* Effect.tryPromise({
      try: (signal) => fetch(target, { signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]) }),
      catch: () => new CacheUnavailable({ message: "runner sidecar unreachable" }),
    }).pipe(Effect.catchTag("CacheUnavailable", () => Effect.succeed(undefined)));
    if (!response?.ok) return undefined;
    const body = yield* Effect.tryPromise({
      try: () => response.json() as Promise<{ token?: unknown; url?: unknown }>,
      catch: () => new CacheUnavailable({ message: "runner sidecar answer is not JSON" }),
    }).pipe(Effect.catchTag("CacheUnavailable", () => Effect.succeed(undefined)));
    if (typeof body?.token !== "string" || !body.token) return undefined;
    const url = typeof body.url === "string" && body.url ? body.url.replace(/\/$/, "") : DEFAULT_CACHE_URL;
    return { token: body.token, url };
  });

/**
 * Resolves the remote verdict-cache `{ url, team, token }` from the environment:
 * - Explicit `OUTRUN_CACHE_URL=""` opts out of remote caching.
 * - Explicit `OUTRUN_CACHE_TOKEN` (or `TURBO_TOKEN` when `acceptTurbo` is true) defaults `url` to `https://cache.outrun.sh`.
 * - GitHub OIDC (`ACTIONS_ID_TOKEN_REQUEST_URL` + `id-token: write`) defaults `url` to `https://cache.outrun.sh`.
 * - On outrun runners without `id-token: write`, falls back to the slot's local sidecar (`/outrun/verdict-token`).
 * - When `OUTRUN_CACHE_URL` was explicitly set and no auth succeeded, reports `CacheUnavailable` (never silently cold).
 */
export const resolveRemoteCache = (
  env: Readonly<Record<string, string | undefined>>,
  options?: { readonly acceptTurbo?: boolean },
): Effect.Effect<Remote | undefined, CacheUnavailable> =>
  Effect.gen(function* () {
    const explicitUrl = env.OUTRUN_CACHE_URL !== undefined ? env.OUTRUN_CACHE_URL.trim().replace(/\/$/, "") : undefined;
    if (explicitUrl === "") return undefined;
    const turboUrl = options?.acceptTurbo ? env.TURBO_API?.trim().replace(/\/$/, "") || undefined : undefined;
    const configuredUrl = explicitUrl || turboUrl;
    const team = env.OUTRUN_CACHE_TEAM ?? (options?.acceptTurbo ? env.TURBO_TEAM : undefined) ?? "outrun";

    const fixedToken = env.OUTRUN_CACHE_TOKEN ?? (options?.acceptTurbo ? env.TURBO_TOKEN : undefined);
    if (fixedToken) return { url: configuredUrl ?? DEFAULT_CACHE_URL, team, token: fixedToken };

    const url = configuredUrl ?? DEFAULT_CACHE_URL;
    if (env.ACTIONS_ID_TOKEN_REQUEST_URL && env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
      const oidc = yield* githubOidc(env.OUTRUN_CACHE_AUDIENCE ?? url, env);
      if (oidc) return { url, team, token: oidc };
    }

    const sidecar = yield* runnerSidecarToken(env);
    if (sidecar) return { url: configuredUrl ?? sidecar.url, team, token: sidecar.token };

    if (configuredUrl) {
      return yield* new CacheUnavailable({
        message: "no GitHub OIDC token (set `permissions: id-token: write` on the job, or OUTRUN_CACHE_TOKEN)",
      });
    }
    return undefined;
  });

/** A GitHub Actions job's OIDC token for the cache's audience (needs `permissions: id-token: write`). */
export const githubOidc = (audience: string, env: Readonly<Record<string, string | undefined>>) =>
  Effect.gen(function* () {
    const url = env.ACTIONS_ID_TOKEN_REQUEST_URL;
    const token = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
    // Said, never silent: a workflow without `id-token: write` would otherwise run cold forever (ARK-81).
    if (!url || !token)
      return yield* new CacheUnavailable({
        message: "no GitHub OIDC token (set `permissions: id-token: write` on the job, or OUTRUN_CACHE_TOKEN)",
      });
    return yield* Effect.gen(function* () {
      const response = yield* Effect.tryPromise({
        try: (signal) =>
          fetch(`${url}&audience=${encodeURIComponent(audience)}`, {
            headers: { authorization: `Bearer ${token}` },
            signal: AbortSignal.any([signal, AbortSignal.timeout(OIDC_TIMEOUT_MS)]),
          }),
        catch: () => new CacheUnavailable({ message: "GitHub's OIDC token endpoint did not answer" }),
      });
      if (!response.ok) return yield* new CacheUnavailable({ message: `GitHub's OIDC token endpoint answered ${response.status}`, status: response.status });
      const body = yield* Effect.tryPromise({
        try: () => response.json() as Promise<{ value?: string }>,
        catch: () => new CacheUnavailable({ message: "GitHub's OIDC answer is not JSON" }),
      });
      return body.value;
    }).pipe(Effect.retry({ times: 3, while: retryable, schedule: Schedule.exponential("250 millis") }));
  });

/**
 * The local cache: one file per artifact under `dir`, its content `<durationMs> <tag>`. It holds
 * what this machine's runs wrote and what it replayed from the remote, so a re-run on the same
 * machine needs no network. An entry that is missing or unreadable is a miss.
 */
export class LocalCache {
  readonly #dir: string;
  constructor(dir: string) {
    this.#dir = dir;
  }
  #path(hash: string) {
    return `${this.#dir}/${hash.slice(0, 2)}/${hash}`;
  }
  get(hashes: readonly string[]) {
    return Effect.forEach(
      hashes,
      (hash) =>
        Effect.tryPromise({
          try: async () => {
            const file = Bun.file(this.#path(hash));
            return (await file.exists()) ? await file.text() : undefined;
          },
          catch: () => new FileFailed({ message: `${this.#path(hash)}: unreadable` }),
        }).pipe(Effect.map((text) => [hash, text] as const)),
      { concurrency: 64 },
    ).pipe(
      Effect.map((read) => {
        const out = new Map<string, CacheEntry>();
        for (const [hash, text] of read) {
          if (text === undefined) continue;
          const space = text.indexOf(" ");
          out.set(hash, { durationMs: Number(text.slice(0, space)), tag: text.slice(space + 1) });
        }
        return out;
      }),
    );
  }
  set(entries: ReadonlyMap<string, CacheEntry>) {
    return Effect.forEach(
      [...entries],
      ([hash, entry]) =>
        Effect.tryPromise({
          try: async () => {
            await mkdir(`${this.#dir}/${hash.slice(0, 2)}`, { recursive: true });
            await Bun.write(this.#path(hash), `${Math.round(entry.durationMs)} ${entry.tag}`);
          },
          catch: () => new FileFailed({ message: `${this.#path(hash)}: not writable` }),
        }),
      { concurrency: 64, discard: true },
    );
  }
}
