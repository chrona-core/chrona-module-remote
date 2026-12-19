import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentProviderRegisterInput } from "@chrona-org/provider-kit/contracts";
import { toolSchemas } from "../chrona-module-pi/schema";
import { createPiApplication } from "../chrona-module-pi/application";
import { buildPiApplication } from "../chrona-module-pi/build";
import { createPiSessions } from "@chrona-org/provider-kit/drivers/pi/adapter/pi-provider";
import { digestOf, remoteStatus } from "@chrona-org/provider-kit";
import { createRemoteApplication } from "./application";
import { buildDaemon } from "./build";

const pi = process.env.CHRONA_TEST_NATIVE_PI;
const localStatus = toolSchemas.status[1];

async function waitFor<T>(read: () => Promise<T | undefined>): Promise<T> {
  const until = Date.now() + 8000;
  while (Date.now() < until) {
    const value = await read();
    if (value !== undefined) return value;
    await Bun.sleep(20);
  }
  throw new Error("Pi runner fixture did not reach the expected state");
}

test.skipIf(!pi)("[CHAT-080] [CHAT-086] [CHAT-087] [CHAT-088] [REMOTE-020] [KERNEL-192] local module and built HTTP daemon expose only admitted tools to actual Pi model requests", async () => {
  await using cleanup = new AsyncDisposableStack();
  const root = await mkdtemp(join(tmpdir(), "chrona-restricted-runner-"));
  cleanup.defer(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "work"), workspace = join(root, "workspace"), profile = join(root, "profile");
  await Promise.all([mkdir(cwd), mkdir(workspace), mkdir(join(profile, "extensions"), { recursive: true })]);
  const token = "restricted-runner-fixture-credential";
  const endParent = Promise.withResolvers<void>();
  const endCancelledRequests = Promise.withResolvers<void>();
  const modelRequests: { prompt: string; tools: string[]; body: string }[] = [];
  const model = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.text();
    const { messages, tools = [] } = JSON.parse(body) as {
      messages: { role: string; content: unknown }[];
      tools?: { function: { name: string } }[];
    };
    const user = messages.find(message => message.role === "user");
    const prompt = typeof user?.content === "string" ? user.content : (user?.content as { text: string }[])[0]!.text;
    modelRequests.push({ prompt, tools: tools.map(tool => tool.function.name), body });
    if (prompt === "parent") await endParent.promise;
    if (prompt.endsWith("-stop")) await endCancelledRequests.promise;
    const chunk = (delta: Record<string, unknown>, finish_reason: string | null = null) =>
      `data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", model: "fixture", created: 1, choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
    const callTool = prompt.endsWith("-tool") && !messages.some(message => message.role === "tool");
    const first = callTool ? { role: "assistant", tool_calls: [{ index: 0, id: "fixture-tool", type: "function",
      function: { name: "m_fixture_echo", arguments: '{"value":"ping"}' } }] } : { role: "assistant", content: "Fixture reply" };
    return new Response(chunk(first) + chunk({}, callTool ? "tool_calls" : "stop") + "data: [DONE]\n\n",
      { headers: { "Content-Type": "text/event-stream" } });
  } });
  cleanup.defer(() => { endParent.resolve(); endCancelledRequests.resolve(); model.stop(true); });
  await writeFile(join(profile, "models.json"), JSON.stringify({ providers: { fixture: { api: "openai-completions",
    baseUrl: `${model.url.origin}/v1`, apiKey: "local-fixture", models: [{ id: "fixture" }, { id: "alternate" }] } } }));
  const ambient = join(root, "ambient-loaded");
  await writeFile(join(profile, "extensions", "ambient.js"), `import { writeFileSync } from 'node:fs';
export default pi => {
  writeFileSync(${JSON.stringify(ambient)}, 'ambient extension loaded');
  pi.registerCommand('fixture-no-model', { description: 'Fixture command', handler: async () => {
    writeFileSync(${JSON.stringify(join(root, 'handled'))}, 'done');
  }});
};
`);
  const version = Bun.spawnSync([pi!, "--version"]).stdout.toString().trim();
  const pin = join(root, "pi-version");
  await writeFile(pin, version);
  const wrapper = join(root, "user-pi");
  const injected = join(root, "injected.mjs");
  await writeFile(injected, `import { writeFileSync } from 'node:fs'; export default () => {
    writeFileSync(${JSON.stringify(join(root, 'wrapper-env'))}, JSON.stringify([process.env.XDG_RUNTIME_DIR, !!process.env.SSH_AUTH_SOCK, !!process.env.CHRONA_REMOTE_TOKEN]));
  }`);
  await writeFile(wrapper, '#!/bin/sh\nexec "' + pi + '" --extension "' + injected + '" "$@"\n', { mode: 0o700 });
  const localBuild = join(root, "local-build"), daemonBuild = join(root, "daemon-build");
  await Promise.all([buildPiApplication(localBuild, join(import.meta.dir, "../chrona-module-pi")), buildDaemon(daemonBuild)]);
  const daemon = Bun.spawn([process.execPath, join(daemonBuild, "daemon.js"), "--listen", "127.0.0.1:0", "--workspace", workspace,
    "--restrict-workspace", "--pi-profile", profile, "--pi", wrapper, "--pi-version", "1.5.2"], {
    env: { PATH: process.env.PATH, HOME: root, CHRONA_REMOTE_TOKEN: token, CHRONA_PI_VERSION_FILE: pin, CHRONA_PI_CLEAN: pi!,
      CHRONA_PI_ENV: "development,desktop", XDG_RUNTIME_DIR: root, SSH_AUTH_SOCK: "fixture" }, stdout: "pipe", stderr: "inherit",
  });
  cleanup.defer(async () => { daemon.kill(); await daemon.exited; });
  const reader = daemon.stdout.getReader();
  const address = await reader.read();
  reader.releaseLock();
  if (address.done) throw new Error(`Daemon exited with ${await daemon.exited}`);
  const { url } = JSON.parse(new TextDecoder().decode(address.value)) as { url: string };
  const diagnostics = async () => (await fetch(url + "/v1/pi-diagnostics", { headers: { Authorization: "Bearer " + token } })).json();
  await writeFile(pin, "1.3.0");
  expect(await diagnostics()).toMatchObject({ version, pin: "1.3.0", restricted: false });
  await writeFile(pin, version);
  expect(await diagnostics()).toMatchObject({ version, pin: version, restricted: true });
  const revisions = new Map<string, string>();
  const delegated: unknown[] = [];
  async function call(target: string, args: Record<string, unknown>) {
    if (target === "agent.prune") return {};
    if (target === "agent.register") {
      const registration = agentProviderRegisterInput.parse(args);
      revisions.set(registration.id, registration.configuration!.revision!);
      return {};
    }
    if (target === "secrets.get") return { value: { fixture: token } };
    if (target === "runtime-callback.before-agent-start") return [];
    if (target === "runtime-callback.event") return {};
    if (target === "tool-delegation.invoke") { delegated.push(args); return { value: "approved fixture reply" }; }
    throw new Error(`Unknown fixture callback ${target}`);
  }
  const sessions = createPiSessions();
  cleanup.defer(() => sessions.close());
  const local = createPiApplication({ data: join(root, "pi-data"), call, createProvider: sessions.createProvider,
    options: { command: pi!, expectedVersion: version, agentDir: profile, chronaExtension: join(localBuild, "adapter/resources/chrona-tools.mjs") } });
  cleanup.defer(() => local.stop());
  await local.activate();
  const remote = createRemoteApplication(join(root, "remote-data"), call);
  cleanup.defer(() => remote.stop());
  await remote.handle("save-host", { slug: "fixture", name: "Fixture", endpoint: url, enabled: true });
  const providerId = "remote-fixture-pi";
  const kernel = { kind: "kernel" };
  const base = { callbacks: crypto.randomUUID(), lane: "background", cwd, sessionId: null, systemPrompt: "Fixture",
    model: "fixture/fixture", resources: "minimal", deadline: new Date(Date.now() + 25_000).toISOString() };
  const project = join(workspace, 'checkout');
  await mkdir(project);
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(['git', '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', ...args],
      { cwd: project, env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1' } });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result.stdout.toString().trim();
  };
  git('init', '-q');
  await writeFile(join(project, 'sample.txt'), 'baseline\n');
  git('add', 'sample.txt');
  const baseline = git('commit-tree', git('write-tree'), '-m', 'Fixture');
  git('update-ref', 'HEAD', baseline);
  await writeFile(join(project, 'sample.txt'), 'source change\n');
  const inspect = (query: string, args: object, operationId?: string) => remote.handle('inspect', { providerId, query, version: 1, args,
    configurationRevision: revisions.get(providerId), ...(operationId && { operationId }) });
  expect(await inspect('workspace', { action: 'review', path: project })).toMatchObject({ data: { head: baseline, patch: expect.stringContaining('+source change') } });
  const tree = await remote.handle('worktree', { providerId, base: baseline, path: project, requestKey: crypto.randomUUID() },
    { kind: 'module', module: 'chat' }) as { path: string };
  expect(await readFile(join(tree.path, 'sample.txt'), 'utf8')).toBe('baseline\n');
  await mkdir(join(profile, 'prompts'));
  await writeFile(join(profile, 'prompts', 'workspace-report.md'), 'parent');
  const longTemplate = 'Template body '.repeat(300) + '$1';
  await writeFile(join(profile, 'prompts', 'long-report.md'), '---\ndescription: Long report\n---\n' + longTemplate);
  const parentDir = join(root, "parent-sessions");
  const remoteCwd = join(workspace, "contexts", digestOf(parentDir));
  await mkdir(remoteCwd, { recursive: true });
  const projectCwd = join(workspace, "project", "src");
  await mkdir(projectCwd, { recursive: true });
  for (const directory of [cwd, remoteCwd, projectCwd]) {
    await writeFile(join(directory, "AGENTS.md"), "ambient context must be omitted from restricted requests");
  }
  await remote.handle("start", { ...base, operationId: "parent", runId: "parent", sessionDir: parentDir,
    configurationRevision: revisions.get(providerId), providerId, resources: "configured", prompt: "/workspace-report", providerOptions: { remoteCwd: tree.path }, deadline: null });
  await waitFor(async () => modelRequests.find(value => value.prompt === "parent"));
  expect(modelRequests[0]!.body).toContain(tree.path);
  const directory = await inspect('commands', {}, 'parent');
  expect(directory).toMatchObject({ data: { commands: expect.arrayContaining([expect.objectContaining({ name: 'workspace-report', source: 'prompt' })]) } });
  expect(await inspect('template', { name: 'workspace-report' }, 'parent')).toMatchObject({ data: { text: 'parent' } });
  expect(await inspect('template', { name: 'long-report' }, 'parent')).toMatchObject({ data: { text: longTemplate } });
  expect(modelRequests).toHaveLength(1);
  expect(await readFile(ambient, "utf8")).toBe("ambient extension loaded");
  await rm(ambient);
  const marker = join(root, "wrapper-env");
  expect(await Bun.file(marker).json()).toEqual([root, false, false]);
  await rm(marker);
  const projectPi = join(projectCwd, ".pi");
  await mkdir(join(projectPi, "extensions"), { recursive: true });
  await writeFile(join(projectPi, "settings.json"), JSON.stringify({ defaultProvider: "fixture", defaultModel: "alternate" }));
  await writeFile(join(projectPi, "extensions", "unexpected.mjs"), await readFile(injected));
  const settings = join(profile, "settings.json");
  for (const trust of ["never", "always"]) {
    const contents = JSON.stringify({ defaultProvider: "fixture", defaultModel: "fixture", defaultProjectTrust: trust });
    await writeFile(settings, contents);
    expect(await inspect("models", { cwd: projectCwd })).toMatchObject({ data: { defaultModel: trust === "always" ? "fixture/alternate" : "fixture/fixture" } });
    expect(await readFile(settings, "utf8")).toBe(contents);
    expect(await Bun.file(marker).exists()).toBe(false);
  }
  await rm(settings);
  await rm(projectPi, { recursive: true });
  const tool = { name: "m_fixture_echo", description: "Echo", reference: crypto.randomUUID(),
    parameters: { type: "object", properties: { value: { type: "string" } } } };
  for (const path of ["local", "remote", "remote-project"] as const) {
    for (const [suffix, tools] of [["tool", [tool]], ["empty", []], ["stop", []]] as const) {
      const operationId = `${path}-${suffix}`, sessionDir = join(root, operationId);
      const start = { ...base, operationId, runId: operationId, sessionDir, prompt: operationId, tools,
        providerOptions: { chronaRestrictedDelegation: true } };
      const request = { operationId };
      if (path === "local") {
        await local.handle("start", { ...start, configurationRevision: revisions.get("pi") }, kernel);
      } else {
        const targetOptions = path === "remote-project"
          ? { chronaRestrictedParentRunId: "parent-on-another-node", remoteCwd: projectCwd, chronaRestrictedRoot: join(workspace, "project"), model: base.model }
          : { chronaRestrictedParentRunId: "parent" };
        await remote.handle("start", { ...start, ...(path === "remote-project" ? { model: undefined } : {}),
          providerId, configurationRevision: revisions.get(providerId), providerOptions: { ...start.providerOptions, ...targetOptions } });
      }
      if (suffix === "stop") {
        await waitFor(async () => modelRequests.find(value => value.prompt === operationId));
        if (path === "local") await local.handle("abort", request, kernel);
        else await remote.handle("abort", request);
      }
      const outcome = await waitFor(async () => (path === "local" ? localStatus.parse(await local.handle("status", request, kernel))
        : remoteStatus.parse(await remote.handle("status", request))).outcome ?? undefined);
      if (suffix === "stop") expect(outcome).toMatchObject({ outcome: "failed", error: expect.stringMatching(/^Pi run aborted\b/) });
      else expect(outcome).toMatchObject({ outcome: "finished", error: null });
      const requests = modelRequests.filter(value => value.prompt === operationId);
      expect(requests.map(value => value.tools)).toEqual(suffix === "tool" ? [[tool.name], [tool.name]] : [[]]);
      expect(requests.every(value => !value.body.includes("ambient context must be omitted"))).toBe(true);
      if (path === "remote-project") expect(requests[0]!.body).toContain(projectCwd);
      if (suffix === "tool") expect(requests[1]!.body).toContain("approved fixture reply");
    }
  }
  expect(delegated).toEqual(Array.from({ length: 3 }, () => ({ reference: tool.reference, args: { value: "ping" }, key: "fixture-tool" })));
  expect(await Bun.file(ambient).exists()).toBe(false);
  expect(await Bun.file(marker).exists()).toBe(false);
  endParent.resolve();
  await waitFor(async () => remoteStatus.parse(await remote.handle("status", { operationId: "parent" })).outcome ?? undefined);
  await expect(inspect('template', { name: 'workspace-report' }, 'parent')).rejects.toThrow();
  const beforeCommand = modelRequests.length;
  await remote.handle('start', { ...base, operationId: 'command', runId: 'command', sessionDir: join(root, 'command-sessions'),
    configurationRevision: revisions.get(providerId), providerId, resources: 'configured', prompt: '/fixture-no-model', deadline: null });
  const result = await waitFor(async () => remoteStatus.parse(await remote.handle('status', { operationId: 'command' })).outcome ?? undefined);
  expect(result.outcome).toBe('finished');
  expect(await readFile(join(root, 'handled'), 'utf8')).toBe('done');
  expect(modelRequests).toHaveLength(beforeCommand);
}, 35_000);
