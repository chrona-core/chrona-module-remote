import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { moduleManifestSchema } from "@chrona/contracts/steward";
import { createScriptSandbox } from "../Chrona/packages/host/src/runtime/script-sandbox";
import { testDb } from "../Chrona/packages/kernel/src/__testing__/test-db";
import { installTestModuleVersion } from "../Chrona/packages/kernel/src/__testing__/module-release-test-fixture";
import { snapshotModuleMaterial, storeVersionMaterial } from "../Chrona/packages/kernel/src/modules/module-artifacts";
import { callSync, kernelOrigin } from "../Chrona/packages/kernel/src/modules/module-calls";
import { moduleSupervisor } from "../Chrona/packages/kernel/src/modules/module-supervisor";
import { registerSystemModules } from "../Chrona/packages/kernel/src/system/system-modules";
import { createRuns, liveRuns } from "../Chrona/packages/kernel/src/execution/runs";
import { startLocalProvider } from "../Chrona/packages/kernel/src/execution/local-runtime";
import { createProviderChannel } from "../Chrona/packages/kernel/src/agent/provider-channel";
import type { StewardPorts } from "../Chrona/packages/kernel/src/ports";
import "../Chrona/packages/kernel/src/modules/module-effects";
import { Store } from "../chrona-module-chat/state";
import { createRemoteDaemon, type AgentDriver, type RemoteOutcome } from "../chrona-provider-kit/src";

const token = "offline-integration-token-53af";
async function until<T>(read: () => Promise<T>, ready: (value: T) => boolean): Promise<T> {
  for (let attempt = 0; attempt < 150; attempt++) {
    const result = await read();
    if (ready(result)) return result;
    await Bun.sleep(25);
  }
  throw new Error("Expected Run state was not observed");
}

async function installPackaged(ports: StewardPorts, workspaceId: string, directory: string) {
  const manifest = moduleManifestSchema.parse(await Bun.file(join(directory, "module.json")).json());
  const hash = await storeVersionMaterial(join(ports.dataDir, "platform"), await snapshotModuleMaterial(dirname(directory), basename(directory)));
  const module = await ports.db.module.create({ data: { workspaceId, name: manifest.name, status: "active", activeHash: hash } });
  await ports.db.moduleVersion.create({ data: { moduleId: module.id, hash, manifest, source: "user", status: "approved", intent: {}, report: {} } });
  return { ...module, hash };
}

async function verifyInWeb(ports: StewardPorts, workspaceId: string, remoteId: string, onlineUrl: string) {
  const webDirectory = join(import.meta.dir, "../chrona-module-web");
  const web = await installPackaged(ports, workspaceId, webDirectory);
  const chat = await installPackaged(ports, workspaceId, join(import.meta.dir, "../chrona-module-chat"));
  const configuration = join(ports.dataDir, "platform", "data", web.id);
  const apiKey = "remote-browser-fixture-key";
  await mkdir(configuration, { recursive: true });
  await Bun.write(join(configuration, "web-host.json"), JSON.stringify({ apiKey }));
  const supervisor = moduleSupervisor(ports);
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const url = new URL(request.url);
    const listener = await supervisor.listener(url.pathname.startsWith("/api/web/") ? "/api/web" : "/");
    if (!listener) return new Response("Web listener unavailable", { status: 503 });
    const headers = new Headers(request.headers);
    headers.set("x-chrona-module-token", listener.token);
    return fetch(`${listener.endpoint}${url.pathname}${url.search}`, { method: request.method, headers, body: request.body, signal: request.signal });
  } });
  const puppeteer = createRequire(join(webDirectory, "package.json"))("puppeteer-core") as typeof import("../chrona-module-web/node_modules/puppeteer-core");
  let browser: Awaited<ReturnType<typeof puppeteer.launch>> | undefined;
  try {
    await supervisor.reconcile();
    await until(async () => {
      const response = await fetch(new URL("/api/web/pages", server.url), { headers: { Authorization: `Bearer ${apiKey}` } });
      expect(response.status).toBe(200);
      return await response.json() as { module: string; id: string }[];
    }, pages => pages.some(page => page.module === "remote" && page.id === "settings") && pages.some(page => page.module === "chat" && page.id === "main"));
    const setup = await fetch(new URL("/api/web/auth/setup", server.url), { method: "POST", headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" }, body: JSON.stringify({ password: "remote-fixture-password" }) });
    expect(setup.status).toBe(200);
    browser = await puppeteer.launch({ executablePath: process.env.CHRONA_TEST_CHROME ?? "/run/current-system/sw/bin/google-chrome", headless: true,
      args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-background-networking"] });
    const page = await browser.newPage();
    await page.goto(server.url.href);
    expect(await page.evaluate(async () => (await fetch("/api/web/auth/login", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "remote-fixture-password" }) })).status)).toBe(200);
    await page.goto(new URL(`/apps/${remoteId}?tab=settings`, server.url).href);
    await page.waitForFunction(() => document.body.innerText.includes("Add a host") || document.body.innerText.includes("添加远程主机"), { timeout: 8000 }).catch(async error => {
      throw new Error(`Remote settings did not mount: ${(await page.$eval("body", body => body.innerText)).slice(0, 1200)}`, { cause: error });
    });
    for (const [slug, endpoint] of [["online", onlineUrl], ["offline", "http://127.0.0.1:1"]]) {
      await page.$$eval("form", (forms, fields) => {
        const form = forms.find(item => item.querySelector<HTMLInputElement>("[name=slug]:not([readonly])"))!;
        for (const [key, value] of Object.entries(fields)) form.querySelector<HTMLInputElement>(`[name=${key}]`)!.value = value;
        form.requestSubmit();
      }, { slug, name: slug, endpoint });
      await page.waitForFunction(slug => Array.from(document.querySelectorAll<HTMLInputElement>("[name=slug][readonly]")).some(input => input.value === slug), { timeout: 5000 }, slug);
    }
    for (const [width, height] of [[1440, 900], [1024, 768], [390, 844]]) {
      await page.setViewport({ width, height });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
    await page.goto(new URL("/p/chat/main", server.url).href);
    await page.waitForSelector(".chat-model-button", { timeout: 8000 });
    await page.click(".chat-model-button");
    await page.waitForSelector('[role=option]:not([aria-disabled="true"])', { timeout: 8000 });
    expect(await page.$$eval('[role=option][aria-disabled="true"]', options => options.length)).toBeGreaterThan(0);
    for (const [width, height] of [[1440, 900], [1024, 768], [390, 844]]) {
      await page.setViewport({ width, height });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
    await page.click('[role=option]:not([aria-disabled="true"])');
    await page.waitForFunction(() => document.querySelector(".chat-model-button")?.textContent?.includes("Fixture"), { timeout: 5000 });
    return chat;
  } finally { await browser?.close(); server.stop(true); }
}

test("Chat through the built remote module supports multiple hosts, confirmation, streaming, resume, injection and stop", async () => {
  registerSystemModules();
  const dataDir = await mkdtemp(join(tmpdir(), "chrona-remote-chat-test-")), db = testDb({ injectedAgent: false });
  const databases = await db.$queryRawUnsafe<{ name: string; file: string }[]>("PRAGMA database_list");
  const workspaceId = (await db.workspace.create({ data: { name: "isolated remote Chat" } })).id;
  const finished = new Map<string, PromiseWithResolvers<RemoteOutcome>>();
  let admittedSession: string | null = null, injected: string | undefined;
  const driver: AgentDriver = {
    async health() { return { name: "Fixture", available: true, complete: false, supportsRunModel: true, sandboxed: false,
      error: null, hostname: "fixture-daemon", platform: "linux", workspaceRoot: "/remote-workspace" }; },
    async listModels() { return { defaultModel: "fixture/model", nextCursor: null, models: [{ id: "fixture/model", label: "Fixture", effort: { options: ["off", "high"], default: "off" } }] }; },
    async startSession(run, emit, beforeLaunch) {
      beforeLaunch();
      admittedSession = run.sessionId;
      const receipt = Promise.withResolvers<RemoteOutcome>();
      finished.set(run.operationId, receipt);
      if (run.prompt === "fail tool") {
        emit({ kind: "tool_call", callId: "call-invalid", name: "m_remote_echo_say", args: { value: "bad", token: "bad" }, key: "remote-echo-bad" });
      } else if (run.prompt !== "stop turn") {
        emit({ kind: "live_partial", text: run.sessionId ? "continued stream" : "remote streamed" });
        if (!run.sessionId) emit({ kind: "tool_call", callId: "call-1", name: "m_remote_echo_say", args: { value: "ping", token: "page-2" }, key: "remote-echo" });
      }
      return { done: receipt.promise,
        async inject(message) {
          injected = message;
          if (run.prompt === "second turn") {
            emit({ kind: "transcript_item", item: { kind: "text", at: new Date().toISOString(), text: "continued reply" } });
            receipt.resolve({ outcome: "finished", sessionId: "fixture-session", error: null });
          }
        },
        async toolResult(callId, result) {
          if (callId === "call-invalid") {
            expect(result).toEqual({ error: "remote-echo.say: validation error: invalid token cursor" });
            emit({ kind: "transcript_item", item: { kind: "text", at: new Date().toISOString(), text: "handled validation error" } });
            receipt.resolve({ outcome: "finished", sessionId: "fixture-session", error: null });
            return;
          }
          expect(result).toEqual({ output: { value: "pong" } });
          emit({ kind: "transcript_item", item: { kind: "text", at: new Date().toISOString(), text: "remote reply" } });
          receipt.resolve({ outcome: "finished", sessionId: "fixture-session", error: null });
        },
        async abort() { receipt.resolve({ outcome: "failed", sessionId: "fixture-session", error: "aborted" }); },
      };
    },
  };
  const daemon = createRemoteDaemon({ driver, token, journal: join(dataDir, "daemon.sqlite") });
  let startRejection: 413 | 429 | undefined;
  const http = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    if (startRejection && new URL(request.url).pathname === "/v1/operations/start") return new Response(null, { status: startRejection });
    return daemon.fetch(request);
  } });
  const sandbox = createScriptSandbox({ dataDir });
  const ports: StewardPorts = { db, dataDir, sandbox: { ...sandbox.health, startModule: sandbox.startModule }, now: () => new Date(), publicUrl: null,
    secrets: async () => ({ online: token, offline: token }),
    ...(process.env.CHRONA_REMOTE_BROWSER === "1" ? { packages: { async install({ dir }: { dir: string }) {
      // The packaged Web runtime and Chat entry do not load external npm modules.
      await mkdir(join(dir, "node_modules"));
      return { errors: [], installed: { npm: true, python: false, packages: {} } };
    } } } : {}) };
  let store: Store | undefined;
  const liveIds = new Set<string>();
  const channels: ReturnType<typeof createProviderChannel>[] = [];
  try {
    const remote = await installPackaged(ports, workspaceId, join(import.meta.dir, "dist", "module"));
    const browserChat = process.env.CHRONA_REMOTE_BROWSER === "1" ? await verifyInWeb(ports, workspaceId, remote.id, http.url.origin) : undefined;
    const chat = browserChat ?? await db.module.create({ data: { workspaceId, name: "chat", status: "active", activeHash: "fixture" } });
    const chatManifest = moduleManifestSchema.parse(await Bun.file(join(import.meta.dir, "../chrona-module-chat/module.json")).json());
    const chatHash = browserChat?.hash ?? await installTestModuleVersion(ports, chat, chatManifest);
    const echo = await db.module.create({ data: { workspaceId, name: "remote-echo", status: "active", activeHash: "fixture" } });
    await installTestModuleVersion(ports, echo, moduleManifestSchema.parse({ name: echo.name, entry: "index.ts", keepAlive: true,
      tools: [{ name: "say", description: "Echo a test value", policy: "ask", visibility: ["modules"], parameters: { type: "object", properties: { value: { type: "string" }, token: { type: "string" } }, required: ["value", "token"] }, output: {} }] }), "echo",
    `import { on, ModelError } from "chrona"; on("tool", event => { if (event.args.token === "bad") throw new ModelError("invalid", "validation error: invalid token cursor"); return { result: { value: event.args.token === "page-2" ? "pong" : "invalid cursor" } }; });`);
    const origin = { ...kernelOrigin(workspaceId), caller: { kind: "module" as const, moduleId: chat.id, module: "chat", hash: chatHash } };
    const owner = { ...kernelOrigin(workspaceId), caller: { kind: "owner" as const, via: null } };
    for (const [slug, endpoint] of [["online", http.url.origin], ["offline", "http://127.0.0.1:1"], ["missing", http.url.origin]]) {
      await callSync(ports, owner, { moduleId: remote.id, tool: "save-host" }, { slug, endpoint, name: slug, enabled: true });
    }
    const catalog = (await callSync(ports, origin, "agent.providers", {})).output;
    expect(catalog).toMatchObject({ items: [{ id: "remote-missing", available: false }, { id: "remote-offline", available: false }, { id: "remote-online", available: true }] });
    expect((await callSync(ports, origin, "agent.inspect", { providerId: "remote-online", query: "models", version: 1 })).output)
      .toMatchObject({ data: { models: [{ id: "fixture/model", effort: { options: ["off", "high"] } }] } });
    store = new Store(join(dataDir, "chat"), join(dataDir, "chat-content"), async (target, args, options) => (await callSync(ports, origin, target, args, options)).output);
    const chatStore = store;
    const conversation = chatStore.create("remote-online", [{ moduleId: echo.id, tool: "say" }]);
    async function send(key: string, prompt: string) {
      const current = chatStore.get(conversation.id);
      chatStore.draft(conversation.id, { draft: prompt }, current.revision);
      const sent = await chatStore.operate(conversation.id, key, "send", {});
      const runs = createRuns(ports, workspaceId), run = await runs.claimNext("foreground");
      expect(run?.id).toBe(sent.active?.runId);
      if (!run) throw new Error("Run was not admitted");
      const channel = createProviderChannel(ports, run);
      channels.push(channel);
      const handle = await startLocalProvider(ports, workspaceId, { runId: run.id, token: run.token, lane: "foreground", cwd: run.cwd,
        sessionDir: join(dataDir, "sessions", run.sessionId!, ".chrona", "sessions"), sessionId: run.session?.providerSessionId ?? null,
        prompt, systemPrompt: "Fixture", resources: "configured", deadline: run.deadlineAt, events: channel.events });
      liveRuns.set(run.id, handle); liveIds.add(run.id);
      const done = handle.done.then(outcome => runs.finish(run.id, outcome, { stopEvidence: "provider_exited" }));
      return { id: run.id, done };
    }
    const first = await send("first", "first turn");
    const waiting = await until(() => chatStore.reconcile(conversation.id), value => Boolean(value.active?.interactions.length));
    expect(waiting.active).toMatchObject({ liveReply: "remote streamed" });
    const card = waiting.active!.interactions[0];
    await chatStore.operate(conversation.id, "confirm", "answer", { questionId: card.id, answer: { decision: "submit", value: 0 } });
    await until(async () => (await db.run.findUniqueOrThrow({ where: { id: first.id } })).status, value => value === "finished");
    await first.done;
    const read = await until(() => chatStore.reconcile(conversation.id), value => !value.active);
    expect(JSON.stringify(read.messages)).toContain("remote reply");
    expect(JSON.stringify(read.messages)).not.toContain("missing_record_ids");
    const next = await send("second", "second turn");
    await until(() => chatStore.reconcile(conversation.id), value => value.active?.liveReply === "continued stream");
    expect(admittedSession).toBe("fixture-session");
    await chatStore.operate(conversation.id, "inject", "message", { text: "steer" });
    expect(injected).toBe("steer");
    await next.done;
    const continued = await until(() => chatStore.reconcile(conversation.id), value => !value.active);
    expect(JSON.stringify(continued.messages)).toContain("continued reply");
    const invalidTurn = await send("invalid-tool", "fail tool");
    const waitingInvalid = await until(() => chatStore.reconcile(conversation.id), value => Boolean(value.active?.interactions.length));
    await chatStore.operate(conversation.id, "confirm-invalid", "answer", { questionId: waitingInvalid.active!.interactions[0]!.id, answer: { decision: "submit", value: 0 } });
    await invalidTurn.done;
    const afterInvalid = await until(() => chatStore.reconcile(conversation.id), value => !value.active);
    expect(JSON.stringify(afterInvalid.messages)).toContain("handled validation error");
    const stopped = await send("third", "stop turn");
    await until(async () => finished.has(stopped.id), Boolean);
    const hostTool = { moduleId: remote.id, tool: "save-host" };
    const host = { slug: "online", endpoint: http.url.origin, name: "Renamed online", enabled: false };
    expect((await callSync(ports, owner, hostTool, host)).output).toMatchObject({ name: host.name, enabled: false });
    await expect(callSync(ports, owner, hostTool, { ...host, endpoint: "https://other.invalid" })).rejects.toThrow("unsettled conversation");
    await chatStore.operate(conversation.id, "stop", "stop", {});
    await stopped.done;
    expect((await db.run.findUniqueOrThrow({ where: { id: stopped.id } })).stopStatus).toBe("confirmed");
    await callSync(ports, owner, hostTool, { ...host, enabled: true });
    async function rejectedRun(key: string, systemPrompt: string, beforeStart: () => void) {
      await callSync(ports, origin, "agent.run", { providerId: "remote-online", prompt: key, lane: "background" }, { key });
      const runs = createRuns(ports, workspaceId), queued = await runs.claimNext("background");
      if (!queued) throw new Error("Run was not queued");
      beforeStart();
      const handle = await startLocalProvider(ports, workspaceId, { runId: queued.id, token: queued.token, lane: "background", cwd: queued.cwd,
        sessionDir: join(dataDir, "sessions", queued.sessionId!, ".chrona", "sessions"), sessionId: null, prompt: key,
        systemPrompt, resources: "configured", deadline: queued.deadlineAt });
      const outcome = await handle.done;
      await runs.finish(queued.id, outcome, { stopEvidence: "provider_exited" });
      expect(finished.has(queued.id)).toBe(false);
      return outcome;
    }
    expect(await rejectedRun("capacity", "Fixture", () => { startRejection = 429; })).toMatchObject({ outcome: "unavailable", error: "Remote daemon is at capacity" });
    expect(await rejectedRun("body-limit", "Fixture", () => { startRejection = 413; })).toMatchObject({ outcome: "unavailable", error: "Request exceeds the remote daemon body limit" });
    expect(await rejectedRun("long-prompt", "a".repeat(200_000), () => { startRejection = undefined; })).toMatchObject({ outcome: "unavailable", error: "Run exceeds the remote provider protocol limits" });
    expect(await rejectedRun("queue-offline", "Fixture", () => http.stop(true))).toMatchObject({ outcome: "unavailable", error: "Remote daemon did not respond" });
    const page1 = (await callSync(ports, origin, "agent.read", { runId: first.id, transcriptPage: { limit: 2 } })).output as { transcriptPage: { items: { id: string; text: string }[]; nextCursor: string | null } };
    expect(page1.transcriptPage.items).toEqual([
      expect.objectContaining({ id: expect.stringContaining(first.id), text: "remote reply" }),
      expect.objectContaining({ id: expect.stringContaining(next.id), text: "continued reply" }),
    ]);
    expect(page1.transcriptPage.nextCursor).toBeTruthy();
    const page2 = (await callSync(ports, origin, "agent.read", { runId: first.id, transcriptPage: { limit: 2, cursor: page1.transcriptPage.nextCursor! } })).output as { transcriptPage: { items: { id: string; text: string }[]; nextCursor: string | null } };
    expect(page2.transcriptPage.items).toEqual([
      expect.objectContaining({ id: expect.stringContaining(invalidTurn.id), text: "handled validation error" }),
    ]);
    expect(page2.transcriptPage.nextCursor).toBeNull();
  } finally {
    store?.close();
    for (const id of liveIds) liveRuns.delete(id);
    for (const channel of channels) await channel.close();
    for (const receipt of finished.values()) receipt.resolve({ outcome: "failed", sessionId: null, error: null });
    await moduleSupervisor(ports).stop();
    http.stop(true); daemon.close();
    await db.$disconnect();
    await rm(dataDir, { recursive: true, force: true });
    await rm(dirname(databases.find(row => row.name === "main")!.file), { recursive: true, force: true });
  }
}, 45_000);
