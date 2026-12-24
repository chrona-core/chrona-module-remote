import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, mkdir, readFile, realpath, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { digestOf, eventFrame, type RemoteRun, type ToolResult } from "@chrona-org/provider-kit";
import { buildDaemon } from "./release-daemon";

const token = "fake-daemon-validation-token-53cd";
const fake = `#!${process.execPath}
import { createInterface } from 'node:readline';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
if (process.argv.includes('--version')) { console.log('0.85.0'); process.exit(0); }
if (process.env.CHRONA_REMOTE_TOKEN) process.exit(8);
const arg = name => process.argv[process.argv.indexOf(name) + 1];
const id = process.argv.includes('--session-id') ? arg('--session-id') : 'models';
const file = join(arg('--session-dir'), id + '.jsonl');
const model = { provider: 'test', id: 'fixture', name: 'Fixture' };
if (id === 'models') {
  const settings = existsSync('.pi/settings.json') ? '.pi/settings.json' : join(process.env.PI_CODING_AGENT_DIR, 'settings.json');
  if (existsSync(settings)) model.id = JSON.parse(readFileSync(settings)).defaultModel;
}
const emit = event => console.log(JSON.stringify(event));
const reply = (c, data = {}) => emit({ type: 'response', id: c.id, command: c.type, success: true, data });
const extension = process.argv.includes('-e') ? arg('-e') : null;
const tools = new Map(), hooks = new Map();
if (extension && process.env.CHRONA_TOOL_CHANNEL) await (await import(extension)).default({ on(name, handler) { hooks.set(name, handler); }, registerTool(tool) { tools.set(tool.name, tool); } });
let streaming = false, hanging = false;
const input = createInterface({ input: process.stdin });
input.on('close', () => { if (hanging) setInterval(() => {}, 1000); });
for await (const line of input) {
  const c = JSON.parse(line);
  if (c.type === 'get_state') reply(c, { sessionId: id, model, thinkingLevel: 'low', isStreaming: streaming, pendingMessageCount: 0 });
  else if (c.type === 'get_commands') {
    if (id !== 'models') appendFileSync(join(process.cwd(), 'command-reads'), 'get_commands\\n');
    reply(c, { commands: [{ name: 'skill:review', source: 'skill', description: 'Review changes', sourceInfo: { path: '/private/SKILL.md' } },
      { name: 'fix', source: 'prompt', description: ${JSON.stringify(`Fixture ${token}`)}, template: 'private template' }, { name: 'hotkeys', source: 'builtin' }] });
  }
  else if (c.type === 'get_session_stats') reply(c, { tokens: { total: 0 } });
  else if (c.type === 'get_available_models') reply(c, { models: [model] });
  else if (c.type === 'get_available_thinking_levels') reply(c, { levels: ['low', 'high'] });
  else if (c.type === 'prompt' && c.streamingBehavior && streaming) { reply(c); }
  else if (c.type === 'prompt') {
    reply(c);
    if (c.message === 'verify-image' && JSON.stringify(c.images) !== JSON.stringify([{ type: 'image', data: 'Zml4dHVyZQ==', mimeType: 'image/png' }])) process.exit(9);
    let reference = false;
    if (c.message === 'hook') {
      await hooks.get('before_agent_start')({ systemPrompt: 'base' });
      reference = hooks.get('context')({ messages: [] })?.messages.some(message => message.content.includes('request-only fixture')) === true;
    }
    streaming = true; emit({ type: 'agent_start' });
    if (c.message === 'hang') {
      hanging = true; process.on('SIGTERM', () => {});
      appendFileSync(join(process.cwd(), 'hang-pids'), process.pid + '\\n');
      continue;
    }
    const resumed = existsSync(file);
    if (!resumed) {
      appendFileSync(file, JSON.stringify({ type: 'session', version: 3, id, cwd: process.cwd() }) + '\\n');
      const sessionDir = arg('--session-dir');
      mkdirSync(join(sessionDir, 'subagents'), { recursive: true });
      for (const [childFile, childId] of [['subagents/child.jsonl', 'child'], ['z-other.jsonl', 'other-session']]) {
        appendFileSync(join(sessionDir, childFile), JSON.stringify({ type: 'session', version: 3, id: childId, cwd: process.cwd() }) + '\\n');
        appendFileSync(join(sessionDir, childFile), JSON.stringify({ type: 'message', message: { role: 'assistant', content: 'unrelated reply' } }) + '\\n');
      }
    }
    void (async () => {
      if (c.message === 'async-wake') {
        const save = text => {
          const message = { role: 'assistant', content: [{ type: 'text', text }] };
          appendFileSync(file, JSON.stringify({ type: 'message', timestamp: new Date().toISOString(), message }) + '\\n');
          emit({ type: 'message_end', message });
        };
        const toolCallId = 'async-tool', toolName = 'subagent', args = { agent: 'reviewer', task: 'Review the fixture', async: true };
        const append = entry => appendFileSync(file, JSON.stringify({ timestamp: new Date().toISOString(), ...entry }) + '\\n');
        appendFileSync(join(process.cwd(), 'pi-pids'), process.pid + '\\n');
        append({ type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall', id: toolCallId, name: toolName, arguments: args }] } });
        emit({ type: 'tool_execution_start', toolCallId, toolName, args });
        const result = { content: [{ type: 'text', text: 'Async: reviewer [async-child]' }], details: { mode: 'single', asyncId: 'async-child', results: [] } };
        append({ type: 'message', message: { role: 'toolResult', toolCallId, toolName, ...result } });
        emit({ type: 'tool_execution_end', toolName, toolCallId, result, isError: false });
        save('Parent reply');
        streaming = false; emit({ type: 'agent_end' }); emit({ type: 'agent_settled' });
        while (!existsSync(join(process.cwd(), 'finish-child'))) await Bun.sleep(25);
        streaming = true; emit({ type: 'agent_start' });
        const notice = { customType: 'subagent-notify', content: 'Background task completed: **reviewer**\\n\\nReview ready', details: { runs: [{ runId: 'async-child', agent: 'reviewer', status: 'completed' }] } };
        append({ type: 'custom_message', ...notice });
        emit({ type: 'message_start', message: { role: 'custom', ...notice } });
        appendFileSync(join(process.cwd(), 'pi-pids'), process.pid + '\\n');
        save('Child result handled');
        streaming = false; emit({ type: 'agent_end' }); emit({ type: 'agent_settled' });
        return;
      }
      if (c.message === 'code-preview') {
        const update = (type, fields) => emit({ type: 'message_update', assistantMessageEvent: { type, contentIndex: 0, ...fields } });
        update('toolcall_start', { id: 'code', toolName: 'codemode' });
        update('toolcall_delta', { delta: '{"code":"const data = ' });
        while (!existsSync('more-code')) await Bun.sleep(25);
        update('toolcall_delta', { delta: "await tools.read('private-literal" });
        while (!existsSync('finish-code')) await Bun.sleep(25);
        streaming = false; emit({ type: 'agent_end' }); emit({ type: 'agent_settled' });
        return;
      }
      if (c.message === 'tool-progress') {
        const toolCallId = 'call_progress', toolName = 'subagent', args = { agent: 'reviewer', task: 'Inspect fixture' };
        emit({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_start', contentIndex: 0, id: toolCallId, toolName } });
        emit({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_delta', contentIndex: 0, delta: '{"agent":"reviewer"' } });
        await Bun.sleep(25);
        emit({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_delta', contentIndex: 0, delta: '}' } });
        await Bun.sleep(220);
        const save = message => appendFileSync(file, JSON.stringify({ type: 'message', timestamp: new Date().toISOString(), message }) + '\\n');
        const call = { role: 'assistant', content: [{ type: 'toolCall', id: toolCallId, name: toolName, arguments: args }] };
        save(call);
        emit({ type: 'message_end', message: call });
        emit({ type: 'tool_execution_start', toolCallId, toolName, args });
        const progress = { index: 0, agent: args.agent, status: 'running', progressText: 'Reading fixture', toolCount: 1 };
        emit({ type: 'tool_execution_update', toolCallId, toolName, partialResult: { content: [{ type: 'text', text: 'Working' }], details: { mode: 'single', results: [], progress: [progress] } } });
        while (!existsSync(join(process.cwd(), 'finish-tool'))) await Bun.sleep(25);
        const result = { content: [{ type: 'text', text: 'Done' }], details: { mode: 'single', results: [{ index: 0, agent: args.agent, exitCode: 0, finalOutput: 'Done' }] } };
        save({ role: 'toolResult', toolCallId, toolName, ...result });
        emit({ type: 'tool_execution_end', toolCallId, toolName, result, isError: false });
        streaming = false; emit({ type: 'agent_end' }); emit({ type: 'agent_settled' });
        return;
      }
      if (c.message === 'verify-reuse') appendFileSync(join(process.cwd(), 'pi-pids'), process.pid + '\\n');
      if (c.message === 'many') {
        for (let i = 1; i <= 320; i++) {
          const message = { role: 'assistant', content: [{ type: 'text', text: 'step-' + i }] };
          appendFileSync(file, JSON.stringify({ type: 'message', timestamp: new Date().toISOString(), message }) + '\\n');
        }
        emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'step-320' }] } });
        streaming = false; emit({ type: 'agent_end' }); emit({ type: 'agent_settled' });
        return;
      }
      const output = tools.has('m_fixture_echo') ? await tools.get('m_fixture_echo').execute('call-1', { value: 'ping' }) : null;
      const text = (resumed ? 'resumed ' : 'started ') + (output?.content[0].text ?? (reference ? 'hook contribution received' : c.message));
      emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: text } });
      await Bun.sleep(30);
      const message = { role: 'assistant', content: [{ type: 'text', text }] };
      appendFileSync(file, JSON.stringify({ type: 'message', timestamp: new Date().toISOString(), message }) + '\\n');
      emit({ type: 'message_end', message }); streaming = false; emit({ type: 'agent_end' }); emit({ type: 'agent_settled' });
    })();
  } else reply(c);
}
`;

async function until<T>(read: () => Promise<T | undefined>): Promise<T> {
  for (let attempt = 0; attempt < 150; attempt++) {
    const result = await read();
    if (result !== undefined) return result;
    await Bun.sleep(25);
  }
  throw new Error("Daemon did not reach the expected state");
}

test("[REMOTE-014] built daemon exposes an authenticated TLS listener and reports invalid startup and supervision", async () => {
  const directory = await mkdtemp(join(tmpdir(), "chrona-remote-daemon-launch-"));
  const children: Bun.Subprocess[] = [];
  try {
    await buildDaemon(directory);
    const pi = join(directory, "pi"), cert = join(directory, "tls.crt"), key = join(directory, "tls.key");
    await writeFile(pi, fake, { mode: 0o700 });
    const tls = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
      "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", cert]);
    expect(tls.exitCode, tls.stderr.toString()).toBe(0);
    const command = [process.execPath, join(directory, "daemon.js")];
    const env = { PATH: process.env.PATH, HOME: directory, CHRONA_REMOTE_TOKEN: token };
    const args = ["--listen", "127.0.0.1:0", "--workspace", join(directory, "workspace"), "--pi", pi, "--pi-version", "0.85.0"];
    for (const [extra, message] of [
      [[], /CHRONA_REMOTE_TOKEN and --workspace/],
      [[...args, "--listen", "127.0.0.1:65536"], /--listen requires host:port/],
      [[...args, "--pi", join(directory, "missing-pi")], /ENOENT.*missing-pi/],
      [[...args, "--guardian", join(directory, "missing-guardian")], /ENOENT.*missing-guardian/],
      [[...args, "--tls-cert", cert], /Set both --tls-cert and --tls-key/],
    ] as const) {
      const failure = Bun.spawn([...command, ...extra], { env, stdout: "pipe", stderr: "pipe" });
      children.push(failure);
      const [exit, stdout, stderr] = await Promise.all([failure.exited, new Response(failure.stdout).text(), new Response(failure.stderr).text()]);
      expect(exit).not.toBe(0);
      expect(stdout).toBe("");
      expect(stderr).toMatch(message);
    }
    const launch = async (extra: string[]) => {
      const child = Bun.spawn([...command, ...args, ...extra], { env, stdout: "pipe", stderr: "pipe" });
      children.push(child);
      const reader = child.stdout.getReader();
      const address = await reader.read();
      reader.releaseLock();
      if (address.done) throw new Error(await new Response(child.stderr).text());
      const announcement = JSON.parse(new TextDecoder().decode(address.value));
      expect(announcement.event).toBe("listening");
      expect(announcement.url).toMatch(/^https?:\/\/127\.0\.0\.1:\d+$/);
      return announcement.url as string;
    };
    const url = await launch(["--tls-cert", cert, "--tls-key", key]);
    expect(url).toStartWith("https://");
    const headers = { authorization: `Bearer ${token}` };
    const ca = await readFile(cert, "utf8");
    expect((await fetch(`${url}/v1/health`, { tls: { ca } })).status).toBe(401);
    const healthy = await fetch(`${url}/v1/health`, { headers, tls: { ca } });
    expect(healthy.status).toBe(200);
    expect(await healthy.json()).toMatchObject({ available: true });
    const invalidGuardian = join(directory, "not-a-guardian");
    await writeFile(invalidGuardian, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    const unsupported = await launch(["--guardian", invalidGuardian]);
    const health = await fetch(`${unsupported}/v1/health`, { headers });
    expect(await health.json()).toMatchObject({ available: false });
    const run: RemoteRun = { operationId: "unsupported", contextKey: "b".repeat(64), deadline: null, sessionId: null, prompt: "test", systemPrompt: "", tools: [] };
    expect((await fetch(`${unsupported}/v1/operations/start`, { method: "POST", headers, body: JSON.stringify({ run, digest: digestOf(run) }) })).status).toBe(200);
    const refused = await until(async () => {
      const response = await fetch(`${unsupported}/v1/operations/unsupported/status`, { headers });
      const value = await response.json();
      return value.outcome ?? undefined;
    });
    expect(refused).toMatchObject({ outcome: expect.stringMatching(/^(failed|unavailable)$/), sessionId: null, error: expect.stringMatching(/supervis|guardian/i) });
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill();
    await Promise.all(children.map(child => child.exited));
    await rm(directory, { recursive: true, force: true });
  }
}, 15_000);

test("[REMOTE-006] [REMOTE-024] [CHAT-080] [CHAT-086] [CHAT-087] [REMOTE-019] [PKIT-027] [REMOTE-009] [REMOTE-011] bundled daemon binds Pi commands, streams events, resumes and reconciles stops", async () => {
  const darwin = process.platform === "darwin";
  const parked = darwin ? {} : { stopEvidence: "provider_idle" };
  const directory = await realpath(await mkdtemp(join(tmpdir(), "chrona-remote-daemon-test-")));
  const command = join(directory, "pi"), profile = join(directory, "profile"), workspace = join(directory, "workspace");
  await mkdir(profile);
  await writeFile(command + "-old", fake.replace("id: 'fixture'", "id: 'old'"), { mode: 0o700 });
  await symlink(command + "-old", command);
  const project = join(directory, "allowed", "project");
  await mkdir(join(project, ".git"), { recursive: true });
  await symlink(profile, join(directory, "allowed", "escape"));
  await buildDaemon(directory);
  const idleClock = join(directory, "idle-clock.js");
  await writeFile(idleClock, `const schedule = globalThis.setTimeout;
    globalThis.setTimeout = Object.assign((callback, delay, ...args) => schedule(callback, delay === 120_000 ? 1_500 : delay, ...args), schedule);`);
  const launch = async () => {
    const child = Bun.spawn([process.execPath, "--preload", idleClock, join(directory, "daemon.js"), "--listen", "127.0.0.1:0", "--workspace", workspace,
      "--allow-root", join(directory, "allowed"), "--pi-profile", profile, "--pi", command, "--pi-version", "0.85.0"], { env: { PATH: process.env.PATH, HOME: directory, CHRONA_REMOTE_TOKEN: token }, stdout: "pipe", stderr: "inherit" });
    try {
      const reader = child.stdout.getReader();
      const address = await reader.read();
      if (address.done) throw new Error(`Daemon exited with ${await child.exited}`);
      const url = JSON.parse(new TextDecoder().decode(address.value)).url as string;
      const request = (path: string, body?: unknown, auth = true, headers?: Record<string, string>) => fetch(`${url}/v1/${path}`, { method: body ? "POST" : "GET",
        headers: { ...(auth && { Authorization: `Bearer ${token}` }), ...headers }, body: body ? JSON.stringify(body) : undefined });
      return { child, request };
    } catch (error) { child.kill(); throw error; }
  };
  let daemon = await launch();
  const start = (operationId: string, extra: Partial<RemoteRun> = {}, liveTools = false) => {
    const run: RemoteRun = { operationId, contextKey: "a".repeat(64), deadline: null, sessionId: null, prompt: "hello", systemPrompt: "", tools: [], ...extra };
    return daemon.request("operations/start", { run, digest: digestOf(run) }, true, liveTools ? { "Chrona-Live-Tools": "1", "Chrona-Tool-Arguments": "1" } : undefined);
  };
  const status = async (id: string) => {
    const response = await daemon.request(`operations/${id}/status`);
    if (!response.ok) throw new Error(`Status returned ${response.status}`);
    return await response.json() as { outcome: { outcome: string; sessionId: string; error: string | null; stopEvidence?: string } | null };
  };
  const events = async (id: string) => {
    const collected = [];
    let after = 0;
    for (;;) {
      const page = (await (await daemon.request(`operations/${id}/events?afterSeq=${after}`)).text()).split("\n")
        .filter(line => line.startsWith("data: ")).map(line => eventFrame.parse(JSON.parse(line.slice(6))));
      if (!page.length) return collected;
      for (const frame of page) { collected.push(frame.event); after = frame.seq; }
    }
  };
  try {
    expect((await daemon.request("health", undefined, false)).status).toBe(401);
    const legacyHealth = await (await daemon.request("health")).json();
    expect(legacyHealth).toMatchObject({ available: true, beforeAgentStart: true, drivers: [{ driver: "pi", capabilities: { images: true } }] });
    const newHealth = await (await daemon.request("health", undefined, true, { "Chrona-Run-Commands": "1" })).json();
    expect(newHealth).toEqual({ ...legacyHealth, commandsVersion: 1 });
    expect(legacyHealth).not.toHaveProperty("commandsVersion");
    const commands = "operations/turn-1/commands";
    expect((await daemon.request(commands)).status).toBe(404);
    expect((await start("with-image", { contextKey: "b".repeat(64), prompt: "verify-image",
      images: [{ mime: "image/png", base64: "Zml4dHVyZQ==" }] })).status).toBe(200);
    expect((await until(async () => (await status("with-image")).outcome ?? undefined)).outcome).toBe("finished");
    expect(await (await daemon.request("models")).json()).toMatchObject({ defaultModel: "test/old" });
    await writeFile(command + "-new", fake, { mode: 0o700 });
    await symlink(command + "-new", command + "-next");
    await rename(command + "-next", command);
    expect(await (await daemon.request("models")).json()).toMatchObject({ defaultModel: "test/fixture", models: [{ id: "test/fixture", effort: { options: ["low", "high"] } }] });
    expect((await daemon.request("pi-diagnostics", undefined, false)).status).toBe(401);
    expect(await (await daemon.request("pi-diagnostics")).json()).toMatchObject({ version: "0.85.0", restricted: false, ssh: false });
    await writeFile(join(profile, "settings.json"), JSON.stringify({ defaultModel: "astra" }));
    expect(await (await daemon.request("models")).json()).toMatchObject({ defaultModel: "test/astra" });
    await mkdir(join(project, ".pi"));
    await writeFile(join(project, ".pi/settings.json"), JSON.stringify({ defaultModel: "project" }));
    const projectPage = "models?cwd=" + encodeURIComponent(project);
    expect(await (await daemon.request(projectPage)).json()).toMatchObject({ defaultModel: "test/project" });
    await writeFile(join(project, ".pi/settings.json"), JSON.stringify({ defaultModel: "astra" }));
    expect(await (await daemon.request(projectPage)).json()).toMatchObject({ defaultModel: "test/astra" });
    expect((await daemon.request("models?cwd=" + encodeURIComponent(profile))).status).toBe(403);
    await rm(join(project, ".pi"), { recursive: true });
    await rm(join(profile, "settings.json"));
    expect((await daemon.request("directories", undefined, false)).status).toBe(401);
    expect(await (await daemon.request("environment")).json()).toMatchObject({ directoryPolicy: { mode: "restricted", allowedRoots: [workspace, join(directory, "allowed")] } });
    const browse = (path: string) => daemon.request(`directories?path=${encodeURIComponent(path)}`);
    expect(await (await browse(join(directory, "allowed"))).json()).toMatchObject({ parentPath: null, entries: [{ name: "project", path: project, isGitRepo: true }] });
    for (const cwd of [profile, join(directory, "allowed", "escape")]) {
      expect((await browse(cwd)).status).toBe(403);
      expect((await start("rejected", { cwd })).status).toBe(403);
    }
    const repo = join(directory, "allowed", "workspace-review");
    await mkdir(repo);
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(["git", ...args], { cwd: repo, env: {
        PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      } });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      return result.stdout.toString().trim();
    };
    git("init", "-q");
    await writeFile(join(repo, "tracked.txt"), "baseline\n");
    git("add", "tracked.txt");
    git("commit", "-qm", "baseline");
    const workspaceBase = git("rev-parse", "HEAD");
    const listing = { path: repo, action: "list" };
    expect(legacyHealth).not.toHaveProperty("workspaceVersion");
    expect(await (await daemon.request("health", undefined, true, { "Chrona-Workspace": "1" })).json()).toEqual({ ...legacyHealth, workspaceVersion: 1 });
    expect((await daemon.request("workspace", listing, false)).status).toBe(401);
    expect((await daemon.request("workspace", { ...listing, path: profile })).status).toBe(403);
    expect((await daemon.request("workspace", { ...listing, relative: "../escape" })).status).toBe(403);
    expect(await (await daemon.request("workspace", listing)).json()).toEqual({ entries: [{ kind: "file", name: "tracked.txt" }], truncated: false });
    await writeFile(join(repo, "tracked.txt"), `${token}\n`);
    const review = await (await daemon.request("workspace", { path: repo, action: "review" })).json();
    expect(review).toEqual({ head: workspaceBase, changes: " M tracked.txt\n", patch: expect.stringContaining("+[redacted]"), truncated: false });
    const create = { providerId: "remote-fixture-pi", path: repo, base: workspaceBase, requestKey: "detached" };
    expect((await daemon.request("worktree", create, false)).status).toBe(401);
    const created = await (await daemon.request("worktree", create)).json() as { path: string; base: string };
    expect(created).toEqual({ path: expect.stringContaining("/.chrona-worktree-"), base: workspaceBase });
    expect(await readFile(join(created.path, "tracked.txt"), "utf8")).toBe("baseline\n");
    await writeFile(join(created.path, "tracked.txt"), "preserve remote edit\n");
    expect(await (await daemon.request("worktree", create)).json()).toEqual(created);
    expect(await readFile(join(created.path, "tracked.txt"), "utf8")).toBe("preserve remote edit\n");
    const image = Buffer.alloc(2 * 1024 * 1024, 34);
    Buffer.from('89504e470d0a1a0a', 'hex').copy(image);
    const imagePath = join(project, 'preview.png');
    await writeFile(imagePath, image);
    const query = new URLSearchParams({ path: imagePath });
    expect((await daemon.request(`preview?${query}`, undefined, false)).status).toBe(401);
    const metadata = await (await daemon.request(`preview?${query}`)).json() as { revision: string };
    expect(metadata).toMatchObject({ kind: 'image', size: image.length, mime: 'image/png' });
    const content = `preview/content?${query}&revision=${encodeURIComponent(metadata.revision)}`;
    const response = await daemon.request(content);
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer()).equals(image)).toBe(true);
    const range = await daemon.request(content, undefined, true, { Range: 'bytes=0-31' });
    expect(range.status).toBe(206);
    expect(range.headers.get('content-range')).toBe(`bytes 0-31/${image.length}`);
    expect(Buffer.from(await range.arrayBuffer()).equals(image.subarray(0, 32))).toBe(true);
    const blocked = await daemon.request(`preview?path=${encodeURIComponent(join(directory, 'allowed', 'escape'))}`);
    expect(await blocked.json()).toEqual({ code: 'directory_restricted' });
    await writeFile(imagePath, 'changed');
    expect((await daemon.request(content)).status).toBe(409);
    expect((await start("turn-1", { cwd: project, tools: [{ name: "m_fixture_echo", description: "echo", parameters: { type: "object" } }] })).status).toBe(200);
    const call = await until(async () => (await events("turn-1")).find(event => event.kind === "tool_call"));
    expect(call).toMatchObject({ key: "call-1", name: "m_fixture_echo", args: { value: "ping" } });
    expect((await daemon.request(commands, undefined, false)).status).toBe(401);
    for (let read = 0; read < 2; read++) {
      expect(await (await daemon.request(commands)).json()).toEqual({ commands: [
        { name: "skill:review", source: "skill", description: "Review changes" },
        { name: "fix", source: "prompt", description: "Fixture [redacted]" },
      ] });
    }
    expect(await readFile(join(project, "command-reads"), "utf8")).toBe("get_commands\n");
    const result: ToolResult = { output: "pong" };
    expect((await start("same-context", { cwd: project })).status).toBe(200);
    expect(await until(async () => (await status("same-context")).outcome ?? undefined)).toMatchObject({ outcome: "unavailable", sessionId: null, error: "Remote context is already running" });
    expect((await daemon.request("operations/turn-1/tool-result", { callId: "wrong-call", result })).status).toBe(409);
    const otherOperation = await daemon.request("operations/same-context/tool-result", { callId: call.callId, result });
    expect(otherOperation.status).toBe(503);
    expect(await otherOperation.json()).toEqual({ error: "unknown" });
    const report = { callId: call.callId, result };
    const deliveries = await Promise.all([daemon.request("operations/turn-1/tool-result", report), daemon.request("operations/turn-1/tool-result", report)]);
    expect(deliveries.map(delivery => delivery.status)).toEqual([200, 200]);
    const first = await until(async () => (await status("turn-1")).outcome ?? undefined);
    expect(first.outcome).toBe("finished");
    expect((await daemon.request(commands)).status).toBe(404);
    const transcript = await readFile(join(workspace, "contexts", "a".repeat(64), "sessions", `${first.sessionId}.jsonl`), "utf8");
    expect(JSON.parse(transcript.split("\n")[0]).cwd).toBe(project);
    expect(await events("turn-1")).toContainEqual(expect.objectContaining({ kind: "live_partial", text: 'started "pong"' }));
    expect((await events("turn-1")).filter(event => event.kind === "transcript_item")).toEqual([
      expect.objectContaining({ item: expect.objectContaining({ text: 'started "pong"' }) }),
    ]);
    expect((await start('preview', { cwd: project, prompt: 'code-preview' }, true)).status).toBe(200);
    const codePreview = (part: string) => until(async () => (await events('preview')).find(event =>
      event.kind === 'live_tool' && event.draft?.toolPhase === 'generating' && event.draft.args.includes(part)));
    await codePreview('const data');
    await writeFile(join(project, 'more-code'), '');
    const preview = await codePreview('await tools.read');
    expect(JSON.stringify(preview)).not.toContain('private-literal');
    expect((await status('preview')).outcome).toBeNull();
    await writeFile(join(project, 'finish-code'), '');
    await until(async () => (await status('preview')).outcome ?? undefined);
    expect((await start("turn-progress", { cwd: project, prompt: "tool-progress" }, true)).status).toBe(200);
    const live = await until(async () => (await events("turn-progress")).find(event => event.kind === "live_tool" && event.output === "Working"));
    expect(await events('turn-progress')).toContainEqual(expect.objectContaining({ kind: 'live_tool', callId: 'call_progress',
      draft: expect.objectContaining({ toolPhase: 'generating', argumentChars: 20, args: '{}' }) }));
    expect(live).toMatchObject({ callId: "call_progress", subagents: [{ title: "reviewer", status: "running", summary: "Reading fixture", stepCount: 1 }] });
    expect((await status("turn-progress")).outcome).toBeNull();
    await writeFile(join(project, "finish-tool"), "");
    expect((await until(async () => (await status("turn-progress")).outcome ?? undefined)).outcome).toBe("finished");
    expect((await events("turn-progress")).filter(event => event.kind === "transcript_item")).toMatchObject([
      { item: { kind: "tool", callId: "call_progress" } },
      { item: { kind: "result", callId: "call_progress", subagent: { status: "completed", summary: "Done" } } },
    ]);
    expect((await start("turn-progress-legacy", { cwd: project, prompt: "tool-progress" })).status).toBe(200);
    expect((await until(async () => (await status("turn-progress-legacy")).outcome ?? undefined)).outcome).toBe("finished");
    expect((await events("turn-progress-legacy")).map(event => event.kind)).toEqual(["transcript_item", "transcript_item", "settled"]);
    expect((await start("turn-hook", { cwd: project, sessionId: first.sessionId, prompt: "hook", beforeAgentStart: true })).status).toBe(200);
    const hook = await until(async () => (await events("turn-hook")).find(event => event.kind === "before_agent_start"));
    const hookReply = { callId: hook.callId, result: { output: [{ reference: "request-only fixture" }] } };
    expect((await daemon.request("operations/turn-hook/tool-result", hookReply)).status).toBe(200);
    expect((await until(async () => (await status("turn-hook")).outcome ?? undefined)).outcome).toBe("finished");
    expect((await events("turn-hook")).filter(event => event.kind === "transcript_item")).toEqual([
      expect.objectContaining({ item: expect.objectContaining({ text: "resumed hook contribution received" }) }),
    ]);
    expect((await start("turn-2", { cwd: project, sessionId: first.sessionId })).status).toBe(200);
    expect((await until(async () => (await status("turn-2")).outcome ?? undefined)).outcome).toBe("finished");
    expect((await events("turn-2")).filter(event => event.kind === "transcript_item")).toEqual([
      expect.objectContaining({ item: expect.objectContaining({ text: "resumed hello" }) }),
    ]);
    expect((await start("turn-wake", { cwd: project, sessionId: first.sessionId, prompt: "async-wake" })).status).toBe(200);
    await until(async () => (await events("turn-wake")).find(event => event.kind === "transcript_item" && event.item.kind === "text" && event.item.text === "Parent reply"));
    expect((await status("turn-wake")).outcome).toBeNull();
    expect(await events("turn-wake")).toContainEqual(expect.objectContaining({ kind: "transcript_item", item: expect.objectContaining({
      kind: "result", callId: "async-tool", subagent: expect.objectContaining({ id: "async-child", status: "running", prompt: "Review the fixture" }),
    }) }));
    const pid = Number((await readFile(join(project, "pi-pids"), "utf8")).trim());
    expect(pid).toBeGreaterThan(0);
    expect(() => process.kill(pid, 0)).not.toThrow();
    await writeFile(join(project, "finish-child"), "");
    expect(await until(async () => (await status("turn-wake")).outcome ?? undefined)).toMatchObject({ outcome: "finished", ...parked });
    expect(await events("turn-wake")).toContainEqual(expect.objectContaining({ item: expect.objectContaining({ text: "Child result handled" }) }));
    expect(await events("turn-wake")).toContainEqual(expect.objectContaining({ kind: "transcript_item", item: expect.objectContaining({
      kind: "result", subagent: expect.objectContaining({ id: "async-child", status: "completed", summary: "Review ready", prompt: "Review the fixture" }),
    }) }));
    expect((await start("turn-reuse", { cwd: project, sessionId: first.sessionId, prompt: "verify-reuse" })).status).toBe(200);
    const nextTurn = await until(async () => (await status("turn-reuse")).outcome ?? undefined);
    expect(nextTurn).toMatchObject({ outcome: "finished", sessionId: first.sessionId, ...parked });
    const [parentPid, wakePid, nextPid] = (await readFile(join(project, "pi-pids"), "utf8")).trim().split("\n").map(Number);
    expect([parentPid, wakePid]).toEqual([pid, pid]);
    if (darwin) {
      expect(nextTurn.stopEvidence).toBeUndefined();
      expect(nextPid).not.toBe(pid);
      expect(() => process.kill(nextPid, 0)).toThrow();
    } else expect(nextPid).toBe(pid);
    expect((await daemon.request("operations/turn-reuse/abort", {})).status).toBe(200);
    expect((await status("turn-reuse")).outcome?.stopEvidence).toBeUndefined();
    expect(() => process.kill(pid, 0)).toThrow();
    if (!darwin) {
      expect((await start("idle-exit", { cwd: project, sessionId: first.sessionId, prompt: "verify-reuse" })).status).toBe(200);
      expect(await until(async () => (await status("idle-exit")).outcome ?? undefined)).toMatchObject({ sessionId: first.sessionId, stopEvidence: "provider_idle" });
      const idlePid = Number((await readFile(join(project, "pi-pids"), "utf8")).trim().split("\n").at(-1));
      expect(idlePid).toBeGreaterThan(0);
      expect(() => process.kill(idlePid, 0)).not.toThrow();
      await writeFile(join(profile, "settings.json"), JSON.stringify({ defaultModel: "fixture" }));
      await start("profile-change", { cwd: project, sessionId: first.sessionId, prompt: "verify-reuse" });
      expect(await until(async () => (await status("profile-change")).outcome ?? undefined)).toMatchObject({ sessionId: first.sessionId, outcome: "finished" });
      const refreshedPid = Number((await readFile(join(project, "pi-pids"), "utf8")).trim().split("\n").at(-1));
      expect(refreshedPid).not.toBe(idlePid);
      expect(() => process.kill(idlePid, 0)).toThrow();
      await until(async () => {
        try { process.kill(refreshedPid, 0); return undefined; }
        catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return true; throw error; }
      });
    }
    expect((await start("turn-many", { cwd: project, sessionId: first.sessionId, prompt: "many" })).status).toBe(200);
    expect((await until(async () => (await status("turn-many")).outcome ?? undefined)).outcome).toBe("finished");
    const manyEvents = await events("turn-many");
    expect(manyEvents.filter(event => event.kind === "transcript_item")).toHaveLength(320);
    expect(JSON.stringify(manyEvents)).not.toContain("[Pi transcript gap]");
    await rename(project, join(directory, 'allowed', 'moved-project'));
    expect((await start('turn-2', { cwd: project, sessionId: first.sessionId })).status).toBe(200);
    expect((await status('turn-2')).outcome?.outcome).toBe('finished');
    expect((await start('new-missing-cwd', { cwd: project })).ok).toBe(false);
    expect((await start("timed", { prompt: "hang", deadline: new Date(Date.now() + 500).toISOString() })).status).toBe(200);
    expect((await until(async () => (await status("timed")).outcome ?? undefined)).outcome).toBe("timed_out");
    expect((await start("aborted", { prompt: "hang" })).status).toBe(200);
    await until(async () => (await daemon.request("operations/aborted/inject", { message: "steer" })).ok ? true : undefined);
    expect((await daemon.request("operations/aborted/restricted-conversation")).status).toBe(403);
    expect((await daemon.request("operations/aborted/abort", {})).status).toBe(200);
    expect((await until(async () => (await status("aborted")).outcome ?? undefined)).outcome).toBe("failed");
    expect((await start("restart-base")).status).toBe(200);
    const base = await until(async () => (await status("restart-base")).outcome ?? undefined);
    expect(base).toMatchObject({ outcome: "finished", ...parked });
    const resumed = { prompt: "hang", sessionId: base.sessionId };
    const hangs = join(workspace, "contexts", "a".repeat(64), "hang-pids");
    await writeFile(hangs, "");
    expect((await start("restart", resumed)).status).toBe(200);
    const restartPid = await until(async () => Number((await readFile(hangs, "utf8")).trim()) || undefined);
    expect(() => process.kill(restartPid, 0)).not.toThrow();
    daemon.child.kill("SIGKILL");
    await daemon.child.exited;
    const journal = new Database(join(workspace, ".remote-agent-daemon", "operations.sqlite"));
    expect(journal.query("SELECT launch_id FROM operations WHERE id = 'restart'").get()).toEqual({ launch_id: darwin ? "restart" : "restart-base" });
    const interrupted: RemoteRun = { operationId: "before-guardian", contextKey: "a".repeat(64), deadline: null, sessionId: null, prompt: "hello", systemPrompt: "", tools: [] };
    journal.query("INSERT INTO operations (id, digest, launched) VALUES (?, ?, 1)").run(interrupted.operationId, digestOf(interrupted));
    journal.close();
    daemon = await launch();
    expect(await (await daemon.request("worktree", create)).json()).toEqual(created);
    expect((await start("before-guardian")).status).toBe(200);
    if (darwin) {
      await until(async () => {
        try { process.kill(restartPid, 0); return undefined; }
        catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return true; throw error; }
      });
      expect(await readdir(join(workspace, ".remote-agent-daemon", "receipts"))).toEqual([]);
      expect((await status("before-guardian")).outcome).toBeNull();
      expect((await start("restart", resumed)).status).toBe(200);
      expect((await status("restart")).outcome).toBeNull();
      expect((await daemon.request("operations/restart/abort", {})).status).toBe(503);
      expect((await daemon.request("operations/restart/release", {})).status).toBe(409);
      expect((await readFile(hangs, "utf8")).trim()).toBe(String(restartPid));
    } else {
      expect((await status("before-guardian")).outcome?.error).toBe("Daemon restarted before Pi launched");
      const recovered = await until(async () => (await status("restart")).outcome ?? undefined);
      expect(recovered.error).toContain("descendants are confirmed stopped");
      expect((await start("restart", resumed)).status).toBe(200);
      expect((await status("restart")).outcome).toEqual(recovered);
    }
  } finally {
    daemon.child.kill();
    await daemon.child.exited;
    await (await import("node:fs/promises")).rm(directory, { recursive: true, force: true });
  }
}, 15_000);
