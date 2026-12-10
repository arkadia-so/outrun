// vitest-related: only in-memory fakes of the control plane and the repository.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { changeMessage, CheckApi, checkApiLive, type CheckEvent, githubTokenWarning, MESSAGE_MAX_CHARS, patchBody, waitFor } from "./check.ts";

describe("changeMessage", () => {
  it("keeps one commit's message as is, its trailers already last", () => {
    expect(changeMessage("Fix it\n\nNo-Changelog: internal\n\n", "No-Changelog: internal\n\n")).toBe("Fix it\n\nNo-Changelog: internal");
    expect(changeMessage("Fix it\n", "\n")).toBe("Fix it");
  });
  it("ends several commits' messages with all their trailers, once each, so git reads every one as the commit's", () => {
    const bodies = "Second\n\nRefs: A-1\n\nFirst\n\nNo-Changelog: internal\nRefs: A-1\n";
    const trailers = "Refs: A-1\n\nNo-Changelog: internal\nRefs: A-1\n\n";
    expect(changeMessage(bodies, trailers)).toBe("Second\n\nRefs: A-1\n\nFirst\n\nNo-Changelog: internal\nRefs: A-1\n\nRefs: A-1\nNo-Changelog: internal");
  });
  it("cuts a long message to the control plane's bound, keeping the trailers", () => {
    const cut = changeMessage(`${"x".repeat(MESSAGE_MAX_CHARS)}\n\nOther: 1`, "No-Changelog: y\n");
    expect(cut.length).toBe(MESSAGE_MAX_CHARS);
    expect(cut.endsWith("\n\nNo-Changelog: y")).toBe(true);
  });
});

describe("waitFor", () => {
  it.effect("a worker lost after its up failed says why the up failed, not only that it was lost", () =>
    Effect.gen(function* () {
      const events: CheckEvent[] = [
        { seq: 1, worker: "chk-c-0", step: "up", code: 1, ms: 5, json: {}, log: "setup: bun: command not found" },
        { seq: 2, worker: "chk-c-0", step: "lost", code: -1, ms: 0, json: {}, log: "apply: no VM chk-c-0 on this Mini" },
      ];
      const api = Layer.succeed(CheckApi, {
        events: (_id: string, after: number) => Effect.succeed(events.filter((e) => e.seq > after)),
      } as unknown as CheckApi["Service"]);
      const error = yield* Effect.flip(waitFor("c", 0, () => false, Date.now() + 5_000, Date.now()).pipe(Effect.provide(api)));
      expect(error).toMatchObject({ _tag: "NotRun", message: "worker chk-c-0: up exit 1: setup: bun: command not found" });
    }),
  );
});

describe("the patch a check sends", () => {
  it("names every warm commit's patch when a worker starts from another commit than the check's, even alone", () => {
    expect(patchBody("aaaa", { aaaa: "on a" }, "m")).toEqual({ patch: "on a", message: "m" });
    expect(patchBody("aaaa", { bbbb: "on b" }, "m", "c")).toEqual({ patch: "", patches: { bbbb: "on b" }, message: "m", change: "c" });
    expect(patchBody("aaaa", { aaaa: "on a", bbbb: "on b" }, "m").patches).toEqual({ aaaa: "on a", bbbb: "on b" });
  });
});

// 2026-11-19 (Gabin): never a person's GitHub identity to the control plane. A presubmit sent the developer's
// own token with every check (OUTRUN_GITHUB_TOKEN, filled by `git credential fill`).
describe("no caller's GitHub token", () => {
  it.effect("a check is created with no X-GitHub-Token, whatever OUTRUN_GITHUB_TOKEN holds", () =>
    Effect.gen(function* () {
      const sent: Record<string, string>[] = [];
      const real = globalThis.fetch;
      const saved = process.env.OUTRUN_GITHUB_TOKEN;
      process.env.OUTRUN_GITHUB_TOKEN = "ghp_personal_token_of_a_developer";
      globalThis.fetch = (async (_url: string, init: RequestInit) => {
        sent.push(init.headers as Record<string, string>);
        return Response.json({ check: { id: "abc", workers: [] } }, { status: 201 });
      }) as typeof fetch;
      yield* Effect.gen(function* () {
        const api = yield* CheckApi;
        yield* api.create("acme/app", 1);
      }).pipe(
        Effect.provide(checkApiLive("https://api.example.com", "42", "ort_x")),
        Effect.ensuring(
          Effect.sync(() => {
            globalThis.fetch = real;
            if (saved === undefined) delete process.env.OUTRUN_GITHUB_TOKEN;
            else process.env.OUTRUN_GITHUB_TOKEN = saved;
          }),
        ),
      );
      expect(sent).toHaveLength(1);
      expect(Object.keys(sent[0]!).map((key) => key.toLowerCase())).not.toContain("x-github-token");
      expect(JSON.stringify(sent)).not.toContain("ghp_personal");
    }),
  );

  it("OUTRUN_GITHUB_TOKEN still set is said to be ignored; unset, nothing is said", () => {
    expect(githubTokenWarning("outrun run", { OUTRUN_GITHUB_TOKEN: "ghp_x" })).toBe(
      "outrun run: OUTRUN_GITHUB_TOKEN is ignored: outrun reads the repository with its own GitHub App; unset it",
    );
    expect(githubTokenWarning("outrun run", {})).toBeUndefined();
  });
});
