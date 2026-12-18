import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { moduleManifestSchema } from "../../Chrona/packages/contracts/src/steward";
import { createScriptSandbox } from "../../Chrona/packages/host/src/runtime/script-sandbox";
import { createModulePackages } from "../../Chrona/packages/host/src/packages/module-packages";
import { testDb } from "../../Chrona/packages/kernel/src/__testing__/test-db";
import { snapshotModuleMaterial, storeVersionMaterial } from "../../Chrona/packages/kernel/src/modules/module-artifacts";
import { moduleSupervisor } from "../../Chrona/packages/kernel/src/modules/module-supervisor";
import { registerSystemModules } from "../../Chrona/packages/kernel/src/system/system-modules";
import type { StewardPorts } from "../../Chrona/packages/kernel/src/ports";
import "../../Chrona/packages/kernel/src/modules/module-effects";
import { createRemoteDaemon, type AgentDriver, type RemoteOutcome } from "@chrona-org/provider-kit";
import { createDirectoryBrowser } from "@chrona-org/provider-kit/transport/directories";

export const token = "offline-integration-token-53af";
export async function until<T>(read: () => Promise<T>, ready: (value: T) => boolean): Promise<T> {
  for (let attempt = 0; attempt < 150; attempt++) {
    const result = await read();
    if (ready(result)) return result;
    await Bun.sleep(25);
  }
  throw new Error("Expected Run state was not observed");
}

export async function installPackaged(ports: StewardPorts, workspaceId: string, moduleDirectory: string) {
  const directory = await realpath(moduleDirectory);
  const manifest = moduleManifestSchema.parse(await Bun.file(join(directory, "module.json")).json());
  const hash = await storeVersionMaterial(join(ports.dataDir, "platform"), await snapshotModuleMaterial(dirname(directory), basename(directory)));
  const module = await ports.db.module.create({ data: { workspaceId, name: manifest.name, status: "active", activeHash: hash } });
  await ports.db.moduleVersion.create({ data: { moduleId: module.id, hash, manifest, source: "user", status: "approved", intent: {}, report: {} } });
  return module;
}

export async function startRemoteChatFixture({ browser = false } = {}) {
  registerSystemModules();
  await using cleanup = new AsyncDisposableStack();
  const dataDir = await mkdtemp(join(tmpdir(), "chrona-remote-chat-test-"));
  cleanup.defer(() => rm(dataDir, { recursive: true, force: true }));
  const db = testDb({ injectedAgent: false });
  let databaseDir: string | undefined;
  cleanup.defer(async () => {
    try { await db.$disconnect(); }
    finally { if (databaseDir) await rm(databaseDir, { recursive: true, force: true }); }
  });
  const databases = await db.$queryRawUnsafe<{ name: string; file: string }[]>("PRAGMA database_list");
  databaseDir = dirname(databases.find(row => row.name === "main")!.file);
  const workspaceId = (await db.workspace.create({ data: { name: "isolated remote Chat" } })).id;
  let connection = new AbortController(), hooksAvailable = true;
  const offlineStatusRequests = new Set<string>();
  const hookOutputs: unknown[] = [];
  const projectPath = join(dataDir, 'browser-project');
  await mkdir(join(projectPath, '.git'), { recursive: true });
  const finished = new Map<string, PromiseWithResolvers<RemoteOutcome>>();
  let admittedSession: string | null = null, admittedCwd: string | undefined, injected: string | undefined;
  const driver: AgentDriver = {
    async health() { return { name: "Fixture", available: true, complete: false, supportsRunModel: true, sandboxed: false,
      error: null, hostname: "fixture-daemon", platform: "linux", workspaceRoot: "/remote-workspace", ...(hooksAvailable ? { beforeAgentStart: true } : {}) }; },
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
      } else if (run.prompt === "  hook turn  \n") {
        assert.equal(run.beforeAgentStart, true);
        emit({ kind: "before_agent_start", callId: "fixture-hook" });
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
          if (callId === "fixture-hook") {
            hookOutputs.push(result);
            receipt.resolve({ outcome: "finished", sessionId: "fixture-session", error: null });
            return;
          }
          if (callId === "call-invalid") {
            assert.deepEqual(result, { error: "remote-echo.say: validation error: invalid token cursor" });
            emit({ kind: "transcript_item", item: { kind: "text", at: new Date().toISOString(), text: "handled validation error" } });
            receipt.resolve({ outcome: "finished", sessionId: "fixture-session", error: null });
            return;
          }
          assert.deepEqual(result, { output: { value: "pong" } });
          emit({ kind: "transcript_item", item: { kind: "text", at: new Date().toISOString(), text: "remote reply" } });
          receipt.resolve({ outcome: "finished", sessionId: "fixture-session", error: null });
        },
        async abort() { receipt.resolve({ outcome: "failed", sessionId: "fixture-session", error: "aborted" }); },
      };
    },
  };
  const directories = await createDirectoryBrowser(dataDir);
  const daemon = createRemoteDaemon({ driver, token, directories, journal: join(dataDir, "daemon.sqlite") });
  cleanup.defer(() => daemon.close());
  let startRejection: 413 | 429 | undefined;
  const http = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const path = new URL(request.url).pathname;
    if (connection.signal.aborted) {
      const statusRequest = /^\/v1\/operations\/([^/]+)\/status$/.exec(path);
      if (statusRequest) offlineStatusRequests.add(statusRequest[1]!);
      return new Response(null, { status: 503 });
    }
    if (startRejection && path === "/v1/operations/start") return new Response(null, { status: startRejection });
    if (path.endsWith("/events")) request = new Request(request, { signal: AbortSignal.any([request.signal, connection.signal]) });
    return daemon.fetch(request);
  } });
  cleanup.defer(() => http.stop(true));
  const sandbox = createScriptSandbox({ dataDir });
  const packages = createModulePackages({ dataDir });
  const ports: StewardPorts = { db, dataDir, sandbox: { ...sandbox.health, startModule: sandbox.startModule }, now: () => new Date(), publicUrl: null,
    secrets: async () => ({ online: token, offline: token }),
    packages: browser ? { ...packages, async install(input) {
      const manifest = await Bun.file(join(input.dir, "module.json")).json();
      if (manifest.name === "remote") return packages.install(input);
      // The packaged Web runtime and Chat entry do not load external npm modules.
      await mkdir(join(input.dir, "node_modules"));
      return { errors: [], installed: { npm: true, python: false, packages: {} } };
    } } : packages };
  cleanup.defer(() => moduleSupervisor(ports).stop());
  cleanup.defer(() => {
    for (const receipt of finished.values()) receipt.resolve({ outcome: "failed", sessionId: null, error: null });
  });
  const remote = await installPackaged(ports, workspaceId, join(import.meta.dir, "../dist/module"));
  const resources = cleanup.move();
  return {
    db, dataDir, workspaceId, projectPath, ports, remote, http, finished, hookOutputs, offlineStatusRequests,
    get admittedCwd() { return admittedCwd; },
    get admittedSession() { return admittedSession; },
    get injected() { return injected; },
    setOnline(value: boolean) {
      if (value && connection.signal.aborted) connection = new AbortController();
      if (!value) connection.abort();
    },
    disableHooks() { hooksAvailable = false; },
    rejectStartsWith(status: typeof startRejection) { startRejection = status; },
    [Symbol.asyncDispose]: () => resources.disposeAsync(),
  };
}
