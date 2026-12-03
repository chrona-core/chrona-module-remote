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
import { createDirectoryBrowser } from "../chrona-provider-kit/src/transport/directories";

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

async function verifyInWeb(ports: StewardPorts, workspaceId: string, remoteId: string, onlineUrl: string, projectPath: string, setOnline: (online: boolean) => void) {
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
    }, pages => pages.some(page => page.module === "chat" && page.id === "main"));
    const setup = await fetch(new URL("/api/web/auth/setup", server.url), { method: "POST", headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" }, body: JSON.stringify({ password: "remote-fixture-password" }) });
    expect(setup.status).toBe(200);
    browser = await puppeteer.launch({ executablePath: process.env.CHRONA_TEST_CHROME ?? "/run/current-system/sw/bin/google-chrome", headless: true,
      args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-background-networking"] });
    const page = await browser.newPage();
    await page.goto(server.url.href);
    expect(await page.evaluate(async () => (await fetch("/api/web/auth/login", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "remote-fixture-password" }) })).status)).toBe(200);
    await page.goto(new URL(`/modules/${remoteId}?tab=settings`, server.url).href);
    for (const [slug, endpoint] of [["online", onlineUrl], ["offline", "http://127.0.0.1:1"]]) {
      await page.waitForFunction(() => Array.from(document.querySelectorAll("button")).some(button => button.textContent === "添加远端主机" && !button.disabled), { timeout: 8000 });
      await page.$$eval("button", buttons => buttons.find(button => button.textContent === "添加远端主机")!.click());
      await page.waitForSelector('[role="dialog"] input[name="slug"]');
      await page.$eval('[role="dialog"] form', (form, fields) => {
        for (const [key, value] of Object.entries(fields)) form.querySelector<HTMLInputElement>(`[name=${key}]`)!.value = value;
        form.querySelector<HTMLInputElement>("[name=enabled]")!.checked = true;
        form.querySelector<HTMLInputElement>("[data-settings-credential]")!.value = "offline-integration-token-53af";
        (form as HTMLFormElement).requestSubmit();
      }, { slug, name: slug, endpoint });
      await page.waitForFunction(endpoint => document.querySelector("main")?.textContent?.includes(endpoint), { timeout: 5000 }, endpoint);
    }
    await page.$$eval('main li', rows => rows.find(row => row.querySelector('strong')?.textContent === 'online')!.querySelectorAll('button')[1]!.click());
    await page.waitForFunction(() => document.querySelector('main')?.textContent?.includes('连接成功'), { timeout: 8000 });
    await page.waitForFunction(() => Array.from(document.querySelectorAll('main li')).find(row => row.querySelector('strong')?.textContent === 'online')?.querySelector('button')?.disabled === false);
    await page.$$eval('main li', rows => rows.find(row => row.querySelector('strong')?.textContent === 'online')!.querySelector('button')!.click());
    await page.waitForSelector('[role="dialog"] input[name="slug"][disabled]');
    await page.$eval('[role="dialog"] form', form => {
      form.querySelector<HTMLInputElement>('input[name="name"]')!.value = 'fixture-online';
      (form as HTMLFormElement).requestSubmit();
    });
    await page.waitForFunction(() => document.querySelector('main')?.textContent?.includes('fixture-online'));
    const ownerHeaders = { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' };
    const settingsEndpoint = new URL(`/api/web/modules/${remoteId}/settings`, server.url);
    const extra = await fetch(settingsEndpoint, { method: 'POST', headers: ownerHeaders,
      body: JSON.stringify({ action: 'upsert-item', collection: 'hosts', item: { slug: 'extra', name: 'Extra host', endpoint: 'http://127.0.0.1:2', enabled: false } }) });
    expect(extra.ok).toBe(true);
    const savedSecret = await fetch(new URL('/api/web/secrets/remote_provider_tokens', server.url), { method: 'POST', headers: ownerHeaders,
      body: JSON.stringify({ value: { extra: token } }) });
    expect(savedSecret.ok).toBe(true);
    await page.reload();
    await page.waitForFunction(() => document.querySelector('main')?.textContent?.includes('Extra host'));
    await page.$$eval('main li', rows => rows.find(row => row.querySelector('strong')?.textContent === 'Extra host')!.querySelectorAll('button')[2]!.click());
    await page.waitForSelector('[role="alertdialog"] button[data-variant="danger"]');
    await page.click('[role="alertdialog"] button[data-variant="danger"]');
    await page.waitForFunction(() => !document.querySelector('main')?.textContent?.includes('Extra host'));
    for (const [width, height] of [[1440, 900], [1024, 768], [390, 844]]) {
      await page.setViewport({ width, height });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
    await page.goto(new URL("/p/chat/main", server.url).href);
    await page.waitForSelector(".chat-model-button", { timeout: 8000 });
    await page.click(".chat-model-button");
    await page.waitForSelector('[role=option]:not([aria-disabled="true"])', { timeout: 8000 });
    expect(await page.$$eval('.ui-picker-group-label', labels => labels.some(label => label.textContent?.includes('Offline')))).toBe(true);
    for (const [width, height] of [[1440, 900], [1024, 768], [390, 844]]) {
      await page.setViewport({ width, height });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
    await page.click('[role=option]:not([aria-disabled="true"])');
    await page.waitForFunction(() => document.querySelector(".chat-model-button")?.textContent?.includes("Fixture"), { timeout: 5000 });
    const button = async (label: string) => {
      await page.waitForFunction(text => [...document.querySelectorAll('button')].some(item => item.textContent?.trim() === text && !item.disabled), { timeout: 5000 }, label);
      await page.$$eval('button', (items, text) => items.find(item => item.textContent?.trim() === text && !item.disabled)!.click(), label);
    };
    await page.waitForSelector('.chat-welcome button[aria-label="Choose working directory"]', { timeout: 5000 });
    await page.click('.chat-welcome button[aria-label="Choose working directory"]');
    await page.waitForSelector('[role="dialog"] button[aria-label="Enter a path"]:not(:disabled)');
    await page.click('[role="dialog"] button[aria-label="Enter a path"]');
    await page.waitForSelector('[role="dialog"] input[aria-label="Directory path"]:not(:disabled)');
    await page.$eval<HTMLInputElement>('[role="dialog"] input[aria-label="Directory path"]', input => { input.focus(); input.select(); });
    await page.keyboard.type(projectPath);
    await button('Go');
    await page.waitForFunction(path => document.querySelector('[role="dialog"] .ui-picker-target')?.textContent === path, { timeout: 5000 }, projectPath);
    expect(await page.$eval('nav[aria-label="Directory path"] [aria-current="location"]', item => item.getAttribute('title'))).toBe(projectPath);
    await button('Select this directory');
    await page.type('textarea', 'browser remote project');
    await page.click('button[aria-label="Send"]');
    await page.waitForFunction(() => document.querySelector('.chat-header .chat-workspace')?.textContent?.includes('Save as project'));
    const admitted = await until(() => ports.db.run.findFirst({ where: { prompt: { startsWith: 'browser remote project' } }, include: { agentProvider: true } }), run => !!run);
    expect(admitted?.cwd).not.toBe(projectPath);
    expect(admitted?.agentProvider?.providerOptions).toMatchObject({ remoteCwd: projectPath });
    const runs = createRuns(ports, workspaceId);
    const claimed = await runs.claimNext('foreground');
    if (!claimed || claimed.id !== admitted?.id) throw new Error('Project run was not claimed');
    const channel = createProviderChannel(ports, claimed);
    try {
      const handle = await startLocalProvider(ports, workspaceId, { runId: claimed.id, token: claimed.token, lane: 'foreground', cwd: claimed.cwd,
        sessionDir: join(ports.dataDir, 'sessions', claimed.sessionId!, '.chrona', 'sessions'), sessionId: null,
        prompt: claimed.prompt, systemPrompt: 'Fixture', resources: 'configured', deadline: claimed.deadlineAt, events: channel.events });
      await runs.finish(claimed.id, await handle.done, { stopEvidence: 'provider_exited' });
    } finally { channel.close(); }
    await page.reload();
    await page.waitForFunction(() => document.body.textContent?.includes('project reply'), { timeout: 6000 });
    await button('Save as project');
    await button('Save');
    await page.waitForFunction(() => !document.querySelector('[role="dialog"]') && !document.querySelector('.chat-header .chat-workspace button'));
    setOnline(false);
    await page.reload();
    await page.waitForFunction(() => document.body.textContent?.includes('is offline'));
    await page.type('textarea', 'draft while offline');
    expect(await page.$eval('button[aria-label="Send"]', button => (button as HTMLButtonElement).disabled)).toBe(true);
    expect(await page.evaluate(() => document.body.textContent?.includes('project reply'))).toBe(true);
    const conversationId = new URL(page.url()).searchParams.get('conversation');
    const owner = { ...kernelOrigin(workspaceId), caller: { kind: 'owner' as const, via: null } };
    const mirrored = (await callSync(ports, owner, { moduleId: chat.id, tool: 'transcript-page' }, { id: conversationId, runId: claimed.id })).output as { json: string };
    expect(JSON.parse(mirrored.json)).toMatchObject({ status: 'available', items: [{ text: 'project reply' }] });
    setOnline(true);
    await button('Retry connection');
    await page.waitForFunction(() => !document.body.textContent?.includes('is offline'));
    expect(await page.$eval('textarea', node => (node as HTMLTextAreaElement).value)).toBe('draft while offline');
    expect(await page.$eval('button[aria-label="Send"]', button => (button as HTMLButtonElement).disabled)).toBe(false);
    for (const [width, height] of [[1440, 900], [1024, 768], [390, 844]]) {
      await page.setViewport({ width, height });
      for (const language of ['en', 'zh-CN']) {
        for (const theme of ['light', 'dark']) {
          await page.evaluate((language, theme) => { localStorage.setItem('chrona.web.language', language); localStorage.setItem('chrona.theme', theme); }, language, theme);
          await page.reload();
          await page.waitForSelector('.chat-header .chat-workspace', { timeout: 5000 });
          expect(await page.evaluate(({language, theme}) => document.documentElement.lang === language && document.documentElement.dataset.theme === theme &&
            document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight, { language, theme })).toBe(true);
        }
      }
    }
    return chat;
  } finally { await browser?.close(); server.stop(true); }
}

test("Chat through the built remote module supports multiple hosts, confirmation, streaming, resume, injection and stop", async () => {
  registerSystemModules();
  const dataDir = await mkdtemp(join(tmpdir(), "chrona-remote-chat-test-")), db = testDb({ injectedAgent: false });
  const databases = await db.$queryRawUnsafe<{ name: string; file: string }[]>("PRAGMA database_list");
  const workspaceId = (await db.workspace.create({ data: { name: "isolated remote Chat" } })).id;
  let online = true;
  const projectPath = join(dataDir, 'browser-project');
  await mkdir(join(projectPath, '.git'), { recursive: true });
  const finished = new Map<string, PromiseWithResolvers<RemoteOutcome>>();
  let admittedSession: string | null = null, admittedCwd: string | undefined, injected: string | undefined;
  const driver: AgentDriver = {
    async health() { return { name: "Fixture", available: true, complete: false, supportsRunModel: true, sandboxed: false,
      error: null, hostname: "fixture-daemon", platform: "linux", workspaceRoot: "/remote-workspace" }; },
    async listModels() { return { defaultModel: "fixture/model", nextCursor: null, models: [{ id: "fixture/model", label: "Fixture", effort: { options: ["off", "high"], default: "off" } }] }; },
    async startSession(run, emit, beforeLaunch) {
      beforeLaunch();
      admittedSession = run.sessionId;
      admittedCwd = run.cwd;
      const receipt = Promise.withResolvers<RemoteOutcome>();
      finished.set(run.operationId, receipt);
      if (run.prompt.startsWith('browser remote project')) {
        emit({ kind: 'transcript_item', item: { kind: 'text', at: new Date().toISOString(), text: 'project reply' } });
        receipt.resolve({ outcome: 'finished', sessionId: 'browser-project-session', error: null });
      } else if (run.prompt === "fail tool") {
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
  const directories = await createDirectoryBrowser(dataDir);
  const daemon = createRemoteDaemon({ driver, token, directories, journal: join(dataDir, "daemon.sqlite") });
  let startRejection: 413 | 429 | undefined;
  const http = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    if (!online) return new Response(null, { status: 503 });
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
    const browserChat = process.env.CHRONA_REMOTE_BROWSER === "1" ? await verifyInWeb(ports, workspaceId, remote.id, http.url.origin, projectPath, value => { online = value; }) : undefined;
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
    const missingHost = { slug: "missing", endpoint: http.url.origin, name: "missing", enabled: true };
    await callSync(ports, owner, { moduleId: remote.id, tool: "settings" }, { action: "delete-item", collection: "hosts", itemKey: missingHost.slug });
    const removed = (await callSync(ports, origin, "agent.providers", {})).output as { items: { id: string; available: boolean; inspections?: { query: string }[] }[] };
    const removedProvider = removed.items.find(({ id }) => id === "remote-missing-pi");
    expect(removedProvider?.available).toBe(false);
    expect(removedProvider?.inspections?.some(({ query }) => query === "directories") ?? false).toBe(false);
    const offlineProvider = removed.items.find(({ id }) => id === "remote-offline-pi");
    expect(offlineProvider?.available).toBe(false);
    expect(offlineProvider?.inspections).toContainEqual({ query: "directories", scope: "provider", version: 1 });
    await callSync(ports, owner, { moduleId: remote.id, tool: "save-host" }, missingHost);
    const catalog = (await callSync(ports, origin, "agent.providers", {})).output as typeof removed;
    expect(catalog.items.find(({ id }) => id === "remote-missing-pi")?.inspections).toContainEqual({ query: "directories", scope: "provider", version: 1 });
    expect(catalog).toMatchObject({ items: expect.arrayContaining([{ id: "remote-missing-pi", available: false }, { id: "remote-offline-pi", available: false }, { id: "remote-online-pi", available: true }].map(item => expect.objectContaining(item))) });
    expect((await callSync(ports, origin, "agent.inspect", { providerId: "remote-online-pi", query: "environment", version: 1 })).output)
      .toMatchObject({ data: { locality: "remote", hostId: "online", driver: "pi", defaultCwd: dataDir } });
    expect((await callSync(ports, origin, "agent.inspect", { providerId: "remote-online-pi", query: "directories", version: 1, args: { path: dataDir } })).output)
      .toMatchObject({ data: { currentPath: dataDir, entries: expect.arrayContaining([{ name: 'browser-project', path: projectPath, isGitRepo: true }]) } });
    expect((await callSync(ports, origin, "agent.inspect", { providerId: "remote-online-pi", query: "models", version: 1 })).output)
      .toMatchObject({ data: { models: [{ id: "fixture/model", effort: { options: ["off", "high"] } }] } });
    store = new Store(join(dataDir, "chat"), join(dataDir, "chat-content"), async (target, args, options) => (await callSync(ports, origin, target, args, options)).output);
    const chatStore = store;
    const binding = { locality: 'remote' as const, hostId: 'online', hostName: 'Online', path: projectPath };
    const conversation = chatStore.create("remote-online-pi", [{ moduleId: echo.id, tool: "say" }], undefined, false, false, undefined, { ...binding, projectId: null });
    const sibling = chatStore.create('remote-online-pi', [], undefined, false, false, undefined, { ...binding, projectId: null });
    const project = chatStore.createProject(binding);
    expect(chatStore.get(conversation.id).workspace.projectId).toBe(project.id);
    expect(chatStore.get(sibling.id).workspace.projectId).toBe(project.id);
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
    expect(admittedCwd).toBe(projectPath);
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
      await callSync(ports, origin, "agent.run", { providerId: "remote-online-pi", prompt: key, lane: "background" }, { key });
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
