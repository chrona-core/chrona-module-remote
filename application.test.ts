import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentProviderRegisterInput, type AgentProviderRegistration } from "@chrona-org/provider-kit/contracts";
import fc from "fast-check";
import type { z } from "zod";
import { createRemoteApplication } from "./application";
import { endpoints } from "./schema";

const token = "remote-application-fixture-token";
const health = { name: "Pi", available: true, complete: false, supportsRunModel: true, sandboxed: false, error: null };
const daemonHealth = { ...health, hostname: "fixture-daemon", platform: "linux", workspaceRoot: "/remote" };
const directoryPolicy = { mode: "restricted", allowedRoots: ["/remote"] };
const modelPage = { defaultModel: "fixture/a", nextCursor: "+next/1", models: [{ id: "fixture/a", label: "A", effort: null }] };
const remoteCapabilities = { conversation: true, completion: false, native: false, images: false, interactions: false, resume: true, liveTranscript: true };
const host = { slug: "fixture_node", name: "Fixture node", enabled: true };
const providerId = "remote-fixture-node-pi";

async function createFixture(serve: (request: Request, url: URL) => Response | Promise<Response>, onRegister?: (registration: AgentProviderRegistration) => void,
  onTool?: (args: Record<string, unknown>) => Promise<unknown>, onHook?: (args: Record<string, unknown>) => unknown) {
  await using cleanup = new AsyncDisposableStack();
  const data = await mkdtemp(join(tmpdir(), "chrona-remote-application-test-"));
  cleanup.defer(() => rm(data, { recursive: true, force: true }));
  const registrations = new Map<string, AgentProviderRegistration>();
  const requests: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const url = new URL(request.url);
    requests.push(url.pathname);
    if (request.headers.get("authorization") !== `Bearer ${token}`) return new Response(null, { status: 401 });
    return serve(request, url);
  } });
  cleanup.defer(() => server.stop(true));
  let credentialGate: { started: PromiseWithResolvers<void>; proceed: PromiseWithResolvers<void> } | undefined;
  const notifications: unknown[] = [];
  const openApplication = () => createRemoteApplication(data, async (target, args) => {
    if (target === "agent.prune") {
      const keep = new Set(args.keep as string[]);
      for (const id of registrations.keys()) if (!keep.has(id)) registrations.delete(id);
      return {};
    }
    if (target === "agent.register") {
      const registration = agentProviderRegisterInput.parse(args);
      onRegister?.(registration);
      registrations.set(registration.id, registration);
      return {};
    }
    if (target === "runtime-callback.event") { notifications.push(args); return {}; }
    if (target === "runtime-callback.before-agent-start" && onHook) return onHook(args);
    if (target === "tool-delegation.invoke" && onTool) return onTool(args);
    if (target === "secrets.get") {
      expect(args).toEqual({ name: "remote_provider_tokens" });
      if (credentialGate) {
        const { started, proceed } = credentialGate;
        credentialGate = undefined;
        started.resolve();
        await proceed.promise;
      }
      return { value: { [host.slug]: token, disabled: token } };
    }
    throw new Error(`Unexpected runtime call: ${JSON.stringify(target)}`);
  });
  let app = openApplication();
  let configuration: import("./hosts-config").HostConfig[] = [];
  async function edit(change: object) {
    const result = endpoints.settings.output.parse(await app.handle("settings", { action: "validate", input: change }, { kind: "owner" }));
    if (!("settings" in result) || !result.settings) throw new Error("Missing settings patch");
    configuration = result.settings.hosts;
    app.configure(configuration);
    await app.activate();
  }
  async function save(item: import("./hosts-config").HostConfig) {
    await edit({ action: "upsert-item", collection: "hosts", item });
    return endpoints.hosts.output.parse(await app.handle("hosts", {})).find(row => row.slug === item.slug);
  }
  async function remove({ slug }: { slug: string }) {
    await edit({ action: "delete-item", collection: "hosts", itemKey: slug });
  }
  cleanup.defer(() => app.stop());
  const resources = cleanup.move();
  return {
    save, remove, data, registrations, requests, notifications, endpoint: server.url.origin,
    stopDaemon: () => server.stop(true),
    activate: () => app.activate(), refresh: () => app.refresh(),
    async restart() { await app.stop(); app = openApplication(); app.configure(configuration); app.resume(); },
    holdCredentials() {
      const started = Promise.withResolvers<void>(), proceed = Promise.withResolvers<void>();
      credentialGate = { started, proceed };
      return { started: started.promise, release: proceed.resolve };
    },
    async handle<Name extends keyof typeof endpoints>(name: Name, raw: unknown, caller?: { kind: string; module?: string }) {
      const output = await app.handle(name, raw, caller);
      return endpoints[name].output.parse(output) as z.output<(typeof endpoints)[Name]["output"]>;
    },
    [Symbol.asyncDispose]: () => resources.disposeAsync(),
  };
}

test("[REMOTE-001] [CONFIG-004] minimal host rows resolve defaults without writing them back during validation", async () => {
  await using fixture = await createFixture(() => Response.json(daemonHealth));
  const { endpoint, handle, registrations } = fixture;
  const row = { slug: host.slug, endpoint };
  const defaults = { ...row, name: row.slug, enabled: true, updatePolicy: "manual" };
  const preview = (item: object) => handle("settings", { action: "validate", input: { action: "upsert-item", collection: "hosts", item } });
  expect(await preview(row)).toEqual({ ok: true, message: "OK", settings: { hosts: [row] } });
  expect(await fixture.save(row)).toEqual({ ...row, name: row.slug, enabled: true, tokenConfigured: true });
  expect(await handle("settings", {})).toMatchObject({ values: { hosts: [defaults] } });
  expect(await handle("health", { providerId })).toEqual(health);
  const registration = registrations.get(providerId)!;
  expect(registration.name).toBe(`${row.slug} · Pi`);

  const other = { slug: "other", endpoint, name: "other", enabled: true, updatePolicy: "manual" } as const;
  await fixture.save(other);
  const changed = `${endpoint}/daemon`;
  expect(await preview({ ...defaults, endpoint: `${changed}/` })).toEqual({ ok: true, message: "OK",
    settings: { hosts: [{ ...row, endpoint: changed }, other] } });
  await fixture.remove(other);
  await fixture.save({ ...row, updatePolicy: "notify" });
  expect(registrations.get(providerId)!.configuration).toEqual(registration.configuration);
  expect(await preview({ ...row, name: "", updatePolicy: "" })).toEqual({ ok: true, message: "OK", settings: { hosts: [row] } });
});

test("[REMOTE-024] [REMOTE-001] [REMOTE-002] [REMOTE-004] application settings sort hosts, publish defaults and restore a removed provider under the same ID", async () => {
  await using fixture = await createFixture((_request, url) => {
    if (url.pathname === "/v1/health") return Response.json(daemonHealth);
    if (url.pathname === "/v1/models") return Response.json(modelPage);
    if (url.pathname === "/v1/pi-diagnostics") return Response.json({ version: "1.10.0", pin: "1.8.0", restricted: false,
      runtime: true, desktop: true, ssh: false, missing: ["ffmpeg"] });
    return new Response(null, { status: 404 });
  });
  const { handle, registrations, requests, endpoint } = fixture;
  expect(await handle("hosts", {})).toEqual([]);
  expect(await handle("settings", {})).toMatchObject({ version: 1, sections: [{ id: "remote", fields: [{
    key: "hosts", itemKey: "slug", fields: expect.arrayContaining([
      expect.objectContaining({ key: "slug", immutableOnEdit: true }),
      expect.objectContaining({ key: "enabled", defaultValue: true }),
    ]),
    secretBinding: { secretName: "remote_provider_tokens", fieldFromItemKey: true, requiredOnCreate: true }, rowAction: { id: "test" },
  }] }], values: { hosts: [] } });
  const node = { ...host, endpoint };
  const disabled = { slug: "disabled", name: "Disabled", endpoint, enabled: false };
  const noCredential = { slug: "no_credential", name: "No credential", endpoint, enabled: true };
  await fixture.save(noCredential);
  expect(await fixture.save({ ...node, endpoint: `${endpoint}///` })).toEqual({ ...node, tokenConfigured: true });
  await fixture.save(disabled);
  const hosts = await handle("hosts", {});
  expect(hosts).toEqual([
    { ...disabled, tokenConfigured: true }, { ...node, tokenConfigured: true }, { ...noCredential, tokenConfigured: false },
  ]);
  expect(JSON.stringify(hosts)).not.toContain(token);
  const original = registrations.get(providerId)!;
  expect(original).toMatchObject({ name: "Fixture node · Pi", protocolVersion: 1, capabilities: remoteCapabilities,
    endpoints: { health: "health", start: "start", status: "status", inject: "inject", abort: "abort", release: "release", transcript: "transcript", inspect: "inspect" },
    inspections: [...["models", "environment", "directories", "file", "preview"].map(query => ({ query, scope: "provider", version: 1 })), { query: "preview", scope: "provider", version: 2 }, { query: "preview", scope: "provider", version: 3 }],
    configuration: { tool: "settings" },
  });
  expect(original.configuration?.revision).toMatch(/^[0-9a-f]{64}$/);
  registrations.clear();
  registrations.set('remote-fixture-node', { ...original, id: 'remote-fixture-node' });
  await fixture.activate();
  expect(registrations.has('remote-fixture-node')).toBe(false);
  expect(registrations.get(providerId)).toEqual(original);
  const probe = { action: "item-action", collection: "hosts", itemKey: host.slug, actionId: "test" };
  expect(await handle("settings", probe)).toEqual({ ok: true, message: expect.stringMatching(/^连接成功（\d+ ms）.*默认 fixture\/a.*Pi 1\.10\.0.*受限委派不可用（绑定 1\.8\.0）.*SSH Agent 未配置.*未找到 ffmpeg$/) });
  expect(await handle("settings", {})).toMatchObject({ values: { hosts: [
    { slug: disabled.slug, _status: { label: "已停用" } },
    { slug: host.slug, _status: { label: "在线", tone: "success", detail: providerId } },
    { slug: noCredential.slug, _status: { label: "缺少凭据", tone: "warning" } },
  ] } });
  expect(await handle("test-host", { slug: disabled.slug })).toEqual(health);
  const callsBeforeHealth = requests.length;
  const disabledHealth = { ...health, available: false, error: "Remote host is disabled or removed" };
  expect(await handle("health", { providerId: "remote-disabled-pi" })).toEqual(disabledHealth);
  expect(await handle("health", { providerId: "remote-no-credential-pi" })).toEqual({ ...health, available: false, error: "Remote credential is missing" });
  expect(requests).toHaveLength(callsBeforeHealth);

  await fixture.remove({ slug: host.slug });
  const settings = await handle("settings", {});
  expect(settings).toMatchObject({ values: { hosts: [{ slug: disabled.slug }, { slug: noCredential.slug }] } });
  expect(registrations.has(providerId)).toBe(false);
  expect(registrations.has('remote-disabled-pi')).toBe(true);
  expect(registrations.has('remote-no-credential-pi')).toBe(true);
  expect(await handle("health", { providerId })).toEqual(disabledHealth);
  expect(await handle("test-host", { slug: host.slug })).toEqual(disabledHealth);
  await expect(handle("inspect", { providerId, query: "models", version: 1, configurationRevision: original.configuration?.revision }))
    .rejects.toMatchObject({ code: "conflict" });
  expect(requests).toHaveLength(callsBeforeHealth);
  expect(await fixture.save({ ...node, name: "Restored" })).toMatchObject({ ...node, name: "Restored" });
  expect(registrations.get(providerId)).toMatchObject({ name: "Restored · Pi", inspections: original.inspections });
  expect(await handle("settings", {})).toMatchObject({ values: { hosts: [
    { slug: disabled.slug }, { slug: host.slug, _status: { label: "待测试" } }, { slug: noCredential.slug },
  ] } });
  await fixture.remove({ slug: host.slug });
  expect(await handle("hosts", {})).not.toContainEqual(expect.objectContaining({ slug: host.slug }));
  await expect(fixture.remove({ slug: "unknown" })).rejects.toMatchObject({ code: "not_found" });
});

test("[REMOTE-003] [REMOTE-008] [REMOTE-009] an unconfirmed stop keeps the original host bound until terminal evidence arrives", async () => {
  const started = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  const requests: { path: string; body: unknown }[] = [];
  const terminal = { outcome: "failed", sessionId: null, error: "Fixture confirmed stop" } as const;
  let outcome: typeof terminal | null = null;
  let abortUnavailable = true, injectUnavailable = false;
  const operation = { operationId: "host-fence" };
  const base = `/v1/operations/${operation.operationId}`;
  await using fixture = await createFixture(async (request, url) => {
    const body = request.method === "POST" ? await request.json() : null;
    requests.push({ path: url.pathname, body });
    if (url.pathname === "/v1/health") return Response.json(daemonHealth);
    if (url.pathname === "/v1/operations/start") { started.resolve(); return Response.json(operation); }
    if (url.pathname === `${base}/inject`) return injectUnavailable ? new Response(null, { status: 503 }) : Response.json({ accepted: true });
    if (url.pathname === `${base}/abort`) {
      if (abortUnavailable) return new Response(null, { status: 503 });
      stopped.resolve();
      return Response.json({ requested: true });
    }
    if (url.pathname === `${base}/status`) return Response.json({ ...operation, outcome, failure: false });
    if (url.pathname === `${base}/events`) {
      if (!outcome) await Bun.sleep(100);
      return new Response(outcome ? `data: ${JSON.stringify({ seq: 1, event: { kind: "settled", outcome } })}\n\n` : "", { headers: { "content-type": "text/event-stream" } });
    }
    return new Response(null, { status: 404 });
  });
  const { handle, registrations } = fixture;
  const node = { ...host, endpoint: fixture.endpoint };
  await fixture.save(node);
  const input = { ...operation, callbacks: crypto.randomUUID(), providerId, configurationRevision: registrations.get(providerId)!.configuration!.revision,
    runId: "fenced-run", lane: "foreground", cwd: fixture.data, sessionDir: join(fixture.data, "fenced-session"), sessionId: null,
    prompt: "fixture", systemPrompt: "fixture", resources: "configured", deadline: null };
  expect(await handle("start", input)).toEqual(operation);
  await started.promise;
  const message = { ...operation, message: "Follow up on the original session" };
  expect(await handle("inject", message)).toEqual({ accepted: true });
  expect(requests).toContainEqual({ path: `${base}/inject`, body: { message: message.message } });
  injectUnavailable = true;
  await expect(handle("inject", message)).rejects.toMatchObject({ code: "unknown" });
  await expect(handle("abort", operation)).rejects.toMatchObject({ code: "unknown" });
  const replacement = `${fixture.endpoint}/replacement`;
  await expect(fixture.save({ ...node, endpoint: replacement })).rejects.toMatchObject({ code: "conflict" });
  await expect(fixture.remove({ slug: host.slug })).rejects.toMatchObject({ code: "conflict" });
  expect(await handle("hosts", {})).toEqual([{ ...node, tokenConfigured: true }]);
  expect(await handle("status", operation)).toEqual({ ...operation, outcome: null, failure: false });

  const disabled = { ...node, enabled: false };
  await fixture.save(disabled);
  const blocked = { operationId: "disabled-operation" };
  expect(await handle("start", { ...input, ...blocked, configurationRevision: registrations.get(providerId)!.configuration!.revision })).toEqual(blocked);
  expect(await handle("status", blocked)).toMatchObject({ ...blocked, outcome: { outcome: "unavailable" } });
  expect(requests.filter(request => request.path === "/v1/operations/start")).toHaveLength(1);
  abortUnavailable = false;
  expect(await handle("abort", operation)).toEqual({ requested: true });
  await stopped.promise;
  expect(await handle("status", operation)).toEqual({ ...operation, outcome: null, failure: false });
  await expect(fixture.remove({ slug: host.slug })).rejects.toMatchObject({ code: "conflict" });
  outcome = terminal;
  const deadline = Date.now() + 3_000;
  let state = await handle("status", operation);
  while (!state.outcome && Date.now() < deadline) {
    await Bun.sleep(25);
    state = await handle("status", operation);
  }
  expect(state).toEqual({ ...operation, outcome: terminal, failure: false });
  expect(await handle("abort", operation)).toEqual({ requested: true });
  expect(await fixture.save({ ...disabled, endpoint: replacement })).toMatchObject({ endpoint: replacement });
  await fixture.remove({ slug: host.slug });
  expect(await handle("hosts", {})).toEqual([]);
});

test("[REMOTE-009] cancellation while credentials are pending settles before the daemon receives a launch", async () => {
  await using fixture = await createFixture(() => new Response(null, { status: 500 }));
  const { handle, registrations, requests } = fixture;
  await fixture.save({ ...host, endpoint: fixture.endpoint });
  const operation = { operationId: "cancel-before-dispatch" };
  const gate = fixture.holdCredentials();
  try {
    expect(await handle("start", { ...operation, callbacks: crypto.randomUUID(), providerId, configurationRevision: registrations.get(providerId)!.configuration!.revision,
      runId: "cancelled-run", lane: "foreground", cwd: fixture.data, sessionDir: join(fixture.data, "cancelled-session"), sessionId: null,
      prompt: "fixture", systemPrompt: "fixture", resources: "configured", deadline: null })).toEqual(operation);
    await gate.started;
    expect(await handle("abort", operation)).toEqual({ requested: true });
    expect(await handle("status", operation)).toEqual({ ...operation, failure: false,
      outcome: { outcome: "failed", sessionId: null, error: "Remote operation cancelled before dispatch" } });
    expect(await handle("abort", operation)).toEqual({ requested: true });
  } finally { gate.release(); }
  await fixture.restart();
  expect(await handle("status", operation)).toMatchObject({ outcome: { outcome: "failed" } });
  expect(requests.filter(path => path !== "/v1/health")).toEqual([]);
});

test("[REMOTE-005] [REMOTE-010] [REMOTE-015] admitted remote inputs and terminal outcomes survive application restart", async () => {
  type Outcome = { outcome: "finished" | "failed" | "timed_out" | "unavailable"; sessionId: string | null; error: string | null };
  const terminal = new Map<string, Outcome>();
  const dispatched: Array<Record<string, unknown>> = [];
  const releases: string[] = [];
  let refuser = "", imageSupport = false;
  const images = [{ mime: "image/png", base64: "Zml4dHVyZQ==" }];
  await using fixture = await createFixture(async (request, url) => {
    if (url.pathname === "/v1/health") return Response.json({ ...daemonHealth, ...(imageSupport ? { drivers: [{
      driver: "pi", label: "Pi", available: true, capabilities: { ...remoteCapabilities, images: true },
      workspaceRoot: "/remote", directoryPolicy: { mode: "unrestricted", allowedRoots: [] },
    }] } : {}) });
    if (url.pathname === "/v1/operations/start") {
      const { run } = await request.json();
      dispatched.push(run);
      return Response.json({ operationId: run.operationId });
    }
    const [, , , id, action] = url.pathname.split("/");
    const outcome = terminal.get(id!) ?? null;
    if (action === "status") return Response.json({ operationId: id, outcome, failure: false });
    if (action === "events") {
      if (!outcome) await Bun.sleep(30);
      return new Response(outcome ? `data: ${JSON.stringify({ seq: 1, event: { kind: "settled", outcome } })}\n\n` : "", { headers: { "content-type": "text/event-stream" } });
    }
    if (action === "release") {
      releases.push(id!);
      return id === refuser ? new Response(null, { status: 503 }) : Response.json({ released: true });
    }
    return new Response(null, { status: 404 });
  });
  const { handle, registrations } = fixture;
  await fixture.save({ ...host, endpoint: fixture.endpoint });
  const tool = { name: "m_fixture_list", description: "fixture", parameters: { type: "object" }, reference: crypto.randomUUID() };
  const start = { callbacks: crypto.randomUUID(), providerId, configurationRevision: registrations.get(providerId)!.configuration!.revision,
    runId: "admitted-run", lane: "foreground", cwd: fixture.data, sessionDir: join(fixture.data, "admitted-session"), sessionId: "prior-session",
    prompt: "fixture", systemPrompt: "fixture", resources: "configured", deadline: null, model: "fixture/a",
    providerOptions: { remoteCwd: "/remote/selected" }, tools: [tool] };
  for (const [operationId, patch] of [
    ["stale-revision", { configurationRevision: "stale" }],
    ["remote-limit", { providerOptions: { remoteCwd: "/".repeat(8193) } }],
  ] as const) {
    expect(await handle("start", { ...start, ...patch, operationId })).toEqual({ operationId });
    expect(await handle("status", { operationId })).toMatchObject({ outcome: { outcome: "unavailable" } });
  }
  expect(registrations.get(providerId)?.capabilities.images).toBe(false);
  const rejected = { operationId: "image-rejected" };
  expect(await handle("start", { ...start, ...rejected, images })).toEqual(rejected);
  const rejectedDeadline = Date.now() + 2000;
  while (!(await handle("status", rejected)).outcome && Date.now() < rejectedDeadline) await Bun.sleep(20);
  expect(await handle("status", rejected)).toMatchObject({ outcome: { outcome: "unavailable", error: "The remote driver does not support image input" } });
  expect(dispatched).toEqual([]);
  imageSupport = true;
  await fixture.save({ ...host, endpoint: fixture.endpoint });
  expect(registrations.get(providerId)?.capabilities.images).toBe(true);
  for (const value of ["finished", "failed", "timed_out", "unavailable"] as const) {
    const operation = { operationId: `terminal-${value}` };
    const outcome = { outcome: value, sessionId: start.sessionId, error: value === "finished" ? null : "Synthetic failure" };
    const input = { ...start, ...operation, ...(value === "finished" ? { images } : {}) };
    expect(await handle("start", input)).toEqual(operation);
    expect(await handle("start", input)).toEqual(operation);
    await expect(handle("start", { ...input, model: "fixture/b" })).rejects.toMatchObject({ code: "conflict" });
    expect(await handle("release", operation)).toEqual({ released: true });
    expect(releases).not.toContain(operation.operationId);
    expect(await handle("status", operation)).toMatchObject({ outcome: null });
    terminal.set(operation.operationId, outcome);
    const deadline = Date.now() + 2000;
    while (!(await handle("status", operation)).outcome && Date.now() < deadline) await Bun.sleep(20);
    expect(await handle("status", operation)).toEqual({ ...operation, failure: false, outcome });
  }
  expect(dispatched).toHaveLength(terminal.size);
  expect(dispatched.find(run => run.operationId === "terminal-finished")?.images).toEqual(images);
  for (const run of dispatched) {
    expect(run).toMatchObject({ cwd: "/remote/selected", sessionId: start.sessionId, model: start.model,
      contextKey: expect.stringMatching(/^[a-f0-9]{64}$/), tools: [{ name: tool.name, description: tool.description, parameters: tool.parameters }] });
    const payload = JSON.stringify(run);
    for (const privateValue of [tool.reference, start.callbacks, start.cwd, start.sessionDir]) expect(payload).not.toContain(privateValue);
  }
  await fixture.restart();
  refuser = "terminal-failed";
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const [operationId, outcome] of terminal) {
      expect(await handle("status", { operationId })).toEqual({ operationId, failure: false, outcome });
      expect(await handle("release", { operationId })).toEqual({ released: true });
      expect(await handle("status", { operationId })).toEqual({ operationId, failure: false, outcome });
    }
    expect(log.mock.calls).toContainEqual([JSON.stringify({ component: "remote", event: "remote_release_failed", error: "Remote daemon returned HTTP 503" })]);
  } finally { log.mockRestore(); }
  expect(releases).toEqual([...terminal.keys()]);
  expect(dispatched).toHaveLength(terminal.size);
});

test("[REMOTE-006] [REMOTE-010] [REMOTE-011] the original operation recovers a lost start reply and releases only after settlement", async () => {
  const operation = { operationId: "recovered-operation" };
  const base = `/v1/operations/${operation.operationId}`;
  const started = Promise.withResolvers<void>();
  const delegated = Promise.withResolvers<Record<string, unknown>>();
  const completeTool = Promise.withResolvers<unknown>();
  const returnedTool = Promise.withResolvers<unknown>();
  const startPayloads: unknown[] = [];
  const eventPages: number[] = [];
  let disconnect = false, replayOldFrame = false, settled = false;
  const outcome = { outcome: "finished", sessionId: "original-session", error: null } as const;
  const at = "2025-01-01T00:00:00.000Z", messageId = "source.jsonl:42";
  const firstItem = { kind: "text" as const, id: "source.jsonl:10:0", at, text: "Historical first" };
  const lastItem = { kind: "text" as const, id: `${messageId}:0`, at, text: "Historical last", messageId };
  const batchCall = { kind: "tool" as const, id: `${messageId}:1`, at, tool: "tool_batch", args: "{}", messageId, callId: "source-batch" };
  const batchChild = { index: 0, toolName: "read" as const, isError: false, resultText: "output [redacted]", truncated: false };
  const batchResult = { kind: "result" as const, id: "source.jsonl:80:0", at, tool: "tool_batch", text: "batch output", error: false, callId: "source-batch",
    batchDetails: { items: [batchChild], total: 1, succeeded: 1, failed: 0 } };
  const frames = [
    { kind: "transcript_item", item: firstItem },
    { kind: "live_partial", text: "Streaming a response" },
    { kind: 'live_tool', callId: 'source-batch', draft: { at, tool: 'tool_batch', args: '{}', argumentChars: 146442, toolPhase: 'generating' } },
    { kind: "tool_call", name: "m_fixture_list", callId: "original-tool", key: "original-tool-key", args: {} },
    { kind: "transcript_item", item: lastItem },
    { kind: "transcript_item", item: batchCall },
    { kind: "transcript_item", item: { ...batchResult, batchDetails: { ...batchResult.batchDetails, items: [{ ...batchChild, resultText: `output ${token}` }] } } },
    { kind: "settled", outcome },
  ];
  await using fixture = await createFixture(async (request, url) => {
    if (url.pathname === "/v1/health") return Response.json(daemonHealth);
    if (url.pathname === "/v1/operations/start") {
      startPayloads.push(await request.json());
      if (startPayloads.length === 1) {
        disconnect = true;
        started.resolve();
      }
      return disconnect ? new Response(null, { status: 503 }) : Response.json(operation);
    }
    if (disconnect) return new Response(null, { status: 503 });
    if (url.pathname === `${base}/status`) return Response.json({ ...operation, outcome: settled ? outcome : null, failure: false });
    if (url.pathname === `${base}/tool-result`) { returnedTool.resolve(await request.json()); return Response.json({ accepted: true }); }
    if (url.pathname === `${base}/events`) {
      const after = Number(url.searchParams.get("afterSeq"));
      eventPages.push(after);
      const first = replayOldFrame ? 0 : after;
      replayOldFrame = false;
      const data = frames.slice(first, settled ? frames.length : 4).map((event, index) => `data: ${JSON.stringify({ seq: first + index + 1, event })}\n\n`).join("");
      if (!data) await Bun.sleep(30);
      return new Response(data, { headers: { "content-type": "text/event-stream" } });
    }
    if (url.pathname === `${base}/release`) return Response.json({ released: true });
    return new Response(null, { status: 404 });
  }, undefined, async args => { delegated.resolve(args); return completeTool.promise; });
  const { handle, registrations } = fixture;
  await fixture.save({ ...host, endpoint: fixture.endpoint });
  const tool = { name: "m_fixture_list", description: "fixture", parameters: { type: "object" }, reference: crypto.randomUUID() };
  const start = { ...operation, callbacks: crypto.randomUUID(), providerId, configurationRevision: registrations.get(providerId)!.configuration!.revision,
    runId: "original-run", lane: "foreground", cwd: fixture.data, sessionDir: join(fixture.data, "original-session"), sessionId: null,
    prompt: "fixture", systemPrompt: "fixture", resources: "configured", deadline: null, tools: [tool] };
  const history = { providerId, sessionDir: start.sessionDir, runId: operation.operationId };
  try {
    expect(await handle("start", start)).toEqual(operation);
    await started.promise;
    expect(await handle("status", operation)).toEqual({ ...operation, failure: false, outcome: null });
    expect(await handle("start", start)).toEqual(operation);
    disconnect = false;
    expect(await delegated.promise).toEqual({ reference: tool.reference, key: "original-tool-key", args: {} });
    expect(startPayloads).toEqual([startPayloads[0], startPayloads[0]]);
    const live = await handle("transcript", { ...history, limit: 3 });
    expect(live).toEqual([{ ...firstItem, id: `${operation.operationId}:1` },
      expect.objectContaining({ id: operation.operationId, partial: true, text: "Streaming a response" }),
      expect.objectContaining({ kind: 'tool', callId: 'source-batch', partial: true, argumentChars: 146442, toolPhase: 'generating' })]);
    expect(fixture.notifications).toContainEqual(expect.objectContaining({ event: { kind: 'progress', value: { phase: 'thinking', tool: 'tool_batch' } } }));
    expect(Array.isArray(live) && live[1]).not.toHaveProperty("messageId");
    expect(await handle("release", operation)).toEqual({ released: true });
    expect(fixture.requests).not.toContain(`${base}/release`);
    completeTool.resolve({ value: "tool-result" });
    expect(await returnedTool.promise).toEqual({ callId: "original-tool", result: { output: { value: "tool-result" } } });
  } finally { completeTool.resolve(null); }
  disconnect = true;
  await fixture.restart();
  expect(await handle("status", operation)).toEqual({ ...operation, failure: false, outcome: null });
  expect(await handle("start", start)).toEqual(operation);
  replayOldFrame = true;
  settled = true;
  disconnect = false;
  const deadline = Date.now() + 2500;
  while (!(await handle("status", operation)).outcome && Date.now() < deadline) await Bun.sleep(25);
  expect(await handle("status", operation)).toEqual({ ...operation, failure: false, outcome });
  expect(eventPages.filter(after => after === 4).length).toBeGreaterThanOrEqual(2);
  expect(startPayloads).toHaveLength(2);
  const expected = [
    { ...firstItem, id: `${operation.operationId}:1` },
    { ...lastItem, id: `${operation.operationId}:5` },
    { ...batchCall, id: `${operation.operationId}:6` },
    { ...batchResult, id: `${operation.operationId}:7` },
  ];
  const paged = [];
  let cursor: string | undefined;
  for (const item of expected) {
    const page = await handle("transcript", { ...history, limit: 1, page: true, ...(cursor ? { cursor } : {}) });
    if (Array.isArray(page)) throw new Error("Expected paged history");
    expect(page.items).toEqual([item]);
    expect(page.gaps).toEqual([]);
    paged.push(...page.items);
    cursor = page.nextCursor ?? undefined;
  }
  expect(cursor).toBeUndefined();
  expect(await handle("transcript", { ...history, limit: 10 })).toEqual(paged);
  expect(await handle("release", operation)).toEqual({ released: true });
  expect(fixture.requests.filter(path => path === `${base}/release`)).toHaveLength(1);
});

test("[REMOTE-007] [REMOTE-015] Remote relays granted tools and hooks, retains a result for redelivery and blocks work during stop", async () => {
  const operation = { operationId: "remote-tool-boundaries" };
  const base = `/v1/operations/${operation.operationId}`;
  const outcome = { outcome: "finished", sessionId: "remote-tool-session", error: null } as const;
  const tool = { name: "m_fixture_list", description: "fixture", parameters: { type: "object" }, reference: crypto.randomUUID() };
  const callbacks = crypto.randomUUID();
  const contribution = [{ reference: "local hook reference" }];
  const calls: unknown[] = [];
  const hooks: unknown[] = [];
  const deliveries: { callId: string; result: unknown }[] = [];
  const ready = Promise.withResolvers<void>();
  const stopping = Promise.withResolvers<void>();
  const requestTool = (callId: string, name = tool.name) => ({ kind: "tool_call", name, callId, key: `key-${callId}`, args: { callId } });
  const events = [
    { kind: "before_agent_start", callId: "failed-hook" }, { kind: "before_agent_start", callId: "hook" },
    requestTool("granted"), requestTool("ungranted", "m_fixture_missing"), requestTool("unknown"),
    requestTool("while-stopping"), requestTool("after-terminal"), { kind: "settled", outcome },
  ];
  const stopSequence = 6;
  let available = stopSequence - 1;
  let lostResult = false;
  let launched: unknown;
  await using fixture = await createFixture(async (request, url) => {
    if (url.pathname === "/v1/health") return Response.json({ ...daemonHealth, beforeAgentStart: true });
    if (url.pathname === "/v1/operations/start") { launched = await request.json(); return Response.json(operation); }
    if (url.pathname === `${base}/status`) return Response.json({ ...operation, outcome: available === events.length ? outcome : null, failure: false });
    if (url.pathname === `${base}/abort`) { available = Math.max(available, stopSequence); return Response.json({ requested: true }); }
    if (url.pathname === `${base}/tool-result`) {
      const delivery = await request.json() as (typeof deliveries)[number];
      deliveries.push(delivery);
      if (delivery.callId === "granted" && !lostResult) {
        lostResult = true;
        return new Response(null, { status: 503 });
      }
      if (["hook", "granted", "unknown", "ungranted"].every(callId => deliveries.some(item => item.callId === callId))) ready.resolve();
      return Response.json({ accepted: true });
    }
    if (url.pathname === `${base}/events`) {
      const after = Number(url.searchParams.get("afterSeq"));
      const data = events.slice(after, available).map((event, index) => `data: ${JSON.stringify({ seq: after + index + 1, event })}\n\n`).join("");
      if (after === stopSequence) stopping.resolve();
      if (!data) await Bun.sleep(25);
      return new Response(data, { headers: { "content-type": "text/event-stream" } });
    }
    return new Response(null, { status: 404 });
  }, undefined, async args => {
    calls.push(args);
    if (args.key === "key-unknown") throw new Error(`No response for ${token}`);
    return { value: "delegated answer" };
  }, args => {
    hooks.push(args);
    if (hooks.length === 1) throw new Error(`Internal hook failure for ${token}`);
    return contribution;
  });
  const { handle, registrations } = fixture;
  await fixture.save({ ...host, endpoint: fixture.endpoint });
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    await handle("start", { ...operation, callbacks, providerId, configurationRevision: registrations.get(providerId)!.configuration!.revision,
      runId: "tool-run", lane: "foreground", cwd: fixture.data, sessionDir: join(fixture.data, "session"), sessionId: null,
      prompt: "fixture", systemPrompt: "fixture", resources: "configured", deadline: null, tools: [tool] });
    await ready.promise;
    expect(log.mock.calls).toContainEqual([JSON.stringify({ component: "remote", event: "hook_delivery_unavailable", error: "Local Chrona could not relay the startup hook" })]);
    expect(log.mock.calls).toContainEqual([JSON.stringify({ component: "remote", event: "operation_disconnected", error: "Remote daemon returned HTTP 503" })]);
    expect(JSON.stringify(log.mock.calls)).not.toContain(token);
  } finally { log.mockRestore(); }
  expect(launched).toMatchObject({ run: { ...operation, beforeAgentStart: true } });
  expect(hooks).toEqual([{ callbackId: callbacks }, { callbackId: callbacks }]);
  expect(deliveries.filter(item => item.callId === "granted")).toEqual(Array.from({ length: 2 }, () => ({ callId: "granted", result: { output: { value: "delegated answer" } } })));
  expect(deliveries).toContainEqual({ callId: "hook", result: { output: contribution } });
  expect(deliveries).toContainEqual({ callId: "ungranted", result: { error: "Local Chrona tool grant is unavailable" } });
  expect(deliveries).toContainEqual({ callId: "unknown", result: { error: "Local Chrona could not confirm the tool result" } });
  expect(await handle("abort", operation)).toEqual({ requested: true });
  await stopping.promise;
  expect(await handle("status", operation)).toEqual({ ...operation, failure: false, outcome: null });
  available = events.length;
  const deadline = Date.now() + 2500;
  while (!(await handle("status", operation)).outcome && Date.now() < deadline) await Bun.sleep(25);
  expect(await handle("status", operation)).toEqual({ ...operation, failure: false, outcome });
  expect(calls).toEqual(["granted", "unknown"].map(callId => ({ reference: tool.reference, key: `key-${callId}`, args: { callId } })));
  expect(deliveries).toHaveLength(5);
});

test("[REMOTE-002] [REMOTE-015] registration failures preserve the saved host and a refresh retries a transient failure", async () => {
  let fail = true;
  const attempted: string[] = [];
  await using fixture = await createFixture(() => Response.json(daemonHealth), registration => {
    attempted.push(registration.id);
    if (fail && registration.id === providerId) throw Object.assign(new Error(`Temporary registration failure using ${token}`), { code: "unavailable" });
  });
  const { endpoint, handle, registrations } = fixture;
  const node = { ...host, endpoint };
  const other = { slug: "next_node", name: "Next node", enabled: true, endpoint };
  const otherId = "remote-next-node-pi";
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    await expect(fixture.save(node)).rejects.toMatchObject({ code: "conflict", message: "Remote provider registration failed" });
    expect(await handle("hosts", {})).toEqual([{ ...node, tokenConfigured: true }]);
    expect(registrations.has(providerId)).toBe(false);
    await expect(fixture.save(other)).rejects.toMatchObject({ code: "conflict" });
    expect(registrations.get(otherId)).toMatchObject({ id: otherId });
    expect(log.mock.calls).toContainEqual([JSON.stringify({ component: "remote", event: "host_registration_failed", error: "Local Chrona could not register the provider" })]);
    expect(JSON.stringify(log.mock.calls)).not.toContain(token);
    fail = false;
    await fixture.refresh();
    expect(registrations.get(providerId)).toMatchObject({ id: providerId, name: "Fixture node · Pi" });
    await fixture.refresh();
    expect(attempted).toEqual([providerId, providerId, otherId, providerId, otherId]);
  } finally { log.mockRestore(); }
});

test("[REMOTE-004] health and settings report online, unavailable, and missing model metadata", async () => {
  let reachable = true;
  let modelsReadable = true;
  await using fixture = await createFixture((_request, url) => {
    if (!reachable) return new Response(null, { status: 503 });
    if (url.pathname === "/v1/health") return Response.json(daemonHealth);
    if (url.pathname === "/v1/models" && modelsReadable) return Response.json(modelPage);
    return new Response(null, { status: 503 });
  });
  const { handle, endpoint } = fixture;
  const probe = { action: "item-action", collection: "hosts", itemKey: host.slug, actionId: "test" };
  await fixture.save({ ...host, endpoint });
  expect(await handle("settings", {})).toMatchObject({ values: { hosts: [{ _status: { label: "待测试" } }] } });
  expect(await handle("health", { providerId })).toEqual(health);
  expect(await handle("test-host", { slug: host.slug })).toEqual(health);
  expect(await handle("settings", probe)).toMatchObject({ ok: true, message: expect.stringMatching(/连接成功.*1 个模型/u) });
  modelsReadable = false;
  expect(await handle("settings", probe)).toMatchObject({ ok: true, message: expect.stringContaining("模型列表暂不可读") });
  expect(await handle("settings", {})).toMatchObject({ values: { hosts: [{ _status: { label: "在线" } }] } });
  reachable = false;
  const offline = await handle("health", { providerId });
  expect(offline).toMatchObject({ available: false, error: expect.any(String) });
  expect(await handle("test-host", { slug: host.slug })).toEqual(offline);
  expect(await handle("settings", probe)).toEqual({ ok: false, message: offline.error! });
  const offlineSettings = await handle("settings", {});
  expect(offlineSettings).toMatchObject({ values: { hosts: [{ _status: { label: "离线" } }] } });
  expect(JSON.stringify({ offline, offlineSettings })).not.toContain(token);
});

test("application projects generated daemon capabilities onto public Pi health", async () => {
  let response: unknown = daemonHealth;
  await using fixture = await createFixture(() => Response.json(response));
  await fixture.save({ ...host, endpoint: fixture.endpoint });
  const capabilities = fc.record({
    conversation: fc.boolean(), completion: fc.boolean(), native: fc.boolean(), images: fc.boolean(), interactions: fc.boolean(), resume: fc.boolean(),
    liveTranscript: fc.option(fc.constant(true), { nil: undefined }),
  });
  const publicHealth = fc.record({
    name: fc.string({ minLength: 1, maxLength: 30 }), available: fc.boolean(), complete: fc.boolean(), supportsRunModel: fc.boolean(), sandboxed: fc.boolean(),
    error: fc.option(fc.string({ maxLength: 30 }), { nil: null }),
  });
  await fc.assert(fc.asyncProperty(publicHealth, capabilities, fc.boolean(), async (result, capabilities, hook) => {
    const driver = { label: "Fixture", workspaceRoot: "/remote", directoryPolicy, capabilities };
    const other = { ...driver, driver: "other", available: true };
    const pi = { ...driver, driver: "pi", available: true };
    const unavailable = { ...health, available: false, error: result.error ?? "Pi is unavailable on the remote host" };
    for (const [drivers, expected] of [
      [undefined, result], [[other, pi], result], [[other, { ...pi, available: false }], unavailable], [[], unavailable], [[other], unavailable],
    ] as const) {
      response = { ...daemonHealth, ...result, drivers, ...(hook ? { beforeAgentStart: true } : {}) };
      expect(await fixture.handle("health", { providerId })).toEqual(expected);
    }
  }), { numRuns: 35 });
});

test("[CHAT-080] Remote advertises commands for capable Pi and reads only its dispatched operation", async () => {
  const operationId = "commands-one", codexId = "remote-fixture-node-codex";
  const base = `/v1/operations/${operationId}`;
  const started = Promise.withResolvers<void>();
  const requests: string[] = [];
  await using fixture = await createFixture(async (request, url) => {
    if (url.pathname === "/v1/health") {
      expect(request.headers.get("Chrona-Run-Commands")).toBe("1");
      expect(request.headers.get('Chrona-Session')).toBe('1');
      return Response.json({ ...daemonHealth, commandsVersion: 1, sessionVersion:1, drivers: ["pi", "codex"].map(driver => ({
        driver, label: driver, available: true, capabilities: remoteCapabilities, workspaceRoot: "/remote", directoryPolicy,
      })) });
    }
    if (url.pathname === "/v1/operations/start") { started.resolve(); return Response.json({ operationId }); }
    if (url.pathname === `${base}/events` && url.searchParams.get('afterSeq') === '0') {
      const event = {kind:'session', value:{type:'compaction', id:'1', state:'completed', summary:'remote summary'}};
      return new Response('data: ' + JSON.stringify({seq:1,event}) + '\n\n',{headers:{'content-type':'text/event-stream'}});
    }
    if (url.pathname === `${base}/commands`) {
      requests.push(request.method);
      return Response.json({ commands: [{ name: "skill:review", source: "skill", description: `Review with ${token}` }] });
    }
    if (url.pathname === `${base}/abort`) return Response.json({ requested: true });
    if (url.pathname === `${base}/status`) return Response.json({ operationId, outcome: null, failure: false });
    if (url.pathname === `${base}/events`) {
      await Bun.sleep(100);
      return new Response("", { headers: { "content-type": "text/event-stream" } });
    }
    return new Response(null, { status: 404 });
  });
  const { handle, registrations } = fixture;
  await fixture.save({ ...host, endpoint: fixture.endpoint });
  expect(registrations.get(providerId)!.inspections).toContainEqual({ query: "commands", version: 1, scope: "run" });
  expect(registrations.get(codexId)!.inspections?.some(item => item.query === "commands")).toBe(false);
  expect(await handle("health", { providerId })).toEqual(health);
  const configurationRevision = registrations.get(providerId)!.configuration!.revision;
  const query = { providerId, query: "commands", version: 1, configurationRevision };
  expect(registrations.get(providerId)!.inspections).toContainEqual({ query:'commands',version:2,scope:'provider' });
  expect(await handle('inspect',{...query,version:2})).toMatchObject({data:{commands:[{name:'compact',source:'builtin'}]}});
  await expect(handle("inspect", query)).rejects.toMatchObject({ code: "invalid" });
  await expect(handle("inspect", { ...query, operationId })).rejects.toMatchObject({ code: "not_found" });
  const gate = fixture.holdCredentials();
  try {
    await handle("start", { providerId, configurationRevision, operationId, callbacks: crypto.randomUUID(), runId: "bound-run",
      lane: "foreground", cwd: fixture.data, sessionDir: join(fixture.data, "bound-session"), sessionId: null,
      prompt: "fixture", systemPrompt: "fixture", resources: "configured", deadline: null });
    await gate.started;
    await expect(handle("inspect", { ...query, operationId })).rejects.toMatchObject({ code: "conflict" });
  } finally { gate.release(); }
  await started.promise;
  await expect(handle("inspect", { ...query, operationId, providerId: codexId })).rejects.toMatchObject({ code: "conflict" });
  await expect(handle("inspect", { ...query, operationId, args: { cwd: "/other" } })).rejects.toThrow();
  expect(requests).toEqual([]);
  expect(await handle("inspect", { ...query, operationId })).toEqual({ query: "commands", version: 1,
    data: { commands: [{ name: "skill:review", source: "skill", description: "Review with [redacted]" }] } });
  await handle("abort", { operationId });
  await expect(handle("inspect", { ...query, operationId })).rejects.toMatchObject({ code: "conflict" });
  expect(requests).toEqual(["GET"]);
  for (let i=0; i<100 && !fixture.notifications.length; i++) await Bun.sleep(10);
  expect(fixture.notifications).toContainEqual(expect.objectContaining({ event: {kind:'session',value:{type:'compaction',id:'1',state:'completed',summary:'remote summary'}} }));
});

test("[REMOTE-012] application routes inspections, uses public model pages and strips remote credentials", async () => {
  await using fixture = await createFixture((request, url) => {
    const path = "/remote/file with spaces.txt";
    switch (url.pathname) {
      case "/v1/models": return Response.json(url.searchParams.get("cursor") === modelPage.nextCursor ? { ...modelPage, models: [], nextCursor: null } : modelPage);
      case "/v1/environment": return Response.json({ hostname: "private-daemon-hostname", platform: "linux", homeDir: `/home/${token}`, defaultCwd: "/remote", directoryPolicy });
      case "/v1/directories":
        expect(Object.fromEntries(url.searchParams)).toEqual({ path: "/remote/with spaces", includeHidden: "true" });
        return Response.json({ currentPath: "/remote/with spaces", parentPath: "/remote", roots: [{ label: "Remote", path: "/remote" }], entries: [], truncated: false });
      case "/v1/file":
        expect(Object.fromEntries(url.searchParams)).toEqual({ path, offset: "0", maxBytes: "32768", encoding: "auto" });
        return Response.json({ resolvedPath: path, name: "file with spaces.txt", size: token.length, mtime: "2025-01-01T00:00:00Z", revision: "file-revision",
          kind: "text", mime: "text/plain", encoding: "utf8", offset: 0, bytesRead: token.length, nextOffset: null, eof: true, chunk: token });
      default: return new Response(null, { status: 404 });
    }
  });
  const { handle, registrations, requests } = fixture;
  await fixture.save({ ...host, endpoint: fixture.endpoint });
  const route = { providerId, version: 1, configurationRevision: registrations.get(providerId)!.configuration!.revision };
  for (const patch of [{ version: 2 }, { operationId: "run-1" }, { configurationRevision: "stale" }]) {
    await expect(handle("inspect", { ...route, query: "environment", ...patch })).rejects.toMatchObject({ code: "conflict" });
  }
  await expect(handle("inspect", { ...route, query: "other" })).rejects.toMatchObject({ code: "invalid" });
  await expect(handle("inspect", { ...route, query: "directories", args: { includeHidden: "true" } })).rejects.toThrow();
  expect(requests.filter(path => path !== "/v1/health")).toEqual([]);
  const firstPage = await handle("inspect", { ...route, query: "models" });
  expect(firstPage).toEqual({ query: "models", version: 1, data: { ...modelPage, nextCursor: expect.any(String) } });
  expect(await handle("inspect", { ...route, query: "models", args: { cursor: firstPage.data.nextCursor } })).toMatchObject({ data: { nextCursor: null, models: [] } });
  await expect(handle("inspect", { ...route, query: "models", args: { cwd: "/remote/project", cursor: firstPage.data.nextCursor } })).rejects.toMatchObject({ code: "conflict" });
  const environment = await handle("inspect", { ...route, query: "environment" });
  expect(environment.data).toMatchObject({ projectModels: true });
  expect(environment).toMatchObject({ query: "environment", version: 1, data: { locality: "remote", hostId: host.slug, hostName: host.name, driver: "pi",
    driverLabel: "Pi", platform: "linux", defaultCwd: "/remote", directoryPolicy } });
  expect(environment.data).not.toHaveProperty("hostname");
  expect(JSON.stringify(environment)).not.toContain(token);
  expect(await handle("inspect", { ...route, query: "directories", args: { path: "/remote/with spaces", includeHidden: true } }))
    .toMatchObject({ query: "directories", version: 1, data: { currentPath: "/remote/with spaces", entries: [] } });
  const path = "/remote/file with spaces.txt";
  const file = await handle("inspect", { ...route, query: "file", args: { path } });
  expect(file).toMatchObject({ query: "file", version: 1, data: { resolvedPath: path, chunk: "[redacted]", eof: true } });
  await fixture.remove({ slug: host.slug });
  await expect(handle("inspect", { ...route, query: "environment" })).rejects.toMatchObject({ code: "conflict" });
});

test('[REMOTE-013] v3 returns small text through the authenticated bridge and refuses a stale revision', async () => {
  let stale = false;
  await using fixture = await createFixture((request, url) => {
    if (url.pathname === '/v1/health') return Response.json(daemonHealth);
    if (url.pathname === '/v1/preview') return Response.json({kind:'text', path:'/a', name:'a', size:4, revision:'r1', mime:'text/plain'});
    expect(url.pathname).toBe('/v1/preview/content');
    expect(url.searchParams.get('revision')).toBe('r1');
    expect(request.headers.get('range')).toBe('bytes=0-32767');
    return stale ? Response.json({code:'conflict'}, {status:409}) : new Response('test', {status:206, headers:{'content-length':'4'}});
  });
  await fixture.save({ ...host, endpoint: fixture.endpoint });
  const open = async () => {
    const token = 'a'.repeat(64);
    const result = await fixture.handle('inspect', { providerId, configurationRevision: fixture.registrations.get(providerId)!.configuration!.revision,
      query:'preview', version:3, args:{path:'/a',action:'stat',token} });
    return fetch('http://127.0.0.1:' + result.data.port + '/file', {headers:{authorization:'Bearer ' + token}});
  };
  expect(await (await open()).json()).toMatchObject({text:'test',revision:'r1'});
  stale = true;
  expect((await open()).status).toBe(409);
});

test("[REMOTE-013] preview references read only the selected host and expire without falling back", async () => {
  const path = "/remote/file with spaces.txt";
  let revision = "preview-revision";
  await using fixture = await createFixture((request, url) => {
    if (url.pathname === "/v1/health") return Response.json(daemonHealth);
    expect(url.searchParams.get("path")).toBe(path);
    if (url.pathname === "/v1/preview") {
      return Response.json(url.searchParams.get("list") === "1" ? { entries: [{ name: "child.txt" }], revision } : { name: "file with spaces.txt", revision });
    }
    expect(url.pathname).toBe("/v1/preview/content");
    if (url.searchParams.get("revision") !== revision) return Response.json({ code: "revision_changed" }, { status: 409 });
    expect(request.headers.get("range")).toBe("bytes=0-3");
    return new Response("test", { status: 206 });
  });
  await using alternate = await createFixture(() => new Response("wrong host"));
  const { handle, registrations, requests } = fixture;
  await fixture.save({ ...host, endpoint: fixture.endpoint });
  await fixture.save({ slug: "disabled", name: "Alternate", enabled: true, endpoint: alternate.endpoint });
  const route = { providerId, configurationRevision: registrations.get(providerId)!.configuration!.revision, query: "preview", version: 1 };
  const offer = async (action: "stat" | "list" | "content", fileRevision = "preview-revision") => {
    const args = { action, path, ...(action === "content" && { revision: fileRevision, range: "bytes=0-3" }) };
    const preview = await handle("inspect", { ...route, args });
    expect(preview.query).toBe("preview");
    expect(preview.version).toBe(1);
    expect(preview.data.port).toBeNumber();
    expect(preview.data.ref).toBeString();
    return `http://127.0.0.1:${preview.data.port}/${preview.data.ref}`;
  };
  expect(await (await fetch(await offer("stat"))).json()).toEqual({ name: "file with spaces.txt", revision });
  expect(await (await fetch(await offer("list"))).json()).toEqual({ entries: [{ name: "child.txt" }], revision });
  const content = await offer("content");
  const response = await fetch(content);
  expect(response.status).toBe(206);
  expect(await response.text()).toBe("test");
  expect((await fetch(content)).status).toBe(404);
  revision = "changed";
  const stale = await fetch(await offer("content"));
  expect(stale.status).toBe(409);
  expect(await stale.json()).toEqual({ code: "revision_changed" });
  const expiry = await offer("stat");
  const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 15_001);
  try { expect((await fetch(expiry)).status).toBe(404); }
  finally { clock.mockRestore(); }
  const offlineRef = await offer("stat");
  await fixture.stopDaemon();
  const offline = await fetch(offlineRef);
  expect(offline.status).toBe(503);
  expect(await offline.json()).toEqual({ code: "provider_offline" });
  expect(requests.filter(path => path !== "/v1/health")).toEqual(["/v1/preview", "/v1/preview", "/v1/preview/content", "/v1/preview/content"]);
  expect(alternate.requests.filter(path => path !== "/v1/health")).toEqual([]);
});

test("[REMOTE-012] application classifies HTTP errors and settles unsupported operations without dispatch", async () => {
  let status = 400;
  await using fixture = await createFixture(() => new Response(null, { status }));
  const { handle, registrations, requests } = fixture;
  await fixture.save({ ...host, endpoint: fixture.endpoint });
  const configurationRevision = registrations.get(providerId)!.configuration!.revision!;
  for (const [httpStatus, code, message] of [
    [400, "invalid", "Remote daemon rejected the request"],
    [401, "invalid", "Remote daemon rejected its credential"],
    [403, "forbidden", "Remote access denied"],
    [404, "not_found", "Remote resource was not found"],
    [409, "conflict", "Remote resource changed or conflicts with an existing request"],
    [413, "invalid", "Request exceeds the remote daemon body limit"],
    [429, "capacity", "Remote daemon is at capacity"],
    [503, "unknown", "Remote daemon returned HTTP 503"],
  ] as const) {
    status = httpStatus;
    await expect(handle("inspect", { providerId, configurationRevision, version: 1, query: "environment" })).rejects.toMatchObject({ code, message });
    expect(await handle("health", { providerId })).toEqual({ ...health, available: false, error: message });
  }
  const httpCalls = requests.length;
  const start = { operationId: "stale-start", callbacks: crypto.randomUUID(), providerId, configurationRevision: "stale",
    runId: "stale-start", lane: "foreground", cwd: fixture.data, sessionDir: join(fixture.data, "session"), sessionId: null,
    prompt: "fixture", systemPrompt: "fixture", resources: "configured", deadline: null };
  const operation = { operationId: start.operationId };
  expect(await handle("start", start)).toEqual(operation);
  expect(await handle("start", start)).toEqual(operation);
  await expect(handle("start", { ...start, prompt: "changed" })).rejects.toMatchObject({ code: "conflict" });
  expect(await handle("status", operation)).toEqual({ ...operation, failure: false,
    outcome: { outcome: "unavailable", sessionId: null, error: "Remote host configuration changed or the input is unsupported" } });
  expect(await handle("abort", operation)).toEqual({ requested: true });
  expect(await handle("release", operation)).toEqual({ released: true });
  const transcript = { providerId, sessionDir: start.sessionDir, limit: 1 };
  expect(await handle("transcript", transcript)).toEqual([]);
  expect(await handle("transcript", { ...transcript, page: true })).toEqual({ items: [], nextCursor: null, gaps: [] });
  for (const name of ["status", "abort", "inject", "release"] as const) {
    await expect(handle(name, { operationId: "unknown", ...(name === "inject" ? { message: "steer" } : {}) })).rejects.toMatchObject({ code: "not_found" });
  }
  expect(requests).toHaveLength(httpCalls);
});

test("[KERNEL-192] Remote rejects unknown restricted capability and observes a lost restricted start without resubmitting", async () => {
  const ordinaryStarts: string[] = [], restrictedStarts: string[] = [];
  const binding = crypto.randomUUID();
  const parentPolled = Promise.withResolvers<void>();
  const childPolled = Promise.withResolvers<void>();
  const capabilitySeen = Promise.withResolvers<void>();
  const capabilityReady = Promise.withResolvers<void>();
  const outcome = { outcome: "finished", sessionId: "child-session", error: null } as const;
  let capability: "old" | "unknown" | "current" = "old", settled = false;
  await using fixture = await createFixture(async (request, url) => {
    if (url.pathname === "/v1/health") return Response.json(daemonHealth);
    if (url.pathname === "/v1/operations/start") {
      const { run } = await request.json();
      ordinaryStarts.push(run.operationId);
      return Response.json({ operationId: run.operationId });
    }
    if (url.pathname === "/v1/operations/start-restricted") {
      const value = await request.json();
      restrictedStarts.push(value.run.operationId);
      expect(value).toMatchObject({ restriction: { version: 1, piVersion: "1.8.0", binding, parentOperationId: "parent" }, run: { tools: [] } });
      expect(value.run).not.toHaveProperty("cwd");
      expect(value.run.providerOptions ?? {}).not.toHaveProperty("chronaRestrictedDelegation");
      return new Response(null, { status: 503 });
    }
    const [, , , id, action] = url.pathname.split("/");
    if (action === "restricted-conversation") {
      if (capability === "old") return new Response(null, { status: 404 });
      if (capability === "unknown") return Response.json({ version: 99, piVersion: "1.8.0", binding });
      capabilitySeen.resolve();
      await capabilityReady.promise;
      return Response.json({ version: 1, piVersion: "1.8.0", binding });
    }
    if (action === "status") {
      if (id === "parent") parentPolled.resolve();
      else if (id === "accepted-loss") childPolled.resolve();
      return Response.json({ operationId: id, outcome: settled && id === "accepted-loss" ? outcome : null, failure: false });
    }
    if (action === "events") {
      await Bun.sleep(20);
      return new Response(settled && id === "accepted-loss" ? `data: ${JSON.stringify({ seq: 1, event: { kind: "settled", outcome } })}\n\n` : "",
        { headers: { "content-type": "text/event-stream" } });
    }
    return new Response(null, { status: 404 });
  });
  const { handle, registrations } = fixture;
  await fixture.save({ ...host, endpoint: fixture.endpoint });
  const base = { callbacks: crypto.randomUUID(), providerId, configurationRevision: registrations.get(providerId)!.configuration!.revision,
    lane: "background", cwd: fixture.data, sessionDir: fixture.data, sessionId: null, prompt: "fixture", systemPrompt: "fixture", tools: [] };
  await handle("start", { ...base, operationId: "parent", runId: "parent", resources: "configured", deadline: null });
  await parentPolled.promise;
  const restricted = { ...base, resources: "minimal", deadline: new Date(Date.now() + 30_000).toISOString(),
    providerOptions: { chronaRestrictedDelegation: true, chronaRestrictedParentRunId: "parent" } };
  async function waitOutcome(operationId: string) {
    for (let tries = 0; tries < 150; tries++) {
      const { outcome } = await handle("status", { operationId });
      if (outcome) return outcome;
      await Bun.sleep(15);
    }
    throw new Error(`No outcome for ${operationId}`);
  }
  for (const mode of ["old", "unknown"] as const) {
    capability = mode;
    await handle("start", { ...restricted, operationId: mode, runId: mode });
    expect(await waitOutcome(mode)).toMatchObject({ outcome: "unavailable" });
  }
  const legacyProject = { ...restricted, operationId: "old-project", runId: "old-project",
    providerOptions: { chronaRestrictedDelegation: true, chronaRestrictedParentRunId: "another-node",
      remoteCwd: "/project/src", chronaRestrictedRoot: "/project" } };
  await handle("start", legacyProject);
  expect(await waitOutcome(legacyProject.operationId)).toMatchObject({ outcome: "unavailable" });
  expect(restrictedStarts).toEqual([]);
  capability = "current";
  await handle("start", { ...restricted, operationId: "changed", runId: "changed" });
  await capabilitySeen.promise;
  await fixture.save({ ...host, name: "Renamed node", endpoint: fixture.endpoint });
  capabilityReady.resolve();
  expect(await waitOutcome("changed")).toMatchObject({ outcome: "unavailable", error: "Remote restricted conversation binding or deadline changed" });
  expect(restrictedStarts).toEqual([]);
  await fixture.save({ ...host, endpoint: fixture.endpoint });
  const child = { ...restricted, operationId: "accepted-loss", runId: "accepted-loss" };
  await handle("start", child);
  await childPolled.promise;
  expect(await handle("status", { operationId: child.operationId })).toMatchObject({ outcome: null });
  await handle("start", child);
  await fixture.restart();
  settled = true;
  expect(await waitOutcome(child.operationId)).toEqual(outcome);
  expect(ordinaryStarts).toEqual(["parent"]);
  expect(restrictedStarts).toEqual(["accepted-loss"]);
});


test("[CHAT-086] [CHAT-087] [REMOTE-019] Remote binds workspace and Chat-only worktree calls to a capable Pi endpoint", async () => {
  const base = "a".repeat(40), root = "/remote/project", path = "/remote/new-worktree";
  let capable = true, inspected = 0, created = 0;
  const input = { providerId, path: root, base, requestKey: "remote-worktree" };
  const serve = async (request: Request, url: URL) => {
    if (url.pathname === "/v1/health") {
      expect(request.headers.get("Chrona-Workspace")).toBe("1");
      return Response.json({ ...daemonHealth, ...(capable && { workspaceVersion: 1 }), drivers: [
        { driver: "pi", label: "Pi", available: true, capabilities: remoteCapabilities, workspaceRoot: "/remote", directoryPolicy },
        { driver: "codex", label: "Codex", available: true, capabilities: remoteCapabilities, workspaceRoot: "/remote", directoryPolicy },
      ] });
    }
    if (url.pathname === "/v1/workspace") {
      inspected++;
      expect(await request.json()).toEqual({ action: "list", path: root });
      return Response.json({ entries: [{ name: "file.txt", kind: "file" }], truncated: false });
    }
    if (url.pathname === "/v1/worktree") {
      created++;
      expect(await request.json()).toEqual(input);
      return Response.json({ path, base });
    }
    return new Response(null, { status: 404 });
  };
  await using f = await createFixture(serve);
  const current = { ...host, endpoint: f.endpoint };
  await f.save(current);
  const inspection = { query: "workspace", version: 1, scope: "provider" };
  const registered = f.registrations.get(providerId)!;
  expect(registered.inspections).toContainEqual(inspection);
  expect(f.registrations.get("remote-fixture-node-codex")?.inspections).not.toContainEqual(inspection);
  const query = { providerId, query: "workspace", version: 1, configurationRevision: registered.configuration?.revision, args: { action: "list", path: root } };
  const bound = { ...query, version: 2, args: { ...query.args, locality: 'remote', hostId: host.slug } };
  await expect(f.handle('inspect', { ...bound, args: { ...bound.args, hostId: 'other' } })).rejects.toThrow();
  expect(await f.handle('inspect', bound)).toMatchObject({ version: 2, data: { truncated: false } });
  expect(await f.handle("inspect", query)).toEqual({ query: "workspace", version: 1, data: { entries: [{ name: "file.txt", kind: "file" }], truncated: false } });
  await expect(f.handle("inspect", { ...query, operationId: "other-run" })).rejects.toMatchObject({ code: "conflict" });
  expect(inspected).toBe(2);
  for (const caller of [undefined, { kind: "kernel" }, { kind: "owner", module: "chat" }, { kind: "module", module: "other" }]) {
    await expect(f.handle("worktree", input, caller)).rejects.toMatchObject({ code: "forbidden" });
  }
  const chat = { kind: "module", module: "chat" };
  await expect(f.handle("worktree", { ...input, providerId: "remote-fixture-node-codex" }, chat)).rejects.toMatchObject({ code: "not_found" });
  expect(created).toBe(0);
  expect(await f.handle("worktree", input, chat)).toEqual({ path, base });
  await f.restart();
  await expect(f.handle("worktree", { ...input, base: "b".repeat(40) }, chat)).rejects.toMatchObject({ code: "conflict" });
  using replacement = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) { return serve(request, new URL(request.url)); } });
  await f.save({ ...host, endpoint: replacement.url.origin });
  await expect(f.handle("worktree", input, chat)).rejects.toMatchObject({ code: "conflict" });
  expect(created).toBe(1);
  capable = false;
  await f.save(current);
  expect(f.registrations.get(providerId)?.inspections).not.toContainEqual(inspection);
  await expect(f.handle("worktree", input, chat)).rejects.toMatchObject({ code: "not_found" });
  expect(created).toBe(1);
});
