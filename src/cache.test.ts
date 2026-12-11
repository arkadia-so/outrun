import { Effect, Exit } from "effect";
import { describe, expect, it } from "vitest";
import { DEFAULT_CACHE_URL, divergenceKey, githubOidc, put, quarantineKey, query, resolveRemoteCache, timingKey } from "./cache.ts";

describe("artifact keys", () => {
  it("keep a unit's timing and quarantine apart per toolchain, and apart from each other", () => {
    expect(timingKey("a.test.ts", "bun 1 linux-arm64")).not.toBe(timingKey("a.test.ts", "bun 1 darwin-arm64"));
    expect(quarantineKey("a.test.ts", "t")).not.toBe(timingKey("a.test.ts", "t"));
    expect(divergenceKey("a.test.ts", "t")).not.toBe(quarantineKey("a.test.ts", "t"));
  });
});

describe("query", () => {
  it("asks for as many hashes per request as the server answers for (100), so a lookup's round trips are as few as its in-flight cap allows", async () => {
    const sizes: number[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        const { hashes } = (await req.json()) as { hashes: string[] };
        sizes.push(hashes.length);
        return Response.json(Object.fromEntries(hashes.map((h) => [h, h.endsWith("0") ? { taskDurationMs: 5, tag: "t" } : null])));
      },
    });
    try {
      const hashes = Array.from({ length: 1264 }, (_, i) => `h${i}`);
      const found = await Effect.runPromise(query({ url: `http://127.0.0.1:${server.port}`, team: "t", token: "x" }, hashes));
      expect(sizes.length).toBe(13);
      expect(Math.max(...sizes)).toBe(100);
      expect(found.size).toBe(127);
      expect(found.get("h1260")).toEqual({ durationMs: 5, tag: "t" });
    } finally {
      await server.stop(true);
    }
  });

  it("retries transient 503/429 responses with backoff, and does not retry permanent 401", async () => {
    let calls = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        calls++;
        const { hashes } = (await req.json()) as { hashes: string[] };
        if (hashes[0] === "authfail") return new Response(null, { status: 401 });
        if (calls <= 2) return new Response(null, { status: calls === 1 ? 503 : 429 });
        return Response.json(Object.fromEntries(hashes.map((h) => [h, { taskDurationMs: 12, tag: "ok" }])));
      },
    });
    try {
      const remote = { url: `http://127.0.0.1:${server.port}`, team: "t", token: "x" };
      const found = await Effect.runPromise(query(remote, ["h1"]));
      expect(calls).toBe(3);
      expect(found.get("h1")).toEqual({ durationMs: 12, tag: "ok" });

      calls = 0;
      const exit = await Effect.runPromiseExit(query(remote, ["authfail"]));
      expect(Exit.isFailure(exit)).toBe(true);
      expect(calls).toBe(1);
    } finally {
      await server.stop(true);
    }
  });
});

describe("put", () => {
  it("batches small writes into chunks of up to 100 via POST /v8/artifacts/put and sends large artifacts via single PUT", async () => {
    const batchSizes: number[] = [];
    const singleHashes: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        const url = new URL(req.url);
        if (req.method === "POST" && url.pathname === "/v8/artifacts/put") {
          const { items } = (await req.json()) as { items: Array<{ hash: string }> };
          batchSizes.push(items.length);
          return Response.json({ saved: items.map((i) => i.hash), refused: {} }, { status: 202 });
        }
        if (req.method === "PUT") {
          singleHashes.push(url.pathname.split("/").pop() as string);
          return new Response(null, { status: 202 });
        }
        return new Response(null, { status: 404 });
      },
    });
    try {
      const remote = { url: `http://127.0.0.1:${server.port}`, team: "t", token: "x" };
      const small = Array.from({ length: 202 }, (_, i) => ({ hash: `s${i}`, body: '{"v":1}', durationMs: 10, tag: "t" }));
      const large = { hash: "bigblob", body: "x".repeat(70 * 1024), durationMs: 99, tag: "t" };
      const refused = await Effect.runPromise(put(remote, [...small, large]));
      expect(refused).toEqual({ count: 0, statuses: "" });
      expect(batchSizes.sort((a, b) => b - a)).toEqual([100, 100, 2]);
      expect(singleHashes).toEqual(["bigblob"]);
    } finally {
      await server.stop(true);
    }
  });

  it("retries transient batch 503 and partial transient refusals, without retrying permanent 403", async () => {
    const seen = new Map<string, number>();
    let firstCall = true;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        if (firstCall) {
          firstCall = false;
          return new Response(null, { status: 503 });
        }
        const { items } = (await req.json()) as { items: Array<{ hash: string }> };
        const saved: string[] = [];
        const refused: Record<string, string> = {};
        for (const item of items) {
          const n = (seen.get(item.hash) ?? 0) + 1;
          seen.set(item.hash, n);
          if (item.hash === "busy" && n === 1) refused[item.hash] = "503";
          else if (item.hash === "down") refused[item.hash] = "503";
          else if (item.hash === "denied") refused[item.hash] = "403";
          else saved.push(item.hash);
        }
        return Response.json({ saved, refused }, { status: 202 });
      },
    });
    try {
      const remote = { url: `http://127.0.0.1:${server.port}`, team: "t", token: "x" };
      const puts = ["ok", "busy", "down", "denied"].map((hash) => ({ hash, body: "{}", durationMs: 1, tag: "t" }));
      const refused = await Effect.runPromise(put(remote, puts));
      expect(refused).toEqual({ count: 2, statuses: "503, 403" });
      expect([seen.get("ok"), seen.get("busy"), seen.get("down"), seen.get("denied")]).toEqual([1, 2, 4, 1]);
    } finally {
      await server.stop(true);
    }
  });

  it("falls back transparently to single PUT /v8/artifacts/:hash when POST /v8/artifacts/put returns 404/405, retrying transient answers", async () => {
    const seen = new Map<string, number>();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => {
        const url = new URL(req.url);
        if (req.method === "POST" && url.pathname === "/v8/artifacts/put") return new Response(null, { status: 404 });
        const hash = url.pathname.split("/").pop() as string;
        const n = (seen.get(hash) ?? 0) + 1;
        seen.set(hash, n);
        // "busy" is busy once, "down" always, "denied" refuses for good.
        if (hash === "busy" && n === 1) return new Response(null, { status: 503 });
        if (hash === "down") return new Response(null, { status: 503 });
        if (hash === "denied") return new Response(null, { status: 403 });
        return new Response(null, { status: 202 });
      },
    });
    try {
      const remote = { url: `http://127.0.0.1:${server.port}`, team: "t", token: "x" };
      const puts = ["ok", "busy", "down", "denied"].map((hash) => ({ hash, body: "{}", durationMs: 1, tag: "t" }));
      const refused = await Effect.runPromise(put(remote, puts));
      expect(refused).toEqual({ count: 2, statuses: "503, 403" });
      expect([seen.get("busy"), seen.get("down"), seen.get("denied")]).toEqual([2, 4, 1]);
    } finally {
      await server.stop(true);
    }
  });
});

describe("githubOidc", () => {
  it("fails, saying why, when the job has no OIDC token, so a run never silently skips the remote cache", async () => {
    const exit = await Effect.runPromiseExit(githubOidc("https://cache.example.com", {}));
    expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain("id-token: write");
  });

  it("retries transient 503 from GitHub's OIDC endpoint with backoff, without retrying 401", async () => {
    let attempts = 0;
    let mode: "flaky" | "unauth" = "flaky";
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        attempts++;
        if (mode === "unauth") return new Response(null, { status: 401 });
        if (attempts <= 2) return new Response(null, { status: 503 });
        return Response.json({ value: "oidc-jwt" });
      },
    });
    try {
      const env = { ACTIONS_ID_TOKEN_REQUEST_URL: `http://127.0.0.1:${server.port}/token?api-version=2.0`, ACTIONS_ID_TOKEN_REQUEST_TOKEN: "req-tok" };
      expect(await Effect.runPromise(githubOidc("https://cache.example.com", env))).toBe("oidc-jwt");
      expect(attempts).toBe(3);

      mode = "unauth";
      attempts = 0;
      const exit = await Effect.runPromiseExit(githubOidc("https://cache.example.com", env));
      expect(Exit.isFailure(exit)).toBe(true);
      expect(attempts).toBe(1);
    } finally {
      await server.stop(true);
    }
  });
});

describe("resolveRemoteCache", () => {
  it("defaults OUTRUN_CACHE_URL to https://cache.outrun.sh when token or local runner sidecar is available, and respects explicit opt-out", async () => {
    // Explicit OUTRUN_CACHE_URL="" opts out even when a token is set.
    expect(await Effect.runPromise(resolveRemoteCache({ OUTRUN_CACHE_URL: "", OUTRUN_CACHE_TOKEN: "tok" }))).toBeUndefined();
    // Explicit token with no OUTRUN_CACHE_URL defaults to https://cache.outrun.sh.
    expect(await Effect.runPromise(resolveRemoteCache({ OUTRUN_CACHE_TOKEN: "tok" }))).toEqual({
      url: DEFAULT_CACHE_URL,
      team: "outrun",
      token: "tok",
    });
    // Local dev / unit test with neither URL nor credentials stays local-only (never errors).
    expect(await Effect.runPromise(resolveRemoteCache({}))).toBeUndefined();
    // Public GitHub ACTIONS_RESULTS_URL is never probed for /outrun/verdict-token.
    expect(await Effect.runPromise(resolveRemoteCache({ ACTIONS_RESULTS_URL: "https://results-receiver.actions.githubusercontent.com/" }))).toBeUndefined();

    // Local outrun sidecar mints a repo-scoped token automatically with ZERO YAML (no OUTRUN_CACHE_URL, no id-token: write).
    let sidecarCalls = 0;
    const sidecar = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => {
        if (new URL(req.url).pathname === "/outrun/verdict-token") {
          sidecarCalls++;
          return Response.json({ token: "ocv1.auto", url: DEFAULT_CACHE_URL, expiresAt: Date.now() + 3600_000 });
        }
        return new Response(null, { status: 404 });
      },
    });
    try {
      const resolved = await Effect.runPromise(resolveRemoteCache({ ACTIONS_RESULTS_URL: `http://127.0.0.1:${sidecar.port}/` }));
      expect(resolved).toEqual({ url: DEFAULT_CACHE_URL, team: "outrun", token: "ocv1.auto" });
      expect(sidecarCalls).toBe(1);
    } finally {
      await sidecar.stop(true);
    }
  });
});
