import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { roundtableParentReplyHint } from "./roundtable-thread-policy";
import { SelfAuthorFilter, attachSelfAuthorFilter } from "./self-author-filter";
import { AdmissionMemo, createIntakePipeline } from "./inbound-catchup";
import { resolveGroupMentionPatterns } from "./mention-patterns";
import { createThreadBudgetStore, decideDecisionRoomThreadHandling, decideTopicThreadHandling, isDecisionRoomThread, isRoundtableTopicThread, seedThreadBudget } from "./roundtable-thread-policy";
import { sendReplyChunks, shouldSilenceReplyPing } from "./reply-send";

// Exercise the real server functions without opening Discord or the MCP process.
const source = readFileSync(new URL("./server.ts", import.meta.url), "utf8");
const start = source.indexOf("async function ensureRoundtableThread(");
const body = source.slice(start, source.indexOf("\n}", start) + 2);
const compiled = new Bun.Transpiler({ loader: "ts" }).transformSync(body);

describe("choice A server wiring", () => {
  test("human parent topics include the source reply reference instruction in model input", () => {
    const start = source.indexOf("  const originalContent = msg.content");
    const snippet = source.slice(start, source.indexOf("\n  // FLY-6555 closeout note", start));
    const compiled = new Bun.Transpiler({ loader: "ts" }).transformSync(snippet);
    const render = new Function("msg", "atts", "RT_CFG", "roundtableParentReplyHint", `${compiled}; return content`);
    const message = { id: "123", channelId: "parent", content: "Original founder topic", author: { bot: false }, reference: null, channel: { isThread: () => false } };
    expect(render(message, [], { channelId: "parent", replyInThread: true }, roundtableParentReplyHint)).toContain("reply_to=123");
    expect(render({ ...message, author: { bot: true } }, [], { channelId: "parent", replyInThread: true }, roundtableParentReplyHint)).toBe(message.content);
  });
  test.each(["off", "first", "all"])("roundtable parent references override reply mode %s with strict all-chunk options", async replyToMode => {
    const start = source.indexOf("        const strictParentReply =");
    const stop = source.indexOf("          replyRetryOpts,", start) + "          replyRetryOpts,".length;
    const snippet = source.slice(start, stop) + "\n); return sentIds";
    const compiled = new Bun.Transpiler({ loader: "ts" }).transformSync(`async function options() { ${snippet} }`);
    const build = new Function("RT_CFG", "chat_id", "reply_to", "access", "chunk", "text", "limit", "mode", "sendReplyChunks", "files", "replyRetryOpts", "ch", "policy", "FOUNDER_ID", "shouldSilenceReplyPing", `${compiled}; return options`);
    const options = (channel: string) => build({ channelId: "parent" }, channel, "123", { replyToMode }, () => ["a", "b"], "text", 1900, "length", async (_send: unknown, _chunks: unknown, opts: unknown) => opts, [], {}, { id: channel, isThread: () => false }, {}, undefined, shouldSilenceReplyPing)();
    expect(await options("parent")).toMatchObject({ replyMode: "all", reply_to: "123", failIfNotExists: true });
    expect(await options("other")).toMatchObject({ replyMode: replyToMode });
    expect(await options("other")).not.toHaveProperty("failIfNotExists");
  });
});

function ensureFixture(foundAt: number, confirmOnly = false, slow = false, token = "token") {
  let probes = 0;
  let elapsed = 0;
  let creates = 0;
  const signals: AbortSignal[] = [];
  const build = new Function("TOKEN", "roundtableThreadExists", "RT_GET_CONFIRM_RETRIES",
    "RT_GET_CONFIRM_DELAY_MS", "fetch", "RT_DISCORD_API",
    "process", "setTimeout", "performance", `${compiled}; return ensureRoundtableThread`);
  const ensure = build(token, async (_id: string, _parent: string, timeout?: number) => {
    probes++;
    if (slow) elapsed += timeout ?? 5000;
    return probes === foundAt;
  }, Number(source.match(/const RT_GET_CONFIRM_RETRIES = (\d+)/)![1]),
  Number(source.match(/const RT_GET_CONFIRM_DELAY_MS = (\d+)/)![1]),
  async (_url: string, init: RequestInit) => {
    creates++;
    signals.push(init.signal!);
    return { status: 201 };
  }, "https://discord.com/api/v10", { stderr: { write() {} } },
  (callback: () => void, delay: number) => { elapsed += delay; callback(); }, { now: () => elapsed });
  return { run: () => ensure("parent", "message", { confirmOnly }),
    counts: () => ({ probes, elapsed, creates, signals }) };
}

describe("FLY-3698 host-first server routing", () => {
  test("host creates on second confirmation: Lead never POSTs", async () => {
    const fixture = ensureFixture(2);
    expect(await fixture.run()).toBe(true);
    expect(fixture.counts().creates).toBe(0);
    expect(fixture.counts().probes).toBe(2);
  });
  test("host absent: recipient never creates after the confirmation window", async () => {
    const fixture = ensureFixture(-1);
    expect(await fixture.run()).toBe(false);
    expect(fixture.counts().probes).toBe(12);
    expect(fixture.counts().creates).toBe(0);
    expect(fixture.counts().elapsed).toBe(5500);
  });
  test("follow-up uses the same window but never creates", async () => {
    const fixture = ensureFixture(-1, true);
    expect(await fixture.run()).toBe(false);
    expect(fixture.counts().probes).toBe(12);
    expect(fixture.counts().creates).toBe(0);
  });
  test("slow confirmation is bounded by 6000ms without creating", async () => {
    const fixture = ensureFixture(-1, false, true);
    expect(await fixture.run()).toBe(false);
    expect(fixture.counts().elapsed).toBeLessThanOrEqual(6000);
    expect(fixture.counts().creates).toBe(0);
  });
  test("host starting after timeout can be confirmed on a later retry", async () => {
    const fixture = ensureFixture(14);
    expect(await fixture.run()).toBe(false);
    expect(await fixture.run()).toBe(true);
    expect(fixture.counts().creates).toBe(0);
  });
  test("concurrent recipients only confirm an already-started host", async () => {
    const a = ensureFixture(1);
    const b = ensureFixture(1);
    expect(await Promise.all([a.run(), b.run()])).toEqual([true, true]);
    expect(a.counts().creates + b.counts().creates).toBe(0);
  });
  test("a host starting at the final probe is used without creating", async () => {
    const fixture = ensureFixture(12);
    expect(await fixture.run()).toBe(true);
    expect(fixture.counts().probes).toBe(12);
    expect(fixture.counts().creates).toBe(0);
  });
  test("missing credentials cannot create or probe", async () => {
    const fixture = ensureFixture(-1, false, false, "");
    expect(await fixture.run()).toBe(false);
    expect(fixture.counts().probes).toBe(0);
    expect(fixture.counts().creates).toBe(0);
  });
  test.each(["ready", "shardReconnecting"])("real self-filter wiring keeps system/self/disallowed messages out during %s", async lifecycle => {
    const callbackStart = source.indexOf("function catchupLiveRef(");
    expect(callbackStart).toBeGreaterThanOrEqual(0);
    const stop = source.indexOf("\nasync function handleInbound(", callbackStart);
    expect(stop).toBeGreaterThan(callbackStart);
    const code = new Bun.Transpiler({ loader: "ts" }).transformSync(source.slice(callbackStart, stop));
    const self = "100000000000000001";
    const lead = "100000000000000002";
    const client = Object.assign(new EventEmitter(), { user: { id: self }, isReady: () => true });
    const filter = new SelfAuthorFilter();
    const inbound: unknown[] = [];
    const echoes: string[] = [];
    const tracked: string[] = [];
    const catchup = {
      noteLive(ref: { channelId: string }) { tracked.push(`live:${ref.channelId}`); },
      noteDone(_channel: string, id: string) { tracked.push(`done:${id}`); },
      begin(_channel: string, id: string, live: boolean) { tracked.push(`begin:${id}:${live}`); },
      finish(_channel: string, id: string, outcome: string) { tracked.push(`finish:${id}:${outcome}`); },
    };
    const intake = createIntakePipeline({
      tracker: catchup,
      allowBots: () => [lead, self],
      identityValid: () => filter.identityValid(),
      allowsIntake: (id: string) => filter.allowsIntake(id),
      handle: async (msg: unknown) => { inbound.push(msg); return "done" as const; },
      log() {},
    });
    new Function("client", "selfAuthorFilter", "attachSelfAuthorFilter", "gatewayHealth", "gatewayHealthFiles", "inboundCatchup", "inboundIntake", code)(
      client, filter, attachSelfAuthorFilter,
      { onSelfEcho(id: string) { echoes.push(id); } }, { log() {} }, catchup, intake);
    const emit = (id: string, system: boolean, authorId = lead, bot = true) => {
      const msg = { id, channelId: "channel", system, author: { id: authorId, bot } };
      client.emit("messageCreate", msg);
      return msg;
    };
    emit("before-ready", false);
    expect(inbound).toEqual([]);
    client.emit("ready");
    if (lifecycle !== "ready") client.emit(lifecycle);
    emit("system", true);
    emit("disallowed", false, "100000000000000003");
    emit("unknown", false, "");
    emit("self-normal", false, self);
    emit("self-system", true, self);
    expect(inbound).toEqual([]);
    expect(echoes).toEqual(["self-normal", "self-system"]);
    const allowed = emit("allowed", false);
    await Promise.resolve();
    expect(inbound).toEqual([allowed]);
    const human = emit("human", false, "100000000000000004", false);
    await Promise.resolve();
    expect(inbound).toEqual([allowed, human]);
    // FLY-5394: self echoes and every admitted message are tracked for catch-up.
    expect(tracked).toContain("done:self-normal");
    expect(tracked).toContain("begin:allowed:true");
    expect(tracked).toContain("finish:allowed:done");
    expect(tracked.filter(t => t.startsWith("finish:system"))).toEqual(["finish:system:dropped"]);
  });
});

describe("FLY-5394 inbound catch-up server wiring", () => {
  const between = (from: string, to: string) => {
    const start = source.indexOf(from);
    expect(start).toBeGreaterThanOrEqual(0);
    const stop = source.indexOf(to, start);
    expect(stop).toBeGreaterThan(start);
    return source.slice(start, stop);
  };

  test("T18 the startup window is constructed at module load before client.login, only outside disabled mode", () => {
    const construct = source.indexOf("new InboundCatchup<Message>(");
    expect(construct).toBeGreaterThan(0);
    expect(construct).toBeLessThan(source.indexOf("await mcp.connect("));
    expect(construct).toBeLessThan(source.indexOf("client.login(TOKEN)"));
    expect(source).toContain("const inboundCatchup: InboundCatchup<Message> | undefined = RECORDER_MODE.kind === 'disabled'\n  ? undefined");
  });

  test("T18 lifecycle and raw events reach the catch-up; messageCreate stays a single listener", () => {
    const wiring = between("if (inboundCatchup) {", "inboundCatchupEvidence.unref");
    for (const event of ["shardReady", "shardResume"]) {
      expect(wiring).toContain(`client.on('${event}', () => { inboundCatchup.onConnected() })`);
    }
    for (const event of ["shardReconnecting", "shardDisconnect", "invalidated"]) {
      expect(wiring).toContain(`client.on('${event}', () => { inboundCatchup.onDisconnected() })`);
    }
    expect(wiring).toContain("client.on('raw', (packet: unknown) => { inboundCatchup.noteRaw(packet) })");
    expect(wiring).toContain("if (!selfAuthorFilter.identityValid()) return");
    // The only messageCreate listener stays inside attachSelfAuthorFilter (FLY-2598).
    expect(source).not.toMatch(/\.on\(\s*['"]messageCreate/);
    expect(source.match(/attachSelfAuthorFilter<Message>\(/g) ?? []).toHaveLength(1);
    expect(source).toContain("onOther: msg => {\n    inboundCatchup?.noteLive(catchupLiveRef(msg))\n    void inboundIntake.intake(msg, 'live')");
    expect(between("function shutdown(): void {", "process.stdin.on('end'")).toContain("inboundCatchup?.shutdown()");
  });

  test("T18 handleInbound reports durability for both mailbox and held (broken) delivery", () => {
    const body = between("async function handleInbound(msg: Message, origin: 'live' | 'catchup')", "\nclient.once('ready'");
    expect(body).toContain("const outcome: IntakeOutcome = accepted.durable ? 'done' : 'failed'");
    expect(body).toContain("if (result.action === 'drop') {\n    roundtableAdmissions.forget(msg.id)\n    return 'dropped'\n  }");
    expect(between("if (delivery === 'rejected') {", "// Typing keepalive")).toContain("return outcome");
    expect(body.trimEnd().endsWith("return outcome\n}")).toBe(true);
  });

  test("T11 a caught-up permission reply for an unknown request is delivered as a normal message", () => {
    const line = source.split("\n").find(l => l.includes("if (permMatch &&"))!;
    const condition = line.trim().replace(/^if \(/, "").replace(/\) \{$/, "").replaceAll("]!.", "].");
    const decide = new Function("permMatch", "origin", "pendingPermissions", `return ${condition}`);
    const match = /^\s*(y|yes|n|no)\s+([a-km-z]{5})\s*$/i.exec("yes abcde");
    expect(decide(match, "live", new Map())).toBe(true);
    expect(decide(match, "catchup", new Map())).toBe(false);
    expect(decide(match, "catchup", new Map([["abcde", {}]]))).toBe(true);
    expect(decide(null, "live", new Map())).toBeFalsy();
  });

  test("T20 channel metadata is always read with force so a stale cache cannot hide new messages", () => {
    const adapter = between("function inboundCatchupDiscord()", "\nconst inboundCatchup");
    expect(adapter).toContain("client.channels.fetch(id, { force: true })");
    expect(adapter).toContain("fetchArchived({\n        type: 'public',\n        limit: 100,");
    expect(adapter).toContain("ch.messages.fetch({ after, limit, cache: false })");
  });
});

describe("FLY-5394 code review round 1 server fixes", () => {
  test("F1 gateway-status.json is not overwritten before the catch-up startup window is durable", () => {
    const start = source.indexOf("function publishGatewayStatus(): void {");
    const body = source.slice(start, source.indexOf("\n}\n", start));
    const guard = body.indexOf("if (inboundCatchup && !inboundCatchup.startupPersisted()) return");
    expect(guard).toBeGreaterThan(0);
    expect(guard).toBeLessThan(body.indexOf("gatewayHealthFiles.writeStatus("));
  });

  test("F2/F4 a retry reuses only the roundtable budget decision; every access check runs again", () => {
    const gateBody = source.slice(source.indexOf("async function gate(msg: Message)"), source.indexOf("\nasync function isMentioned("));
    const reuse = gateBody.indexOf("if (roundtableAdmissions.has(msg.id)) return { action: 'deliver', access }");
    expect(reuse).toBeGreaterThan(0);
    for (const check of ["if (access.dmPolicy === 'disabled') return { action: 'drop' }", "if (!policy) return { action: 'drop' }",
      "if (groupAllowFrom.length > 0 && !groupAllowFrom.includes(senderId)) {"]) {
      expect(gateBody.indexOf(check)).toBeGreaterThan(0);
      expect(gateBody.indexOf(check)).toBeLessThan(reuse);
    }
    expect(reuse).toBeLessThan(gateBody.indexOf("decideTopicThreadHandling("));
    expect(gateBody).toContain("if (decision.handle) roundtableAdmissions.remember(msg.id)");
    const body = source.slice(source.indexOf("async function handleInbound(msg: Message, origin: 'live' | 'catchup')"), source.indexOf("\nclient.once('ready'"));
    expect(body).toContain("const result = await gate(msg)");
    expect(body).toContain("if (outcome === 'done') roundtableAdmissions.forget(msg.id)");
    expect(body).not.toContain("retryAdmissions");
  });
});

describe("FLY-5394 F4 real gate() on retry", () => {
  const start = source.indexOf("async function gate(msg: Message): Promise<GateResult> {");
  const gateCode = new Bun.Transpiler({ loader: "ts" }).transformSync(source.slice(start, source.indexOf("\nasync function isMentioned(", start)));
  const self = "100000000000000001";
  const peer = "100000000000000002";
  const build = (access: { current: Record<string, unknown> }, budget: ReturnType<typeof createThreadBudgetStore>, memo: AdmissionMemo,
    rtCfg: Record<string, unknown> = { channelId: "rt", replyInThread: true, autoContinue: true, budgetN: 1 },
    probe: { calls: number } = { calls: 0 }) =>
    new Function("loadAccess", "pruneExpired", "saveAccess", "ChannelType", "RT_CFG", "isRoundtableTopicThread", "client",
      "isMentioned", "resolveGroupMentionPatterns", "shouldProbeTopicThreadMembership", "isRoundtableThreadMember",
      "decideTopicThreadHandling", "rtBudget", "roundtableAdmissions", "randomBytes",
      "isDecisionRoomThread", "decideDecisionRoomThreadHandling", `${gateCode}; return gate`)(
      () => access.current, () => false, () => {}, { DM: 1 },
      rtCfg, isRoundtableTopicThread,
      { user: { id: self } },
      async (msg: { content: string }) => msg.content.includes("<@lead>"), () => [], () => true,
      async () => { probe.calls++; return true; },
      decideTopicThreadHandling, budget, memo, () => Buffer.from("abc"),
      isDecisionRoomThread, decideDecisionRoomThreadHandling);
  const msg = (channelId: string, parentId: string | null, content: string, users: string[] = []) => ({
    id: "900000000000000001", channelId, content, author: { id: peer, bot: true },
    channel: { type: 0, isThread: () => parentId !== null, parentId },
    mentions: { users: new Set(users) },
  });

  test("a non-durable roundtable admission is reused once, but a revoked sender is dropped", async () => {
    const access = { current: { dmPolicy: "allowlist", allowFrom: [], groups: { rt: { requireMention: true, allowFrom: [] } }, pending: {} } as Record<string, unknown> };
    const budget = createThreadBudgetStore();
    seedThreadBudget(budget, "thread", 1);
    const memo = new AdmissionMemo();
    const gate = build(access, budget, memo);
    const m = msg("thread", "rt", "continuing");
    expect((await gate(m)).action).toBe("deliver");
    expect(budget.budgets.get("thread")).toBe(0);
    expect((await gate(m)).action).toBe("deliver");
    expect(budget.budgets.get("thread")).toBe(0);
    const withoutMemo = build(access, budget, new AdmissionMemo());
    expect((await withoutMemo(m)).action).toBe("drop");
    access.current = { ...access.current, groups: { rt: { requireMention: true, allowFrom: ["100000000000000003"] } } };
    expect((await gate(m)).action).toBe("drop");
    access.current = { ...access.current, dmPolicy: "disabled", groups: { rt: { requireMention: true, allowFrom: [] } } };
    expect((await gate(m)).action).toBe("drop");
  });

  test("FLY-6988 R10: real gate requires this bot in Discord's user mention list after restart", async () => {
    const access = { current: { dmPolicy: "allowlist", allowFrom: [], groups: { rt: { requireMention: true, allowFrom: [] } }, pending: {} } };
    const gate = build(access, createThreadBudgetStore(), new AdmissionMemo());
    expect((await gate(msg("thread", "rt", "<@lead>", [peer]))).action).toBe("drop");
    expect((await gate(msg("thread", "rt", "<@lead>", [self]))).action).toBe("deliver");
  });

  test("an edited message outside the roundtable is gated on its current content", async () => {
    const access = { current: { dmPolicy: "allowlist", allowFrom: [], groups: { core: { requireMention: true, allowFrom: [] } }, pending: {} } as Record<string, unknown> };
    const memo = new AdmissionMemo();
    const gate = build(access, createThreadBudgetStore(), memo);
    expect((await gate(msg("core", null, "hi <@lead>"))).action).toBe("deliver");
    expect((await gate(msg("core", null, "hi (edited, no mention)"))).action).toBe("drop");
  });
});

describe("FLY-6555 real gate() — decision-room thread owner rule", () => {
  const start = source.indexOf("async function gate(msg: Message): Promise<GateResult> {");
  const gateCode = new Bun.Transpiler({ loader: "ts" }).transformSync(source.slice(start, source.indexOf("\nasync function isMentioned(", start)));
  const self = "100000000000000001";
  const founder = "100000000000000009";
  const other = "100000000000000002";
  const cfg = { channelId: "rt", decisionChannelId: "dr", replyInThread: true, autoContinue: true, budgetN: 12 };
  const accessWith = (groups: Record<string, unknown>) => ({ current: { dmPolicy: "allowlist", allowFrom: [], groups, pending: {} } as Record<string, unknown> });
  const drGroup = { requireMention: true, allowFrom: [], mentionPatterns: [] };
  const build = (access: ReturnType<typeof accessWith>, probe = { calls: 0 }, rtCfg: Record<string, unknown> | undefined = cfg) =>
    new Function("loadAccess", "pruneExpired", "saveAccess", "ChannelType", "RT_CFG", "isRoundtableTopicThread", "client",
      "isMentioned", "resolveGroupMentionPatterns", "shouldProbeTopicThreadMembership", "isRoundtableThreadMember",
      "decideTopicThreadHandling", "rtBudget", "roundtableAdmissions", "randomBytes",
      "isDecisionRoomThread", "decideDecisionRoomThreadHandling", `${gateCode}; return gate`)(
      () => access.current, () => false, () => {}, { DM: 1 },
      rtCfg, isRoundtableTopicThread,
      { user: { id: self } },
      async (msg: { content: string }) => msg.content.includes("<@lead>"), () => [], () => true,
      async () => { probe.calls++; return true; },
      decideTopicThreadHandling, createThreadBudgetStore(), new AdmissionMemo(), () => Buffer.from("abc"),
      isDecisionRoomThread, decideDecisionRoomThreadHandling);
  const threadMsg = (opts: { parentId: string | null; ownerId?: string | null; author?: { id: string; bot: boolean }; content?: string }) => ({
    id: "900000000000000002", channelId: "thread-1", content: opts.content ?? "hello", author: opts.author ?? { id: founder, bot: false },
    channel: { type: 11, isThread: () => opts.parentId !== null, parentId: opts.parentId, ownerId: opts.ownerId ?? null },
    mentions: { users: new Set<string>() },
  });

  test("founder (human) in a decision thread this bot owns → delivered without @, no membership probe", async () => {
    const probe = { calls: 0 };
    const gate = build(accessWith({ dr: drGroup }), probe);
    expect((await gate(threadMsg({ parentId: "dr", ownerId: self }))).action).toBe("deliver");
    expect(probe.calls).toBe(0);
  });

  test("founder in a decision thread owned by ANOTHER bot, no @ → dropped (even if this bot is a member)", async () => {
    const probe = { calls: 0 };
    const gate = build(accessWith({ dr: drGroup }), probe);
    expect((await gate(threadMsg({ parentId: "dr", ownerId: other }))).action).toBe("drop");
    expect((await gate(threadMsg({ parentId: "dr", ownerId: null }))).action).toBe("drop");
    expect(probe.calls).toBe(0);
  });

  test("founder @ this bot in a thread owned by another bot → delivered", async () => {
    const gate = build(accessWith({ dr: drGroup }));
    expect((await gate(threadMsg({ parentId: "dr", ownerId: other, content: "hi <@lead>" }))).action).toBe("deliver");
  });

  test("a bot author (claw receipt) in my own decision thread without @ → dropped; with @ → delivered", async () => {
    const gate = build(accessWith({ dr: drGroup }));
    const claw = { id: other, bot: true };
    expect((await gate(threadMsg({ parentId: "dr", ownerId: self, author: claw }))).action).toBe("drop");
    expect((await gate(threadMsg({ parentId: "dr", ownerId: self, author: claw, content: "<@lead> ping" }))).action).toBe("deliver");
  });

  test("this bot's own message in its own decision thread → dropped", async () => {
    const gate = build(accessWith({ dr: drGroup }));
    expect((await gate(threadMsg({ parentId: "dr", ownerId: self, author: { id: self, bot: true }, content: "<@lead>" }))).action).toBe("drop");
  });

  test("no FLY-6462 group for the decision channel → dropped before the owner rule", async () => {
    const gate = build(accessWith({ rt: { requireMention: true, allowFrom: [] } }));
    expect((await gate(threadMsg({ parentId: "dr", ownerId: self }))).action).toBe("drop");
  });

  test("group allowFrom still applies in a decision thread", async () => {
    const gate = build(accessWith({ dr: { ...drGroup, allowFrom: ["100000000000000003"] } }));
    expect((await gate(threadMsg({ parentId: "dr", ownerId: self }))).action).toBe("drop");
  });

  test("decision channel top level (not a thread) stays mention-only: no @ → dropped, @ → delivered", async () => {
    const gate = build(accessWith({ dr: drGroup }));
    expect((await gate({ ...threadMsg({ parentId: null }), channelId: "dr", channel: { type: 0, isThread: () => false, parentId: null } })).action).toBe("drop");
    expect((await gate({ ...threadMsg({ parentId: null, content: "<@lead> x" }), channelId: "dr", channel: { type: 0, isThread: () => false, parentId: null } })).action).toBe("deliver");
  });

  test("decisionChannelId not configured (old routing file) → decision threads keep today's mention-only gate", async () => {
    const gate = build(accessWith({ dr: drGroup }), { calls: 0 }, { channelId: "rt", replyInThread: true, autoContinue: true, budgetN: 1 });
    expect((await gate(threadMsg({ parentId: "dr", ownerId: self }))).action).toBe("drop");
    expect((await gate(threadMsg({ parentId: "dr", ownerId: self, content: "<@lead>" }))).action).toBe("deliver");
  });

  test("roundtable threads keep the member/budget path (unchanged)", async () => {
    const probe = { calls: 0 };
    const gate = build(accessWith({ rt: { requireMention: true, allowFrom: [] } }), probe);
    expect((await gate(threadMsg({ parentId: "rt", ownerId: other }))).action).toBe("deliver");
    expect(probe.calls).toBe(1);
  });
});

describe("FLY-6555 server wiring of the closeout note", () => {
  const body = source.slice(source.indexOf("  // FLY-6555 closeout note"), source.indexOf("\n  const inboundMeta"));
  const run = new Function("RT_CFG", "msg", "client", "content", "wantsDecisionThreadNote", "fetchDecisionThreadNote", "FOUNDER_ID",
    `return (async () => { ${new Bun.Transpiler({ loader: "ts" }).transformSync(`async function wiring() { ${body}; return inboundText }`)}; return wiring() })()`);
  const msg = { channelId: "T1", author: { id: "founder", bot: false }, channel: { isThread: () => true, parentId: "dr", ownerId: "me" } };
  const client = { user: { id: "me" } };

  test("appends the Bridge note when the policy asks for it, and only then", async () => {
    const seen: unknown[] = [];
    const wants = (info: unknown, selfId: string, founderId: string) => { seen.push([info, selfId, founderId]); return true; };
    expect(await run({}, msg, client, "她的话", wants, async (id: string) => `附注 ${id}`, "founder")).toBe("她的话\n\n附注 T1");
    expect(seen[0]).toEqual([{ isThread: true, parentId: "dr", ownerId: "me", authorId: "founder", authorIsBot: false }, "me", "founder"]);
    let fetched = 0;
    expect(await run({}, msg, client, "她的话", () => false, async () => { fetched++; return "x"; }, "founder")).toBe("她的话");
    expect(await run(undefined, msg, client, "她的话", () => true, async () => { fetched++; return "x"; }, "founder")).toBe("她的话");
    expect(fetched).toBe(0);
  });

  test("no note from the Bridge leaves the message as she wrote it", async () => {
    expect(await run({}, msg, client, "她的话", () => true, async () => null, "founder")).toBe("她的话");
  });

  test("both delivery paths carry the same text", () => {
    const after = source.slice(source.indexOf("  const inboundMeta"));
    expect(after).toContain("text: inboundText,");
    expect(after).toContain("content: inboundText,");
  });
});

describe("FLY-8941 real gate() — threads of a group that names people in allowFrom", () => {
  const start = source.indexOf("async function gate(msg: Message): Promise<GateResult> {");
  const end = source.indexOf("\n// The /discord:access skill", start);
  const gateCode = new Bun.Transpiler({ loader: "ts" }).transformSync(source.slice(start, end));
  const self = "100000000000000001";
  const peer = "100000000000000002";
  const founder = "100000000000000009";
  const stranger = "100000000000000007";
  const access = (groups: Record<string, unknown>) => ({ dmPolicy: "allowlist", allowFrom: [], groups, pending: {}, mentionPatterns: ["\\bAriel\\b"] });
  const daily = { requireMention: true, allowFrom: [founder] };
  // The real isMentioned runs too: names, reply references and forwards must all
  // be judged by the code the gate actually calls.
  const build = (current: ReturnType<typeof access>, sent: string[] = []) =>
    new Function("loadAccess", "pruneExpired", "saveAccess", "ChannelType", "RT_CFG", "client",
      "resolveGroupMentionPatterns", "recentSentIds", `${gateCode}; return gate`)(
      () => current, () => false, () => {}, { DM: 1 }, undefined, { user: { id: self } },
      resolveGroupMentionPatterns, new Set(sent));
  const msg = (opts: { ownerId?: string | null; thread?: boolean; author?: { id: string; bot: boolean }; content?: string; pings?: string[]; everyone?: boolean; refId?: string; refAuthor?: string } = {}) => {
    const thread = opts.thread ?? true;
    return {
      id: "900000000000000003", channelId: thread ? "thread-1" : "daily", content: opts.content ?? "hello",
      author: opts.author ?? { id: founder, bot: false },
      channel: { type: thread ? 11 : 0, isThread: () => thread, parentId: thread ? "daily" : null, ownerId: thread ? opts.ownerId ?? null : null },
      // As discord.js does it: `users` holds direct @s and pinging replies; `has`
      // also answers true for @everyone, @here and a role ping.
      mentions: {
        users: new Set(opts.pings ?? []),
        has: (user: { id: string }) => opts.everyone === true || (opts.pings ?? []).includes(user.id),
      },
      reference: opts.refId ? { messageId: opts.refId } : null,
      fetchReference: async () => ({ author: { id: opts.refAuthor ?? peer } }),
    };
  };
  const action = async (gate: (m: unknown) => Promise<{ action: string }>, m: unknown) => (await gate(m)).action;

  test("a thread this bot opened delivers a listed person without @", async () => {
    const gate = build(access({ daily }));
    expect(await action(gate, msg({ ownerId: self }))).toBe("deliver");
  });

  test("a thread another bot opened needs Discord's own mention: a name in the text is not one", async () => {
    const gate = build(access({ daily }));
    expect(await action(gate, msg({ ownerId: peer }))).toBe("drop");
    expect(await action(gate, msg({ ownerId: peer, content: "Ariel 那份呢" }))).toBe("drop");
    expect(await action(gate, msg({ ownerId: peer, pings: [self] }))).toBe("deliver");
  });

  test("an everyone or role ping does not call this bot into another bot's thread", async () => {
    const gate = build(access({ daily }));
    expect(await action(gate, msg({ ownerId: peer, everyone: true }))).toBe("drop");
    expect(await action(gate, msg({ ownerId: self, everyone: true }))).toBe("deliver");
    // The channel top level keeps counting it.
    expect(await action(gate, msg({ thread: false, everyone: true }))).toBe("deliver");
  });

  test("a thread the person opened herself, or with an unknown owner, needs the mention too", async () => {
    const gate = build(access({ daily }));
    expect(await action(gate, msg({ ownerId: founder }))).toBe("drop");
    expect(await action(gate, msg({ ownerId: null }))).toBe("drop");
    expect(await action(gate, msg({ ownerId: founder, pings: [self] }))).toBe("deliver");
  });

  test("in another bot's thread, forwarding or quietly quoting this bot's message is not a mention", async () => {
    const gate = build(access({ daily }), ["800000000000000001"]);
    const forward = msg({ ownerId: peer, content: "", refId: "800000000000000001", refAuthor: self });
    expect(await action(gate, forward)).toBe("drop");
    expect(await action(gate, msg({ ownerId: peer, refId: "800000000000000001", refAuthor: self }))).toBe("drop");
    expect(await action(gate, msg({ ownerId: peer, refId: "800000000000000001", refAuthor: self, pings: [self] }))).toBe("deliver");
  });

  test("a name in the text still calls this bot at the top level of the same channel", async () => {
    const gate = build(access({ daily }));
    expect(await action(gate, msg({ thread: false, content: "Ariel 今天的呢" }))).toBe("deliver");
    expect(await action(gate, msg({ thread: false }))).toBe("drop");
  });

  test("a listed bot still needs a mention in this bot's own thread, and unlisted people stay out", async () => {
    const gate = build(access({ daily: { requireMention: true, allowFrom: [founder, peer] } }));
    const bot = { id: peer, bot: true };
    expect(await action(gate, msg({ ownerId: self, author: bot }))).toBe("drop");
    expect(await action(gate, msg({ ownerId: self, author: bot, pings: [self] }))).toBe("deliver");
    const unlisted = { id: stranger, bot: false };
    expect(await action(gate, msg({ ownerId: self, author: unlisted }))).toBe("drop");
    expect(await action(gate, msg({ ownerId: self, author: unlisted, pings: [self] }))).toBe("drop");
  });

  test("a group without allowFrom keeps the old thread gate", async () => {
    const gate = build(access({ daily: { requireMention: true, allowFrom: [] } }));
    expect(await action(gate, msg({ ownerId: self }))).toBe("drop");
    expect(await action(gate, msg({ ownerId: peer, content: "Ariel 那份呢" }))).toBe("deliver");
  });
});

// FLY-8849 — run the real tool handler and the real guard call, with Discord and
// the Bridge stubbed.
describe("FLY-8849 the reply tool and the founder ping list", () => {
  const founder = "400000000000000004";
  const listed = "111111111111111111";
  const offList = "222222222222222222";
  const compile = (code: string) => new Bun.Transpiler({ loader: "ts" }).transformSync(code);
  const section = (from: string, to: string) => {
    const start = source.indexOf(from);
    const stop = source.indexOf(to, start);
    expect(start).toBeGreaterThan(-1);
    expect(stop).toBeGreaterThan(start);
    return source.slice(start, stop + to.length);
  };
  const guardCode = compile(section("async function callReplyGuard(", "\n}\n"));
  const handlerCode = compile(
    section("mcp.setRequestHandler(CallToolRequestSchema, async req => {", "\n})\n")
      .replace("mcp.setRequestHandler(CallToolRequestSchema, async req => {", "const handler = async req => {")
      .replace(/\n\}\)\n$/, "\n}\n"),
  );

  function fixture(options: { guard?: () => Promise<Response>; replyToMode?: string; issueToken?: boolean } = {}) {
    const sent: unknown[] = [];
    const edits: unknown[] = [];
    const reads: string[] = [];
    const guardCalls: string[] = [];
    const authors: Record<string, string> = { "from-founder": founder, "from-lead": "555555555555555555" };
    const channel = (id: string, parentId: string | null) => ({
      id,
      parentId,
      isThread: () => parentId !== null,
      send: async (payload: unknown) => { sent.push(payload); return { id: `sent-${sent.length}` }; },
      messages: {
        fetch: async (messageId: string) => {
          reads.push(messageId);
          if (!authors[messageId]) throw new Error("Unknown Message");
          return { author: { id: authors[messageId] }, edit: async (text: string) => { edits.push(text); return { id: messageId }; } };
        },
      },
    });
    let answer = options.guard ?? (async () => Response.json({ allow: true, founderPingChannels: [listed] }));
    const callReplyGuard = new Function("process", "fetch", "localHasIssueToken", "isCoreChannel", `${guardCode}; return callReplyGuard`)(
      { env: { BRIDGE_URL: "http://bridge", TEAMLEAD_API_TOKEN: "t", LEAD_ID: "l", PROJECT_NAME: "p" }, stderr: { write() {} } },
      async (_url: string, init: RequestInit) => { guardCalls.push(String(init.body)); return answer(); },
      () => !!options.issueToken,
      () => false,
    );
    const deps: Record<string, unknown> = {
      resetTypingIdle: () => {}, stopTypingKeepalive: () => {},
      resolveOutboundText: (args: { text: string }) => ({ text: args.text }),
      shouldStripRoundtableReplyTo: () => false, rtRedirectedSource: new Set(), rtMemberThreads: new Set(),
      callReplyGuard, guardDenyResult: (deny: unknown) => deny, RT_CFG: undefined,
      fetchAllowedChannel: async (id: string) =>
        id === "thread-under-listed" ? channel(id, listed) : id === "thread-off-list" ? channel(id, offList) : channel(id, null),
      assertSendable: () => {}, statSync: () => ({ size: 1 }), MAX_ATTACHMENT_BYTES: 1,
      loadAccess: () => ({ replyToMode: options.replyToMode }), MAX_CHUNK_LIMIT: 2000,
      chunk: (text: string) => text.split("|"), sendReplyChunks,
      gatewayHealth: { trackedSend: (_id: string, send: () => Promise<unknown>) => send() },
      replyRetryOpts: { maxRetries: 0, baseMs: 1, capMs: 1, sleep: async () => {}, jitterRand: () => 0 },
      noteSent: () => {}, shouldSeedInitiatorBudget: () => false, seedThreadBudget: () => {}, rtBudget: {},
      shouldSilenceReplyPing, FOUNDER_ID: founder,
    };
    const handler = new Function(...Object.keys(deps), `${handlerCode}; return handler`)(...Object.values(deps));
    return {
      sent, edits, reads, guardCalls,
      setGuard: (next: () => Promise<Response>) => { answer = next; },
      call: (name: string, args: Record<string, unknown>) => handler({ params: { name, arguments: args } }),
    };
  }
  const quiet = { parse: ["users", "roles", "everyone"], repliedUser: false };
  const reference = (messageReference: string) => ({ messageReference, failIfNotExists: false });

  test.each([offList, "thread-off-list"])("off the list (%s) a founder quote does not ping her", async (chat_id) => {
    const f = fixture();
    await f.call("reply", { chat_id, text: "a|b", reply_to: "from-founder" });
    expect(f.sent).toEqual([
      { content: "a", reply: reference("from-founder"), allowedMentions: quiet },
      { content: "b" },
    ]);
  });

  test.each([
    ["quoting another Lead", { chat_id: offList, reply_to: "from-lead" }],
    ["a listed channel", { chat_id: listed, reply_to: "from-founder" }],
    ["a thread under a listed channel", { chat_id: "thread-under-listed", reply_to: "from-founder" }],
    ["a quoted message that cannot be read", { chat_id: offList, reply_to: "gone" }],
  ])("sends exactly what it sends today for %s", async (_label, args) => {
    const f = fixture();
    await f.call("reply", { ...args, text: "a" });
    expect(f.sent).toEqual([{ content: "a", reply: reference(args.reply_to) }]);
  });

  test("keeps today's ping when this call got no list, even after one that did", async () => {
    const f = fixture();
    await f.call("reply", { chat_id: offList, text: "a", reply_to: "from-founder" });
    for (const answer of [
      async () => Response.json({ allow: true }),
      async () => { throw new Error("bridge down"); },
      async () => new Response("", { status: 404 }),
    ]) {
      f.setGuard(answer);
      f.sent.length = 0;
      await f.call("reply", { chat_id: offList, text: "a", reply_to: "from-founder" });
      expect(f.sent).toEqual([{ content: "a", reply: reference("from-founder") }]);
    }
  });

  test("a guard answer of null still allows an issue-bearing reply, as before", async () => {
    const f = fixture({ guard: async () => Response.json(null), issueToken: true });
    await f.call("reply", { chat_id: offList, text: "a", reply_to: "from-founder" });
    expect(f.sent).toEqual([{ content: "a", reply: reference("from-founder") }]);
  });

  test("an edit running between a reply's guard call and its send changes nothing", async () => {
    const f = fixture();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    f.setGuard(async () => { await held; return Response.json({ allow: true, founderPingChannels: [listed] }); });
    const reply = f.call("reply", { chat_id: offList, text: "a", reply_to: "from-founder" });
    f.setGuard(async () => Response.json({ allow: true, founderPingChannels: [offList] }));
    await f.call("edit_message", { chat_id: offList, message_id: "from-lead", text: "later" });
    release();
    await reply;
    expect(f.edits).toEqual(["later"]);
    expect(f.sent).toEqual([{ content: "a", reply: reference("from-founder"), allowedMentions: quiet }]);
  });

  test("replyToMode off neither quotes nor reads the original", async () => {
    const f = fixture({ replyToMode: "off" });
    await f.call("reply", { chat_id: offList, text: "a", reply_to: "from-founder" });
    expect(f.sent).toEqual([{ content: "a" }]);
    expect(f.reads).toEqual([]);
  });

  test("no longer asks Leads to send a new message so the founder's device pings", () => {
    expect(source).not.toContain("device pings");
    expect(source).toContain("Edits don\\'t trigger push notifications.");
  });
});
