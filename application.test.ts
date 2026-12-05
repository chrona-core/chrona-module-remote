import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentProviderRegisterInput, type AgentProviderRegistration } from "@chrona/contracts/steward";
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

async function createFixture(serve: (request: Request, url: URL) => Response | Promise<Response>) {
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
  const app = createRemoteApplication(data, async (target, args) => {
    if (target === "agent.register") {
      const registration = agentProviderRegisterInput.parse(args);
      registrations.set(registration.id, registration);
      return {};
    }
    if (target === "secrets.get") {
      expect(args).toEqual({ name: "remote_provider_tokens" });
      return { value: { [host.slug]: token, disabled: token } };
    }
    throw new Error(`Unexpected runtime call: ${JSON.stringify(target)}`);
  });
  cleanup.defer(() => app.stop());
  const resources = cleanup.move();
  return {
    data, registrations, requests, endpoint: server.url.origin,
    async handle<Name extends keyof typeof endpoints>(name: Name, raw: unknown) {
      const output = await app.handle(name, raw);
      return endpoints[name].output.parse(output) as z.output<(typeof endpoints)[Name]["output"]>;
    },
    [Symbol.asyncDispose]: () => resources.disposeAsync(),
  };
}

test("application settings sort hosts, publish defaults and restore a removed provider under the same ID", async () => {
  await using fixture = await createFixture((_request, url) => {
    if (url.pathname === "/v1/health") return Response.json(daemonHealth);
    if (url.pathname === "/v1/models") return Response.json(modelPage);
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
  await handle("save-host", noCredential);
  expect(await handle("save-host", { ...node, endpoint: `${endpoint}///` })).toEqual({ ...node, tokenConfigured: true });
  await handle("settings", { action: "upsert-item", collection: "hosts", item: disabled });
  expect(await handle("hosts", {})).toEqual([
    { ...disabled, tokenConfigured: true }, { ...node, tokenConfigured: true }, { ...noCredential, tokenConfigured: false },
  ]);
  const original = registrations.get(providerId)!;
  expect(original).toMatchObject({ name: "Fixture node · Pi", protocolVersion: 1, capabilities: remoteCapabilities,
    endpoints: { health: "health", start: "start", status: "status", inject: "inject", abort: "abort", release: "release", transcript: "transcript", inspect: "inspect" },
    inspections: ["models", "environment", "directories", "file", "preview"].map(query => ({ query, scope: "provider", version: 1 })),
    configuration: { tool: "settings" },
  });
  expect(original.configuration?.revision).toMatch(/^[0-9a-f]{64}$/);
  const probe = { action: "item-action", collection: "hosts", itemKey: host.slug, actionId: "test" };
  expect(await handle("settings", probe)).toEqual({ ok: true, message: expect.stringMatching(/^连接成功（\d+ ms），当前页 1 个模型$/) });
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

  const settings = await handle("settings", { action: "delete-item", collection: "hosts", itemKey: host.slug });
  expect(settings).toMatchObject({ values: { hosts: [{ slug: disabled.slug }, { slug: noCredential.slug }] } });
  const removed = registrations.get(providerId)!;
  expect(removed.capabilities).toEqual(original.capabilities);
  expect(removed.inspections).toBeUndefined();
  expect(removed.endpoints.inspect).toBeUndefined();
  expect(removed.configuration?.revision).not.toBe(original.configuration?.revision);
  expect(await handle("health", { providerId })).toEqual(disabledHealth);
  expect(await handle("test-host", { slug: host.slug })).toEqual(disabledHealth);
  await expect(handle("inspect", { providerId, query: "models", version: 1, configurationRevision: removed.configuration?.revision }))
    .rejects.toMatchObject({ code: "conflict" });
  expect(requests).toHaveLength(callsBeforeHealth);
  expect(await handle("save-host", { ...node, name: "Restored" })).toMatchObject({ ...node, name: "Restored" });
  expect(registrations.get(providerId)).toMatchObject({ name: "Restored · Pi", inspections: original.inspections });
  expect(await handle("settings", {})).toMatchObject({ values: { hosts: [
    { slug: disabled.slug }, { slug: host.slug, _status: { label: "待测试" } }, { slug: noCredential.slug },
  ] } });
  expect(await handle("remove-host", { slug: host.slug })).toEqual({ ...node, name: "Restored", enabled: false, tokenConfigured: true });
  await expect(handle("remove-host", { slug: "unknown" })).rejects.toMatchObject({ code: "not_found" });
});

test("application projects generated daemon capabilities onto public Pi health", async () => {
  let response: unknown;
  await using fixture = await createFixture(() => Response.json(response));
  await fixture.handle("save-host", { ...host, endpoint: fixture.endpoint });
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

test("application routes inspections, uses public model pages and strips remote credentials", async () => {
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
      case "/v1/preview/content":
        expect(Object.fromEntries(url.searchParams)).toEqual({ path, revision: "preview-revision" });
        expect(request.headers.get("range")).toBe("bytes=0-3");
        return new Response("test", { status: 206 });
      default: return new Response(null, { status: 404 });
    }
  });
  const { handle, registrations, requests } = fixture;
  await handle("save-host", { ...host, endpoint: fixture.endpoint });
  const route = { providerId, version: 1, configurationRevision: registrations.get(providerId)!.configuration!.revision };
  for (const patch of [{ version: 2 }, { operationId: "run-1" }, { configurationRevision: "stale" }]) {
    await expect(handle("inspect", { ...route, query: "environment", ...patch })).rejects.toMatchObject({ code: "conflict" });
  }
  await expect(handle("inspect", { ...route, query: "other" })).rejects.toMatchObject({ code: "invalid" });
  await expect(handle("inspect", { ...route, query: "directories", args: { includeHidden: "true" } })).rejects.toThrow();
  expect(requests).toEqual([]);
  const firstPage = await handle("inspect", { ...route, query: "models" });
  expect(firstPage).toEqual({ query: "models", version: 1, data: { ...modelPage, nextCursor: expect.any(String) } });
  expect(await handle("inspect", { ...route, query: "models", args: { cursor: firstPage.data.nextCursor } })).toMatchObject({ data: { nextCursor: null, models: [] } });
  const environment = await handle("inspect", { ...route, query: "environment" });
  expect(environment).toMatchObject({ query: "environment", version: 1, data: { locality: "remote", hostId: host.slug, hostName: host.name, driver: "pi",
    driverLabel: "Pi", platform: "linux", defaultCwd: "/remote", directoryPolicy } });
  expect(environment.data).not.toHaveProperty("hostname");
  expect(JSON.stringify(environment)).not.toContain(token);
  expect(await handle("inspect", { ...route, query: "directories", args: { path: "/remote/with spaces", includeHidden: true } }))
    .toMatchObject({ query: "directories", version: 1, data: { currentPath: "/remote/with spaces", entries: [] } });
  const path = "/remote/file with spaces.txt";
  const file = await handle("inspect", { ...route, query: "file", args: { path } });
  expect(file).toMatchObject({ query: "file", version: 1, data: { resolvedPath: path, chunk: "[redacted]", eof: true } });
  const preview = await handle("inspect", { ...route, query: "preview", args: { path, action: "content", revision: "preview-revision", range: "bytes=0-3" } });
  expect(preview).toMatchObject({ query: "preview", version: 1 });
  expect(preview.data.port).toBeNumber();
  expect(preview.data.ref).toBeString();
  const previewUrl = `http://127.0.0.1:${preview.data.port}/${preview.data.ref}`;
  const response = await fetch(previewUrl);
  expect(response.status).toBe(206);
  expect(await response.text()).toBe("test");
  expect((await fetch(previewUrl)).status).toBe(404);
});

test("application classifies HTTP errors and settles unsupported operations without dispatch", async () => {
  let status = 400;
  await using fixture = await createFixture(() => new Response(null, { status }));
  const { handle, registrations, requests } = fixture;
  await handle("save-host", { ...host, endpoint: fixture.endpoint });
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
