import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { access, mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentProviderRegisterInput, runtimeEventSchema, type AgentProviderRegistration, type RuntimeEvent } from "@chrona-org/provider-kit/contracts";
import { buildProcessHelper } from "../Chrona/packages/process/scripts/build-helper";
import { createCodexDriver } from "@chrona-org/provider-kit/drivers/codex";
import { createDirectoryBrowser } from "@chrona-org/provider-kit/transport/directories";
import { createRemoteDaemon } from "@chrona-org/provider-kit/transport/remote-daemon";
import type { AgentDriver } from "@chrona-org/provider-kit/driver";
import { createRemoteApplication } from "./application";
import { endpoints } from "./schema";

const threadId = "00000000-0000-4000-8000-000000000001";
const fakeCodex = `#!${process.execPath}
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
if (process.env.CHRONA_REMOTE_TOKEN || process.argv[2] !== 'app-server') process.exit(9);
const threadId = ${JSON.stringify(threadId)};
const turnId = randomUUID(), itemId = randomUUID();
let resumed = false;
const send = data => console.log(JSON.stringify(data));
const notify = (method, params) => send({ method, params: { threadId, ...params } });
const reply = (id, result) => send({ id, result });
for await (const line of createInterface({ input: process.stdin })) {
  const { method, params, id } = JSON.parse(line);
  if (method === 'initialize') reply(id, {});
  else if (method === 'hooks/list') reply(id, { data: [{ hooks: [{ pluginId: 'chrona-turn@chrona-local', eventName: 'userPromptSubmit', enabled: true,
    trustStatus: 'trusted', command: 'node "fixture/chrona-turn/1.0.0/bridge.mjs" codex' }] }] });
  else if (method === 'mcpServerStatus/list') reply(id, { data: [{ pluginId: 'chrona-turn@chrona-local', name: 'chrona', tools: {} }] });
  else if (method === 'config/mcpServer/reload') reply(id, {});
  else if (method === 'model/list') reply(id, { nextCursor: params.cursor ? null : 'second', data: [{
    model: params.cursor ? 'codex-second' : 'codex-first', hidden: false, isDefault: !params.cursor, displayName: 'Codex fixture',
    defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
  }] });
  else if (method === 'thread/start' || method === 'thread/resume') {
    if (params.approvalPolicy !== 'never' || params.sandbox !== 'workspace-write' || params.model !== 'codex-first') process.exit(10);
    resumed = method === 'thread/resume';
    if (resumed && (params.threadId !== threadId || !params.excludeTurns)) process.exit(11);
    reply(id, { thread: { id: threadId } });
  } else if (method === 'turn/start') {
    if (params.threadId !== threadId || params.effort !== 'high' || params.input[0].type !== 'text') process.exit(12);
    if (params.input[1]?.type !== 'image' || params.input[1].url !== 'data:image/png;base64,Zml4dHVyZQ==') process.exit(16);
    notify('turn/started', { turn: { id: turnId, status: 'inProgress' } });
    notify('item/agentMessage/delta', { turnId, itemId, delta: resumed ? 'Resumed ' : 'Started ' });
    reply(id, { turn: { id: turnId, status: 'inProgress' } });
  } else if (method === 'turn/steer') {
    if (params.threadId !== threadId || params.expectedTurnId !== turnId) process.exit(13);
    reply(id, { turnId });
    notify('item/completed', { turnId, item: { type: 'agentMessage', id: itemId, text: 'Started ' + params.input[0].text } });
    notify('turn/completed', { turn: { id: turnId, status: 'completed' } });
  } else if (method === 'turn/interrupt') {
    if (params.threadId !== threadId || params.turnId !== turnId) process.exit(14);
    reply(id, {});
    notify('turn/completed', { turn: { id: turnId, status: 'interrupted' } });
  }
}
`;

async function until<T>(read: () => Promise<T | undefined>) {
  const end = Date.now() + 5000;
  do {
    const value = await read();
    if (value !== undefined) return value;
    await Bun.sleep(20);
  } while (Date.now() < end);
  throw new Error("Expected Codex state was not observed");
}

test.skipIf(process.platform === "win32")("[REMOTE-016] registers both drivers and routes Codex streaming, resume, and interruption through the persisted operation", async () => {
  await using cleanup = new AsyncDisposableStack();
  const data = await realpath(await mkdtemp(join(tmpdir(), "chrona-codex-test-")));
  cleanup.defer(() => rm(data, { recursive: true, force: true }));
  const command = join(data, "codex-fixture"), receipts = join(data, "receipts");
  const prebuilt = join(import.meta.dir, `../Chrona/packages/process/bin/${process.platform}-${process.arch}/chrona-process-guardian`);
  const helperPath = await access(prebuilt).then(() => prebuilt, () => {
    const output = join(data, "guardian");
    buildProcessHelper(output);
    return output;
  });
  await mkdir(receipts);
  await writeFile(command, fakeCodex, { mode: 0o700 });
  const codex = createCodexDriver({ command, workspace: data, receipts, helperPath });
  const pi: AgentDriver = {
    async health() { return { ...await codex.health(), name: "Pi", beforeAgentStart: true }; },
    async startSession() { throw new Error("Unexpected Pi launch"); },
    async listModels() { return { defaultModel: "pi-model", nextCursor: null, models: [] }; },
  };
  const token = "test-codex-transport-token";
  const daemon = createRemoteDaemon({ driver: pi, token, journal: join(data, "pi.sqlite"), directories: await createDirectoryBrowser(data, [data]),
    codex: { driver: codex, journal: join(data, "codex.sqlite") } });
  cleanup.defer(() => daemon.close());
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: daemon.fetch });
  cleanup.defer(() => { server.stop(true); });
  const registrations = new Map<string, AgentProviderRegistration>(), events: RuntimeEvent[] = [];
  const createApp = () => createRemoteApplication(join(data, "app"), async (target, args) => {
    if (target === "agent.prune") return {};
    if (target === "agent.register") {
      const registration = agentProviderRegisterInput.parse(args);
      registrations.set(registration.id, registration);
      return {};
    }
    if (target === "secrets.get") return { value: { fixture: token } };
    if (target === "runtime-callback.event") { events.push(runtimeEventSchema.parse(args.event)); return {}; }
    throw new Error(`Unexpected callback: ${target}`);
  });
  let app = createApp();
  cleanup.defer(() => app.stop());
  app.configure([{ slug: "fixture", name: "Fixture", endpoint: server.url.origin, enabled: true }]);
  await app.activate();
  const providerId = "remote-fixture-codex", piId = "remote-fixture-pi";
  expect(registrations.get(piId)?.capabilities).toMatchObject({ images: true, restrictedDelegation: true });
  const registration = registrations.get(providerId)!;
  expect(registration).toMatchObject({ name: "Fixture · Codex", capabilities: { resume: true, liveTranscript: true, images: true } });
  expect(registration.capabilities.restrictedDelegation).toBeUndefined();
  const configurationRevision = registration.configuration!.revision!;
  expect(await app.handle("health", { providerId })).toMatchObject({ name: "Codex", available: true });
  const inspect = (query: string, args = {}, id = providerId) => app.handle("inspect", { query, args, providerId: id, configurationRevision, version: 1 });
  expect(await inspect("models", {}, piId)).toMatchObject({ data: { defaultModel: "pi-model" } });
  const page = endpoints.inspect.output.parse(await inspect("models"));
  const cursor = page.data.nextCursor;
  expect(page.data.defaultModel).toBe("codex-first");
  expect(typeof cursor).toBe("string");
  expect(await inspect("models", { cursor })).toMatchObject({ data: { nextCursor: null, models: [{ id: "codex-second" }] } });
  expect(await inspect("environment")).toMatchObject({ data: { driver: "codex", driverLabel: "Codex" } });

  const sessionDir = join(data, "transcript");
  await mkdir(sessionDir);
  const start = async (sessionId: string | null, directory = sessionDir) => {
    const operationId = randomUUID();
    await app.handle("start", { operationId, runId: operationId, providerId, configurationRevision, callbacks: randomUUID(),
      cwd: data, sessionDir: directory, sessionId, lane: "foreground", prompt: "test", systemPrompt: "test instructions", resources: "configured",
      deadline: null, images: [{ mime: "image/png", base64: "Zml4dHVyZQ==" }], providerOptions: { model: "codex-first", thinking: "high", remoteCwd: data } });
    return operationId;
  };
  const transcript = (runId: string) => app.handle("transcript", { providerId, runId, sessionDir, limit: 10 }) as Promise<unknown[]>;
  const outcome = (operationId: string) => until(async () => {
    const result = endpoints.status.output.parse(await app.handle("status", { operationId }));
    return result.outcome ?? undefined;
  });
  const first = await start(null);
  expect(await until(async () => (await transcript(first))[0])).toMatchObject({ text: "Started ", partial: true });
  expect(await until(async () => events.find(event => event.kind === "output"))).toEqual({
    kind: "output", value: { sequence: 1, from: 0, text: "Started " },
  });
  expect(await app.handle("inject", { operationId: first, message: "steered" })).toEqual({ accepted: true });
  expect(await outcome(first)).toEqual({ outcome: "finished", sessionId: threadId, error: null });
  expect(await transcript(first)).toMatchObject([{ kind: "text", text: "Started steered" }]);

  const second = await start(threadId);
  expect(await until(async () => (await transcript(second))[1])).toMatchObject({ text: "Resumed ", partial: true });
  await app.stop();
  app = createApp();
  app.resume();
  expect(await app.handle("abort", { operationId: second })).toEqual({ requested: true });
  expect(await outcome(second)).toMatchObject({ outcome: "failed", sessionId: threadId, error: "Codex turn interrupted", stopEvidence: "turn_cancelled" });
  expect(await app.handle("release", { operationId: second })).toEqual({ released: true });

  const other = join(data, "other-transcript");
  await mkdir(other);
  expect(await outcome(await start(threadId, other))).toMatchObject({ outcome: "unavailable", sessionId: null });
}, 20_000);
