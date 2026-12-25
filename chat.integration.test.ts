import { expect, test } from "bun:test";
import { join } from "node:path";
import { moduleManifestSchema } from "../Chrona/packages/contracts/src/steward";
import { installTestModuleVersion } from "../Chrona/packages/kernel/src/__testing__/module-release-test-fixture";
import { callSync, kernelOrigin } from "../Chrona/packages/kernel/src/modules/module-calls";
import { createRuns, liveRuns } from "../Chrona/packages/kernel/src/execution/runs";
import { startLocalProvider } from "../Chrona/packages/kernel/src/execution/local-runtime";
import { createProviderChannel } from "../Chrona/packages/kernel/src/agent/provider-channel";
import { moduleSupervisor } from "../Chrona/packages/kernel/src/modules/module-supervisor";
import { Store } from "../chrona-module-chat/engine/channels";
import { startRemoteChatFixture, until } from "./integration/chat.fixture";

test("Chat through the built remote module supports multiple hosts, confirmation, streaming, reconnect, injection and stop", async () => {
  await using fixture = await startRemoteChatFixture();
  const { db, dataDir, workspaceId, projectPath, ports, remote, http, finished, hookOutputs } = fixture;
  let store: Store | undefined;
  const liveIds = new Set<string>();
  const channels: ReturnType<typeof createProviderChannel>[] = [];
  try {
    const chat = await db.module.create({ data: { workspaceId, name: "chat", status: "paused" } });
    const { name, version, entry, provides, tools, uses } = await Bun.file(join(import.meta.dir, "../release/chat/module.json")).json();
    const chatManifest = moduleManifestSchema.parse({ manifestVersion: 1, name, version, entry, provides, tools, uses: uses.filter((name: string) => name !== "web.page-set"), keepAlive: true });
    const mind = await db.module.create({ data: { workspaceId, name: "mind", status: "paused" } });
    await installTestModuleVersion(ports, mind, moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: mind.name, entry: "index.ts", keepAlive: true,
      beforeAgentStart: { tool: "before-agent-start", scope: "conversation" }, tools: [{ name: "before-agent-start", description: "Fixture hook",
        readOnly: true, visibility: ["kernel"], parameters: { type: "object", properties: { conversationId: { type: "string" }, messageId: { type: "string" },
          runId: { type: "string" }, sourceModuleId: { type: "string" }, text: { type: "string" }, epoch: { type: "string" }, scopeRevision: { type: "integer" } } }, output: {} }] }),
    "mind", 'import { on } from "chrona"; on("tool", event => ({ result: { reference: event.args.text } }));');
    const chatHash = await installTestModuleVersion(ports, chat, chatManifest, "chat-hook-scope",
      `import { on } from "chrona"; on("tool", () => ({ result: { contextModuleId: ${JSON.stringify(mind.id)}, epoch: "fixture", scopeRevision: 1 } }));`);
    const echo = await db.module.create({ data: { workspaceId, name: "remote-echo", status: "paused" } });
    await installTestModuleVersion(ports, echo, moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: echo.name, entry: "index.ts", keepAlive: true,
      tools: [{ name: "say", description: "Echo a test value", policy: "ask", visibility: ["modules"], parameters: { type: "object", properties: { value: { type: "string" }, token: { type: "string" } }, required: ["value", "token"] }, output: {} }] }), "echo",
    `import { on, ModelError } from "chrona"; on("tool", event => { if (event.args.token === "bad") throw new ModelError("invalid", "validation error: invalid token cursor"); return { result: { value: event.args.token === "page-2" ? "pong" : "invalid cursor" } }; });`);
    const origin = { ...kernelOrigin(workspaceId), caller: { kind: "module" as const, moduleId: chat.id, module: "chat", hash: chatHash } };
    const owner = { ...kernelOrigin(workspaceId), caller: { kind: "owner" as const, via: null } };
    const supervisor = moduleSupervisor(ports);
    await supervisor.reconcile();
    await until(async () => supervisor.registration(remote.id, remote.activeHash!), result => result.state === "ready");
    async function edit(input: object) {
      const { generation: { base } } = (await callSync(ports, owner, "modules.compatibility", { settingsModuleId: remote.id })).output as { generation: { base: object } };
      const { settings } = (await callSync(ports, owner, { moduleId: remote.id, tool: "settings" }, { action: "validate", input })).output as { settings: { hosts: Record<string, unknown>[] } };
      const generation = { ...base, change: { name: "remote", settings } };
      const { generation: { planId } } = (await callSync(ports, owner, "modules.compatibility", { generation })).output as { generation: { planId: string } };
      await callSync(ports, owner, "modules.switch", { generation, planId }, { key: crypto.randomUUID() });
      await supervisor.reconcile();
      await until(async () => (await callSync(ports, owner, { moduleId: remote.id, tool: "hosts" }, {})).output as Record<string, unknown>[],
        rows => supervisor.registration(remote.id, remote.activeHash!).state === "ready" && rows.length === settings.hosts.length && settings.hosts.every(host => rows.some(row => row.slug === host.slug && row.enabled === host.enabled)));
    }
    const save = (item: object) => edit({ action: "upsert-item", collection: "hosts", item });
    for (const [slug, endpoint] of [["online", http.url.origin], ["offline", "http://127.0.0.1:1"], ["missing", http.url.origin]]) {
      await save({ slug, endpoint, name: slug, enabled: true });
    }
    const missingHost = { slug: "missing", endpoint: http.url.origin, name: "missing", enabled: true };
    await edit({ action: "delete-item", collection: "hosts", itemKey: missingHost.slug });
    const removed = (await callSync(ports, origin, "agent.providers", {})).output as { items: { id: string; available: boolean; inspections?: { query: string }[] }[] };
    const removedProvider = removed.items.find(({ id }) => id === "remote-missing-pi");
    expect(removedProvider).toBeUndefined();
    const offlineProvider = removed.items.find(({ id }) => id === "remote-offline-pi");
    expect(offlineProvider?.available).toBe(false);
    expect(offlineProvider?.inspections).toContainEqual({ query: "directories", scope: "provider", version: 1 });
    await save(missingHost);
    const catalog = (await callSync(ports, origin, "agent.providers", {})).output as typeof removed;
    expect(catalog.items.find(({ id }) => id === "remote-missing-pi")?.inspections).toContainEqual({ query: "directories", scope: "provider", version: 1 });
    expect(catalog).toMatchObject({ items: expect.arrayContaining([{ id: "remote-missing-pi", available: false }, { id: "remote-offline-pi", available: false }, { id: "remote-online-pi", available: true }].map(item => expect.objectContaining(item))) });
    expect((await callSync(ports, origin, "agent.inspect", { providerId: "remote-online-pi", query: "environment", version: 1 })).output)
      .toMatchObject({ data: { locality: "remote", hostId: "online", driver: "pi", defaultCwd: dataDir } });
    expect((await callSync(ports, origin, "agent.inspect", { providerId: "remote-online-pi", query: "directories", version: 1, args: { path: dataDir } })).output)
      .toMatchObject({ data: { currentPath: dataDir, entries: expect.arrayContaining([{ name: 'browser-project', path: projectPath, isGitRepo: true }]) } });
    expect((await callSync(ports, origin, "agent.inspect", { providerId: "remote-online-pi", query: "models", version: 1 })).output)
      .toMatchObject({ data: { models: [{ id: "fixture/model", effort: { options: ["off", "high"] } }] } });
    const openStore = () => new Store(join(dataDir, "chat"), join(dataDir, "chat-content"), async (target, args, options) => (await callSync(ports, origin, target, args, options)).output);
    let chatStore = store = openStore();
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
    const waiting = await until(() => chatStore.reconcile(conversation.id), value =>
      Boolean(value.active?.interactions.length) && value.active?.liveReply === "remote streamed");
    expect(fixture.admittedCwd).toBe(projectPath);
    const card = waiting.active!.interactions[0];
    await chatStore.operate(conversation.id, "confirm", "answer", { questionId: card.id, answer: { decision: "submit", value: 0 } });
    await until(async () => (await db.run.findUniqueOrThrow({ where: { id: first.id } })).status, value => value === "finished");
    await first.done;
    const read = await until(() => chatStore.reconcile(conversation.id), value => !value.active);
    expect(JSON.stringify(read.messages)).toContain("remote reply");
    expect(JSON.stringify(read.messages)).not.toContain("missing_record_ids");
    const next = await send("second", "second turn");
    const streaming = await until(() => chatStore.reconcile(conversation.id), value => value.active?.liveReply === "continued stream");
    expect(fixture.admittedSession).toBe("fixture-session");
    const receipt = finished.get(next.id);
    expect(receipt).toBeDefined();
    fixture.setOnline(false);
    try {
      await until(async () => fixture.offlineStatusRequests.has(next.id), Boolean);
      const draft = "draft while remote daemon is unavailable";
      chatStore.draft(conversation.id, { draft }, streaming.revision);
      chatStore.close();
      store = undefined;
      chatStore = store = openStore();
      const reopened = await chatStore.reconcile(conversation.id);
      expect(reopened).toMatchObject({ draft, active: { runId: next.id, runActive: true }, workspace: { projectId: project.id, path: projectPath } });
      expect(reopened.messages).toEqual(streaming.messages);
      expect((await db.run.findUniqueOrThrow({ where: { id: next.id } })).status).toBe("running");
    } finally { fixture.setOnline(true); }
    await chatStore.operate(conversation.id, "inject", "message", { text: "steer" });
    expect(fixture.injected).toBe("steer");
    await next.done;
    const continued = await until(() => chatStore.reconcile(conversation.id), value => !value.active);
    const replies = continued.messages.filter(message => message.role === "assistant" && message.id === next.id);
    expect(replies).toEqual([expect.objectContaining({ run: expect.objectContaining({ transcript: expect.arrayContaining([
      expect.objectContaining({ text: "continued reply" }),
    ]) }) })]);
    expect(continued.draft).toBe("draft while remote daemon is unavailable");
    expect((await chatStore.reconcile(conversation.id)).messages).toEqual(continued.messages);
    expect(finished.get(next.id)).toBe(receipt);
    const invalidTurn = await send("invalid-tool", "fail tool");
    const waitingInvalid = await until(() => chatStore.reconcile(conversation.id), value => Boolean(value.active?.interactions.length));
    await chatStore.operate(conversation.id, "confirm-invalid", "answer", { questionId: waitingInvalid.active!.interactions[0]!.id, answer: { decision: "submit", value: 0 } });
    await invalidTurn.done;
    const afterInvalid = await until(() => chatStore.reconcile(conversation.id), value => !value.active);
    expect(JSON.stringify(afterInvalid.messages)).toContain("handled validation error");
    chatStore.observations.scopeTool({ enabled: true, expectedRevision: chatStore.observations.scopeTool().revision });
    const hook = await send("hook", "  hook turn  \n");
    await hook.done;
    expect(hookOutputs).toEqual([{ output: [{ reference: "  hook turn  \n" }] }]);
    await until(() => chatStore.reconcile(conversation.id), value => !value.active);
    fixture.disableHooks();
    const stopped = await send("third", "stop turn");
    await until(async () => finished.has(stopped.id), Boolean);
    const host = { slug: "online", endpoint: http.url.origin, name: "Renamed online", enabled: false };
    await save(host);
    expect((await callSync(ports, owner, { moduleId: remote.id, tool: "hosts" }, {})).output).toContainEqual(expect.objectContaining({ name: host.name, enabled: false }));
    await expect(save({ ...host, endpoint: "https://other.invalid" })).rejects.toThrow("unsettled conversation");
    await chatStore.operate(conversation.id, "stop", "stop", {});
    await stopped.done;
    expect((await db.run.findUniqueOrThrow({ where: { id: stopped.id } })).stopStatus).toBe("confirmed");
    await save({ ...host, enabled: true });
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
    expect(await rejectedRun("capacity", "Fixture", () => fixture.rejectStartsWith(429))).toMatchObject({ outcome: "unavailable", error: "Remote daemon is at capacity" });
    expect(await rejectedRun("body-limit", "Fixture", () => fixture.rejectStartsWith(413))).toMatchObject({ outcome: "unavailable", error: "Request exceeds the remote daemon body limit" });
    expect(await rejectedRun("long-prompt", "a".repeat(200_000), () => fixture.rejectStartsWith(undefined))).toMatchObject({ outcome: "unavailable", error: "Run exceeds the remote provider protocol limits" });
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
  }
}, 45_000);
