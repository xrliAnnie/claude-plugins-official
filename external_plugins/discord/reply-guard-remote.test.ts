import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveLeadTransport } from "./chat-receipt-recorder";
import { leadApiReplyGuard, runLeadApi, type RunLeadApi } from "./reply-guard-remote";

// The real server guard, without opening Discord or the MCP process.
const source = readFileSync(new URL("./server.ts", import.meta.url), "utf8");
const from = source.indexOf("const GUARD_PREFIXES");
const to = source.indexOf("\n}\n", source.indexOf("async function callReplyGuard(")) + 3;
const compiled = new Bun.Transpiler({ loader: "ts" }).transformSync(source.slice(from, to));

const REMOTE = {
  FLYWHEEL_LEAD_REMOTE_FILE: "/private/remote.json",
  FLYWHEEL_LEAD_REMOTE: "1",
  FLYWHEEL_COMM_CLI: "/comm/index.js",
  LEAD_ID: "lead-a",
  PROJECT_NAME: "p",
};
const LOCAL = {
  BRIDGE_URL: "http://127.0.0.1:1",
  TEAMLEAD_API_TOKEN: "local-token",
  LEAD_ID: "lead-a",
  PROJECT_NAME: "p",
};

type Child = { code: number | null; stdout?: string; stderr?: string } | "hang";

function guard(env: Record<string, string>, child: Child = { code: 0, stdout: '{"allow":true}' }) {
  const runs: { file: string; args: string[] }[] = [];
  const fetched: { url: string; init: RequestInit }[] = [];
  const run: RunLeadApi = (file, args, { signal }) => {
    runs.push({ file, args });
    if (child !== "hang") return Promise.resolve({ stdout: "", stderr: "", ...child });
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("aborted")));
    });
  };
  const fakeFetch = async (url: string, init: RequestInit) => {
    fetched.push({ url, init });
    return new Response('{"allow":true}', { status: 200 });
  };
  const fakeProcess = { env, stderr: { write() {} } };
  const call = new Function(
    "process", "fetch", "resolveLeadTransport", "leadApiReplyGuard", "setTimeout",
    `${compiled}; return callReplyGuard`,
  )(
    fakeProcess,
    fakeFetch,
    resolveLeadTransport,
    (childEnv: Record<string, string>) => leadApiReplyGuard(childEnv, run),
    // The 1500 ms budget, shortened.
    (callback: () => void, delay: number) => setTimeout(callback, delay === 1500 ? 20 : delay),
  ) as (chatId: string, text: string, opts?: { roundtableThread?: boolean }) => Promise<unknown>;
  return { call, runs, fetched };
}

const DENY = { allow: false, reason: "issue_in_channel", issues: ["FLY-1"], guidance: "use the thread" };
const UNAVAILABLE = { allow: false, reason: "guard_unavailable" };

describe("FLY-8342 reply guard of a remote Lead", () => {
  test("asks lead-api with today's JSON and never fetches", async () => {
    const h = guard(REMOTE);
    expect(await h.call("123", "FLY-1 done")).toBeNull();
    expect(h.fetched).toEqual([]);
    expect(h.runs).toEqual([
      {
        file: "/comm/index.js",
        args: [
          "lead-api", "POST", "/api/discord/reply-guard", "--data",
          JSON.stringify({ projectName: "p", leadId: "lead-a", chatId: "123", text: "FLY-1 done" }),
        ],
      },
    ]);
  });

  test("a deny is the Bridge's deny", async () => {
    const h = guard(REMOTE, { code: 0, stdout: JSON.stringify(DENY) });
    expect(await h.call("123", "FLY-1")).toEqual(DENY);
  });

  test("a 404 route is not enforced, as today", async () => {
    const h = guard(REMOTE, { code: 22, stdout: "{}", stderr: "HTTP 404\n" });
    expect(await h.call("123", "FLY-1")).toBeNull();
  });

  test.each([
    ["no reply", { code: 75, stderr: "lead_api_outcome_unknown\n" }],
    ["an HTTP error", { code: 22, stdout: "{}", stderr: "HTTP 503\n" }],
    ["a crashed CLI", { code: 1 }],
    ["a killed CLI", { code: null }],
    ["a reply that is not JSON", { code: 0, stdout: "<html>" }],
    ["the deadline", "hang"],
  ] as const)("%s is today's unreachable Bridge", async (_name, child) => {
    expect(await guard(REMOTE, child).call("123", "FLY-1")).toMatchObject(UNAVAILABLE);
    expect(await guard(REMOTE, child).call("123", "hello")).toBeNull();
    expect(await guard(REMOTE, child).call("123", "FLY-1", { roundtableThread: true })).toBeNull();
    expect(
      await guard({ ...REMOTE, DISCORD_CORE_CHANNEL: "123" }, child).call("123", "FLY-1"),
    ).toBeNull();
  });

  test.each([
    ["no CLI", { ...REMOTE, FLYWHEEL_COMM_CLI: "" }],
    ["no credential file", { ...REMOTE, FLYWHEEL_LEAD_REMOTE_FILE: "" }],
  ])("%s: no child, today's unreachable Bridge", async (_name, env) => {
    const h = guard(env);
    expect(await h.call("123", "FLY-1")).toMatchObject(UNAVAILABLE);
    expect(await h.call("123", "hello")).toBeNull();
    expect(h.runs).toEqual([]);
    expect(h.fetched).toEqual([]);
  });

  test("without LEAD_ID or PROJECT_NAME the guard is not wired", async () => {
    for (const missing of ["LEAD_ID", "PROJECT_NAME"]) {
      const h = guard({ ...REMOTE, [missing]: "" });
      expect(await h.call("123", "FLY-1")).toBeNull();
      expect(h.runs).toEqual([]);
    }
  });

  test("a local Lead keeps the same fetch and starts no child", async () => {
    const h = guard(LOCAL);
    expect(await h.call("123", "FLY-1")).toBeNull();
    expect(h.runs).toEqual([]);
    expect(h.fetched).toHaveLength(1);
    expect(h.fetched[0]!.url).toBe("http://127.0.0.1:1/api/discord/reply-guard");
    expect(h.fetched[0]!.init.headers).toEqual({
      "Content-Type": "application/json",
      Authorization: "Bearer local-token",
    });
    expect(h.fetched[0]!.init.body).toBe(
      JSON.stringify({ projectName: "p", leadId: "lead-a", chatId: "123", text: "FLY-1" }),
    );
    expect(guard({ ...LOCAL, TEAMLEAD_API_TOKEN: "" }).call("123", "FLY-1")).resolves.toBeNull();
  });
});

describe("FLY-8342 running the CLI", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });
  const fakeCli = (body: string) => {
    dir = mkdtempSync(join(tmpdir(), "reply-guard-cli-"));
    const file = join(dir, "cli.js");
    writeFileSync(file, body);
    return file;
  };

  test("returns the exit code and both streams", async () => {
    const cli = fakeCli(
      'process.stdout.write(process.argv.slice(2).join(" ")); process.stderr.write("HTTP 404\\n"); process.exitCode = 22;',
    );
    expect(await runLeadApi(cli, ["a", "b"], { env: process.env, signal: AbortSignal.timeout(10_000) }))
      .toEqual({ code: 22, stdout: "a b", stderr: "HTTP 404\n" });
  });

  test("kills the CLI when the deadline passes", async () => {
    const marker = () => join(dir!, "done");
    const cli = fakeCli(
      'setTimeout(() => require("node:fs").writeFileSync(process.argv[2], "ran"), 2000);',
    );
    const controller = new AbortController();
    const running = runLeadApi(cli, [marker()], { env: process.env, signal: controller.signal });
    controller.abort();
    await expect(running).rejects.toThrow();
    expect(() => readFileSync(marker())).toThrow();
  });
});
