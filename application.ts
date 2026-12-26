import { createOutput } from "@chrona-org/provider-kit/shell/output";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { agentHookContribution, type AgentProviderRegistration, type providerModelsV1 } from "@chrona-org/provider-kit/contracts";
import {
  createModelCache, createRemoteClient, digestOf, openTranscriptStore, ProviderError,
   redact, redactTranscript, remoteOutcome, remoteRun, runtimeBridge, syncProviders,
  type RemoteEvent, type RemoteHealth, type RemoteRun, type RuntimeCall, type ToolResult,
} from "@chrona-org/provider-kit";
import { directoryArgs, driverLabels, fileReadArgs, operationId as operationIdSchema, restrictedRun, type RemoteDriver } from "@chrona-org/provider-kit/transport/remote-protocol";
import { attachPiSubagents } from "@chrona-org/provider-kit/drivers/pi/adapter/subagent-transcript";
import { piSessionCommands } from '@chrona-org/provider-kit/drivers/pi/adapter/pi-provider';
import { createPreviewBridge } from "@chrona-org/provider-kit/transport/preview-bridge";
import { requireChatWorktreeCaller, workspaceArgs, type WorktreeArgs } from "@chrona-org/provider-kit/transport/workspace";
import { createUpdates } from './updates';
import { configurationDigest, parseHostConfiguration, providerId, revision, secretName, type Host, type HostConfig } from "./hosts-config";
import { endpoints, inspectInput, settingsInput, startInput, transcriptInput } from "./schema";

type Start = z.infer<typeof startInput>;
type Operation = { operationId: string; slug: string; endpoint: string; driver: RemoteDriver; directory: string; digest: string; seq: number; dispatched: number; restricted: number; stopping: number; outcome: string | null };
type PendingTool = { operationId: string; callId: string; event: string; result: string | null };
type ToolProgress = Extract<RemoteEvent, { kind: "live_tool" }>;
type Live = { callbacks: string; tools: NonNullable<Start["tools"]>; partial?: string; thinking?: true; progress?: Map<string, ToolProgress> } & (
  { run: RemoteRun; restriction?: undefined } |
  { run: z.infer<typeof restrictedRun>; restriction: { parentOperationId: string } | { projectRoot: string }; configurationRevision: string }
);
type ModelsData = z.infer<typeof providerModelsV1>;
const deterministicToolCodes = new Set(["invalid", "not_found", "conflict", "failed", "unavailable"]);
const unavailable = (error: string, driver: RemoteDriver) => ({ name: driverLabels[driver], supportsRunModel: true, complete: false, available: false, sandboxed: false, error });
const driverFor = (id: string): RemoteDriver => id.endsWith("-codex") ? "codex" : "pi";
const explain = (error: unknown) => error instanceof ProviderError ? error.message : "Remote daemon did not respond";
const wait = (delay: number, signal: AbortSignal) => new Promise<void>(resolve => {
  const timer = setTimeout(wake, delay);
  function wake() { clearTimeout(timer); signal.removeEventListener("abort", wake); resolve(); }
  signal.addEventListener("abort", wake, { once: true });
  if (signal.aborted) wake();
});

const acceptsImages = (health: RemoteHealth | null, id: RemoteDriver) =>
  health?.drivers?.some(driver => driver.driver === id && driver.available && driver.capabilities.images) === true;

function declaration(host: Host, driver: RemoteDriver, images: boolean, health?: RemoteHealth | null): AgentProviderRegistration {
  const label = driverLabels[driver];
  return { id: providerId(host, driver), name: `${host.name.slice(0, 97 - label.length)} · ${label}`, protocolVersion: 1,
    capabilities: { conversation: true, completion: false, native: false, images, interactions: false, resume: true,
      liveTranscript: true, incrementalOutput: true, ...(driver === "pi" && { restrictedDelegation: true }), remote: true },
    endpoints: { health: "health", start: "start", status: "status", inject: "inject", abort: "abort", release: "release", transcript: "transcript", inspect: "inspect" },
    inspections: [...["models", "environment", "directories", "file", "preview"].map(query => ({ query, scope: "provider" as const, version: 1 })),
      { query: "preview", scope: "provider", version: 2 }, { query: "preview", scope: "provider", version: 3 },
      ...(health?.templateVersion === 1 ? [{ query: 'template', scope: 'run' as const, version: 1 }] : []),
      ...(driver === 'pi' && health?.sessionVersion === 1 ? [{ query: 'commands', version: 2, scope: 'provider' as const }] : []),
      ...(health?.commandsVersion === 1 ? [{ query: "commands", scope: "run" as const, version: 1 }] : []),
      ...(health?.workspaceVersion === 1 ? [1, 2].map(version => ({ query: "workspace", scope: "provider" as const, version })) : [])],
    configuration: { tool: "settings", revision: revision(host) },
  };
}

export function createRemoteApplication(data: string, call: RuntimeCall, transport = fetch) {
  const previews = createPreviewBridge();
  mkdirSync(data, { recursive: true, mode: 0o700 });
  if (existsSync(join(data, "hosts.sqlite"))) throw new Error("Migrate Remote data before starting this version");
  const db = new Database(join(data, "operations.sqlite"), { create: true, strict: true });
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 3000;" +
    "CREATE TABLE IF NOT EXISTS runs (operationId TEXT PRIMARY KEY, slug TEXT NOT NULL, endpoint TEXT NOT NULL, directory TEXT NOT NULL, digest TEXT NOT NULL, seq INTEGER NOT NULL DEFAULT 0, dispatched INTEGER NOT NULL DEFAULT 0, restricted INTEGER NOT NULL DEFAULT 0, driver TEXT NOT NULL, stopping INTEGER NOT NULL DEFAULT 0, outcome TEXT);" +
    "CREATE TABLE IF NOT EXISTS worktree_requests (id TEXT PRIMARY KEY, digest TEXT NOT NULL);" +
    "CREATE TABLE IF NOT EXISTS pending_tools (operationId TEXT NOT NULL, callId TEXT NOT NULL, event TEXT NOT NULL, result TEXT, PRIMARY KEY(operationId, callId));");
  const find = db.query<Operation, [string]>("SELECT * FROM runs WHERE operationId = ?");
  const open = db.query<Operation, []>("SELECT * FROM runs WHERE outcome IS NULL");
  const insert = db.query("INSERT INTO runs (operationId, slug, endpoint, directory, digest, restricted, driver) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const checkpoint = db.query("UPDATE runs SET seq = ?, outcome = ?, dispatched = coalesce(?, dispatched) WHERE operationId = ?");
  const dispatch = db.query("UPDATE runs SET dispatched = 1 WHERE operationId = ? AND stopping = 0 AND outcome IS NULL");
  const stopRequest = db.query("UPDATE runs SET stopping = 1 WHERE operationId = ? AND outcome IS NULL");
  const saveToolCall = db.query("INSERT INTO pending_tools (operationId, callId, event, result) VALUES (?, ?, ?, NULL) ON CONFLICT(operationId, callId) DO NOTHING");
  const saveToolResult = db.query("UPDATE pending_tools SET result = ? WHERE operationId = ? AND callId = ?");
  const deleteToolCall = db.query("DELETE FROM pending_tools WHERE operationId = ? AND callId = ?");
  const clearToolCalls = db.query("DELETE FROM pending_tools WHERE operationId = ?");
  const listPendingTools = db.query<PendingTool, [string]>("SELECT * FROM pending_tools WHERE operationId = ?");
  const recordToolCall = db.transaction((id: string, seq: number, event: Extract<RemoteEvent, { kind: "tool_call" }>) => {
    saveToolCall.run(id, event.callId, JSON.stringify(event));
    checkpoint.run(seq, null, null, id);
  });
  let { rows: hostRows, hosts } = parseHostConfiguration([]);
  const list = () => [...hosts.values()].sort((a, b) => a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0);
  db.exec("CREATE TABLE IF NOT EXISTS codex_hosts (slug TEXT PRIMARY KEY)");
  const knownCodex = db.query("SELECT slug FROM codex_hosts WHERE slug = ?");
  const hasCodex = (slug: string) => knownCodex.get(slug) !== null;
  const rememberCodex = db.query("INSERT OR IGNORE INTO codex_hosts (slug) VALUES (?)");
  const bridge = runtimeBridge(call), live = new Map<string, Live>(), following = new Map<string, Promise<void>>();
  const executingTools = new Map<string, Promise<void>>();
  const pollWake = new Map<string, AbortController>();
  const stopping = new AbortController();
  // Pi caches full catalogs at the daemon where profile/launcher changes are observable.
  const modelCache = createModelCache<ModelsData>(15_000);
  const piPages = createModelCache<ModelsData>(0);
  let mutations: Promise<unknown> = Promise.resolve();
  let registrationDirty = false;
  const hostProbes = new Map<string, { revision: string; available: boolean }>();
  const log = (event: string, error: unknown, fallback = "Remote daemon did not respond") =>
    console.error(JSON.stringify({ component: "remote", event, error: error instanceof ProviderError ? error.message : fallback }));
  function wakeFollow(id: string) { pollWake.get(id)?.abort(); }
  function change<T>(work: () => Promise<T>) {
    const pending = mutations.then(work);
    mutations = pending.catch(error => log("configuration_failed", error));
    return pending;
  }
  async function sync(changed?: Host, verified?: Awaited<ReturnType<ReturnType<typeof createRemoteClient>['health']>>) {
    const providers = await Promise.all(list().map(async host => {
      const health = verified && host.slug === changed?.slug ? verified : host.enabled ? await client(host).then(({ remote }) => remote.health()).catch(() => null) : null;
      const registrations = [declaration(host, "pi", acceptsImages(health, "pi"), health)];
      if (health?.drivers?.some(driver => driver.driver === "codex")) rememberCodex.run(host.slug);
      if (hasCodex(host.slug)) registrations.push(declaration(host, "codex", acceptsImages(health, "codex")));
      return registrations;
    }));
    const configured = providers.flat();
    const failures = await syncProviders(configured, args => call("agent.register", args));
    // Keep the full configuration, including offline drivers and failed registrations.
    registrationDirty = true;
    await call("agent.prune", { keep: configured.map(entry => entry.id) });
    registrationDirty = failures.some(({ error }) => !(error && typeof error === "object" && "code" in error && error.code === "conflict"));
    for (const { error } of failures) log("host_registration_failed", error, "Local Chrona could not register the provider");
    if (failures.some(({ id }) => !changed || id === providerId(changed) || id === providerId(changed, "codex"))) throw new ProviderError("conflict", "Remote provider registration failed");
  }
  async function credentials() {
    try { return z.strictObject({ value: z.record(z.string(), z.string()) }).parse(await call("secrets.get", { name: secretName })).value; }
    catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "unavailable") return {};
      throw error;
    }
  }
  async function client(host: Pick<Host, "slug" | "endpoint"> & { driver?: RemoteDriver }, driver = host.driver ?? "pi") {
    const values = await credentials();
    const token = Object.hasOwn(values, host.slug) ? values[host.slug] : undefined;
    if (!token) throw new ProviderError("invalid", "Remote credential is missing");
    return { token, remote: createRemoteClient(host.endpoint, token, transport, driver) };
  }
  const updates = createUpdates(db, transport, async host => (await client(host)).token,
    async host => {
      const candidate = await (await client(host)).remote.health();
      if (!candidate.available || candidate.drivers?.some(driver => !driver.available) ||
          (hasCodex(host.slug) && !candidate.drivers?.some(driver => driver.driver === 'codex')))
        throw Error('Candidate health unavailable');
      await change(async () => {
        if (hosts.get(host.slug)?.endpoint !== host.endpoint) throw Error('Host changed');
        await sync(host, candidate);
      });
    }, host => { const now = hosts.get(host.slug); return !!now && revision(now) === revision(host); }, stopping.signal);
  function findHost(id: string) { return list().find(host => providerId(host, driverFor(id)) === id); }
  async function health(host?: Host, checkDisabled = false, driver: RemoteDriver = "pi") {
    if (host && !checkDisabled && updates.pending(host)) return unavailable('节点维护中', driver);
    if (!host || !host.enabled && !checkDisabled) return unavailable("Remote host is disabled or removed", driver);
    try {
      const { remote, token } = await client(host, driver);
      const { hostname: _host, platform: _os, workspaceRoot: _root, drivers, beforeAgentStart: _hook, templateVersion: _template, commandsVersion: _commands, sessionVersion: _session, workspaceVersion: _workspace, ...result } = await remote.health();
      if (drivers && !drivers.some(entry => entry.driver === driver && entry.available)) {
        return unavailable(result.error ?? `${driverLabels[driver]} is unavailable on the remote host`, driver);
      }
      return redactTranscript(result, [token]);
    } catch (error) { return unavailable(explain(error), driver); }
  }
  function view(host: Host, saved: Record<string, string>) {
    const { updatePolicy: _policy, ...fields } = host;
    return { ...fields, tokenConfigured: Object.hasOwn(saved, host.slug) && Boolean(saved[host.slug]) };
  }
  function operation(id: string) {
    const row = find.get(id);
    if (!row) throw new ProviderError("not_found", "Remote operation is unknown locally");
    return row;
  }
  async function delegate(event: Extract<RemoteEvent, { kind: "tool_call" }>, token: string, binding?: Live): Promise<ToolResult> {
    const tool = binding?.tools.find(tool => tool.name === event.name);
    if (!tool) return { error: "Local Chrona tool grant is unavailable" };
    if (JSON.stringify(event.args).includes(JSON.stringify(token).slice(1, -1))) {
      return { error: "Tool request contains a transport credential" };
    }
    try { return { output: z.json().parse((await bridge.tool(tool.reference, event.args, event.key, event.timeoutSeconds)) ?? null) }; }
    catch (error) {
      const code = error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : "unknown";
      const message = error instanceof Error && error.message ? redact(error.message, [token], 1500) : "";
      if (code === "forbidden") return { error: message || "Local Chrona declined the tool call" };
      if (deterministicToolCodes.has(code)) return { error: message || `Local Chrona tool failed (${code})` };
      return { error: "Local Chrona could not confirm the tool result" };
    }
  }
  function scheduleToolExecution(id: string, event: Extract<RemoteEvent, { kind: "tool_call" }>, token: string, binding?: Live) {
    const key = `${id}:${event.callId}`;
    if (executingTools.has(key) || stopping.signal.aborted) return;
    const task = (async () => {
      const row = operation(id);
      if (row.outcome || row.stopping) return;
      const result = await delegate(event, token, binding);
      saveToolResult.run(JSON.stringify(result), id, event.callId);
      wakeFollow(id);
    })().catch(error => log("tool_execution_failed", error)).finally(() => executingTools.delete(key));
    executingTools.set(key, task);
  }
  async function flushToolResults(id: string, remote: ReturnType<typeof createRemoteClient>, token: string, binding?: Live) {
    for (const item of listPendingTools.all(id)) {
      const row = operation(id);
      if (row.outcome || row.stopping) return;
      if (item.result === null) {
        const event = JSON.parse(item.event) as Extract<RemoteEvent, { kind: "tool_call" }>;
        scheduleToolExecution(id, event, token, binding);
        continue;
      }
      const result = JSON.parse(item.result) as ToolResult;
      try {
        await remote.toolResult(id, { callId: item.callId, result });
        deleteToolCall.run(id, item.callId);
      } catch (error) {
        if (error instanceof ProviderError && error.code === "conflict" && (await remote.status(id)).outcome) {
          deleteToolCall.run(id, item.callId);
          continue;
        }
        throw error;
      }
    }
  }
  async function settleLocally(row: Operation, outcome: z.infer<typeof remoteOutcome>, binding = live.get(row.operationId)) {
    checkpoint.run(row.seq, JSON.stringify(outcome), row.dispatched, row.operationId);
    clearToolCalls.run(row.operationId);
    if (binding) await bridge.event(binding.callbacks, { kind: "settled", operationId: row.operationId, outcome });
  }
  function follow(id: string) {
    if (following.has(id) || stopping.signal.aborted) return;
    const work = (async () => {
      const binding = live.get(id);
      let output: ReturnType<typeof createOutput> | undefined;
      let outputToken: string | undefined;
      let delay = 125;
      let launchPending = Boolean(binding);
      while (!stopping.signal.aborted) {
        const row = operation(id);
        if (row.outcome) return;
        try {
          if (!row.dispatched && (!binding || row.stopping || binding.run.deadline && Date.parse(binding.run.deadline) <= Date.now())) {
            await settleLocally(row, { outcome: "unavailable", sessionId: null, error: "Remote operation did not start" }, binding);
            return;
          }
          let connection: Awaited<ReturnType<typeof client>>;
          try {
            connection = await client(row);
          } catch (error) {
            const current = operation(id);
            if (current.outcome) return;
            if (current.dispatched) throw error;
            await settleLocally(current, { outcome: "unavailable", sessionId: null, error: explain(error) }, binding);
            return;
          }
          const { remote, token } = connection;
          const current = operation(id);
          if (current.outcome) return;
          if (current.stopping || launchPending && binding?.run.deadline && Date.parse(binding.run.deadline) <= Date.now()) {
            stopRequest.run(id);
            await remote.abort(id, Boolean(current.restricted));
          } else if (launchPending && binding) {
            let capability: Awaited<ReturnType<typeof remote.restrictedConversation>> | undefined;
            if (binding.restriction) {
              const parentId = "parentOperationId" in binding.restriction ? binding.restriction.parentOperationId : undefined;
              try {
                capability = await remote.restrictedConversation(parentId);
              } catch (error) {
                log("restricted_capability_unavailable", error);
                if (!operation(id).outcome) await settleLocally(current, { outcome: "unavailable", sessionId: null,
                  error: "Remote daemon could not verify support for the requested restricted conversation" }, binding);
                return;
              }
              const host = hosts.get(current.slug);
              const parent = parentId ? find.get(parentId) : null;
              const parentUnavailable = parentId && (!parent || parent.stopping || parent.outcome);
              if (stopping.signal.aborted || operation(id).outcome) return;
              if (!host?.enabled || revision(host) !== binding.configurationRevision || parentUnavailable ||
                  Date.parse(binding.run.deadline) <= Date.now()) {
                await settleLocally(current, { outcome: "unavailable", sessionId: null,
                  error: "Remote restricted conversation binding or deadline changed" }, binding);
                return;
              }
              // A lost start reply is recovered by observing the original operation, with no second POST.
              launchPending = false;
            }
            if (!dispatch.run(id).changes) continue;
            try {
              if (binding.restriction) {
                if (!capability) throw new ProviderError("forbidden", "Restricted conversation capability is unavailable");
                await remote.startRestricted(binding.run, { ...capability, ...binding.restriction });
              } else {
                const health = await remote.health().catch(error => { log("hook_capability_unavailable", error); return null; });
                if (binding.run.providerOptions?.command !== undefined && (row.driver !== 'pi' || health?.sessionVersion !== 1)) {
                  throw new ProviderError('invalid', 'Remote session commands are unavailable');
                }
                if (binding.run.images?.length && !acceptsImages(health, row.driver)) {
                  throw new ProviderError("invalid", "The remote driver does not support image input");
                }
                await remote.start({ ...binding.run, ...(health?.beforeAgentStart ? { beforeAgentStart: true } : {}) });
              }
            }
            catch (error) {
              const rejected = error instanceof ProviderError && (error.code === "invalid" || error.code === "capacity" || error.code === "forbidden" || error.code === "not_found");
              const refused = error instanceof TypeError && "code" in error && (error.code === "ECONNREFUSED" || error.code === "ConnectionRefused");
              if (!current.dispatched && (rejected || refused) && !operation(id).stopping) {
                await settleLocally(current, { outcome: "unavailable", sessionId: null, error: explain(error) }, binding);
                return;
              }
              if (rejected || error instanceof ProviderError && error.code === "conflict") stopRequest.run(id);
              throw error;
            }
            launchPending = false;
          }
          const observed = await remote.status(id).catch(async error => {
            if (binding || current.restricted || !(error instanceof ProviderError) || error.code !== "not_found") throw error;
            await remote.abort(id);
            return remote.status(id);
          });
          if (!observed.outcome && !operation(id).stopping) {
            await flushToolResults(id, remote, token, binding);
          }
          const poll = new AbortController();
          pollWake.set(id, poll);
          let frames: Awaited<ReturnType<typeof remote.events>>;
          try {
            frames = await remote.events(id, operation(id).seq, {
              waitMs: observed.outcome ? 0 : 10_000,
              signal: AbortSignal.any([stopping.signal, poll.signal]),
            });
          } catch (error) {
            if (poll.signal.aborted && !stopping.signal.aborted) { delay = 125; continue; }
            throw error;
          } finally {
            if (pollWake.get(id) === poll) pollWake.delete(id);
          }
          if (binding && !output) {
            outputToken = token;
            output = createOutput(value => bridge.event(binding.callbacks, { kind: "output", value }),
              error => log("output_delivery_failed", error), () => outputToken ? [outputToken] : []);
          }
          for (const { seq, event } of frames) {
            if (stopping.signal.aborted) return;
            if (event.kind === 'session') {
              if (binding) await bridge.event(binding.callbacks, { kind: 'session', value: redactTranscript(event.value, [token]) });
            } else if (event.kind === "transcript_item") {
              const store = openTranscriptStore(row.directory, [token]);
              try { store.append(id, seq, event.item); }
              finally { store.close(); }
            } else if (event.kind === "live_partial") {
              if (binding) {
                binding.partial = redact(event.text, [token], 24_000);
                binding.thinking = event.thinking;
                if (!event.thinking) output?.snapshot(event.text);
              }
            } else if (event.kind === "live_tool") {
              if (binding) {
                const progress = binding.progress ??= new Map();
                const previous = progress.get(event.callId);
                progress.delete(event.callId);
                if (event.draft || event.output || event.subagents?.length) progress.set(event.callId, { ...previous, ...event });
                if (progress.size > 32) progress.delete(progress.keys().next().value!);
                if (event.draft?.toolPhase === 'generating' && !previous?.draft) {
                  await bridge.event(binding.callbacks, { kind: 'progress', value: { phase: 'thinking', tool: event.draft.tool } });
                }
              }
            } else if (event.kind === "tool_call") {
              if (!observed.outcome && !operation(id).stopping) {
                recordToolCall.immediate(id, seq, event);
                scheduleToolExecution(id, event, token, binding);
                continue;
              }
            } else if (event.kind === "before_agent_start") {
              if (binding && !observed.outcome && !operation(id).stopping) {
                try {
                  const result = await call("runtime-callback.before-agent-start", { callbackId: binding.callbacks });
                  const output = redactTranscript(z.array(agentHookContribution).max(4).parse(result), [token]);
                  if (!operation(id).stopping && live.get(id) === binding) await remote.toolResult(id, { callId: event.callId, result: { output } });
                } catch (error) { log("hook_delivery_unavailable", error, "Local Chrona could not relay the startup hook"); }
              }
            } else if (event.kind === "settled") {
              await output?.close();
              await settleLocally({ ...operation(id), seq }, redactTranscript(event.outcome, [token]), binding);
              return;
            }
            checkpoint.run(seq, null, null, id);
          }
          if (!observed.outcome && !operation(id).stopping) {
            await flushToolResults(id, remote, token, binding);
          }
          delay = 125;
        } catch (error) {
          if (stopping.signal.aborted) return;
          if (delay === 125) log("operation_disconnected", error);
          await wait(delay, stopping.signal);
          delay = Math.min(5000, delay * 2);
        }
      }
    })().catch(error => log("follow_failed", error)).finally(() => { following.delete(id); live.delete(id); pollWake.delete(id); });
    following.set(id, work);
  }
  async function start(input: Start) {
    const { operationId, callbacks, sessionDir, prompt, systemPrompt, sessionId, deadline, model, providerOptions, tools = [] } = input;
    const digest = digestOf(input);
    const { model: modelOverride, remoteCwd, chronaRestrictedDelegation, chronaRestrictedParentRunId, chronaRestrictedRoot, ...options } = providerOptions ?? {};
    const restricted = Object.hasOwn(providerOptions ?? {}, "chronaRestrictedDelegation") ||
      Object.hasOwn(providerOptions ?? {}, "chronaRestrictedParentRunId") || Object.hasOwn(providerOptions ?? {}, "chronaRestrictedRoot");
    const parentId = operationIdSchema.safeParse(chronaRestrictedParentRunId);
    const driver = driverFor(input.providerId);
    const boundary = restricted ? "Execution environment: Only the supplied Chrona tools are available. Do not pass remote paths as local Chrona paths."
      : `Execution environment: Native tools operate on the remote ${driverLabels[driver]} host. Chrona tools run on the local Chrona host. The filesystems are separate. Do not pass remote paths as local Chrona paths.`;
    const request = { operationId, cwd: remoteCwd, contextKey: digestOf(sessionDir), sessionId, deadline, prompt,
      systemPrompt: [systemPrompt, boundary].filter(Boolean).join("\n\n"), model: model ?? modelOverride, providerOptions: providerOptions ? options : undefined,
      ...(input.images?.length ? { images: input.images } : {}), tools: tools.map(({ reference: _reference, ...tool }) => tool) };
    return change(async () => {
      const prior = find.get(operationId);
      if (prior && prior.digest !== digest) throw new ProviderError("conflict", "Remote operation input changed");
      if (!prior) {
        const host = findHost(input.providerId);
        if (host && updates.pending(host)) throw new ProviderError('conflict', '节点更新中，暂不接受新任务');
        insert.run(operationId, host?.slug ?? "", host?.endpoint ?? "", sessionDir, digest, Number(restricted), driver);
        let error: string | undefined;
        if (!host?.enabled || revision(host) !== input.configurationRevision || driver === "codex" && !hasCodex(host.slug)) {
          error = "Remote host configuration changed or the input is unsupported";
        } else if (modelOverride !== undefined && (typeof modelOverride !== "string" || model && modelOverride !== model)) {
          error = "Remote model conflicts with the admitted model or is invalid";
        } else if (driver === "codex" && restricted) {
          error = "Codex does not support restricted delegation";
        } else if (restricted) {
          const run = restrictedRun.safeParse({ ...request, beforeAgentStart: true });
          const parent = parentId.success ? find.get(parentId.data) : null;
          const project = z.string().min(1).max(8192).safeParse(chronaRestrictedRoot);
          const restriction = chronaRestrictedRoot !== undefined
            ? (project.success && run.success && run.data.cwd ? { projectRoot: project.data } : undefined)
            : (parentId.success && parent?.dispatched && !parent.stopping && !parent.outcome && parent.driver === driver && parent.slug === host.slug && parent.endpoint === host.endpoint
              ? { parentOperationId: parentId.data } : undefined);
          if (chronaRestrictedDelegation !== true || !parentId.success || !run.success || input.resources !== "minimal" || !restriction) {
            error = "Restricted conversation requires an authorized project or a live parent on the same remote host";
          } else {
            live.set(operationId, { callbacks, tools, run: run.data, restriction, configurationRevision: input.configurationRevision });
          }
        } else {
          const run = remoteRun.safeParse(request);
          if (run.success) live.set(operationId, { callbacks, tools: driver === "codex" ? [] : tools, run: run.data });
          else error = "Run exceeds the remote provider protocol limits";
        }
        if (error) checkpoint.run(0, JSON.stringify({ outcome: "unavailable", sessionId: null, error }), null, operationId);
      }
      follow(operationId);
      return { operationId };
    });
  }
  async function inspect(input: z.infer<typeof inspectInput>) {
    if ((input.query === 'commands' || input.query === 'template') && input.version === 1 && input.operationId) {
      const template = input.query === 'template' ? z.strictObject({ name: z.string().min(1).max(128) }).parse(input.args) : undefined;
      if (!template) z.strictObject({}).parse(input.args);
      const row = operation(input.operationId);
      const activePi = (row: Operation) => row.driver === "pi" && providerId(row) === input.providerId && row.dispatched && !row.stopping && !row.outcome;
      if (!activePi(row)) throw new ProviderError("conflict", "Remote Pi command directory is unavailable for this operation");
      const { remote } = await client(row);
      const data = template ? await remote.template(row.operationId, template.name) : await remote.commands(row.operationId);
      if (stopping.signal.aborted || !activePi(operation(row.operationId))) {
        throw new ProviderError("conflict", "Remote Pi command directory is unavailable for this operation");
      }
      return { query: input.query, version: input.version, data };
    }
    const driver = driverFor(input.providerId);
    const host = findHost(input.providerId);
    if (input.query === 'commands' && input.version === 2 && !input.operationId && driver === 'pi' && host?.enabled &&
        revision(host) === input.configurationRevision && (await (await client(host)).remote.health()).sessionVersion === 1) {
      return { query: input.query, version: 2, data: { commands: piSessionCommands } };
    }
    if (input.version !== 1 && !(input.query === "preview" && [2, 3].includes(input.version)) && !(input.query === "workspace" && input.version === 2) ||
        input.operationId || !host?.enabled || revision(host) !== input.configurationRevision ||
        driver === "codex" && !hasCodex(host.slug)) {
      throw new ProviderError("conflict", "Remote provider configuration changed or is unavailable");
    }
    if (input.query === "workspace" && driver === "pi") {
      const { locality, hostId, ...target } = input.args;
      if (input.version === 2 && (locality !== 'remote' || hostId !== host.slug || target.action !== 'list'))
        throw new ProviderError('conflict', 'Workspace host changed');
      const args = workspaceArgs.parse(input.version === 2 ? target : input.args);
      const { remote } = await client(host);
      const data = await remote.workspace(args);
      const current = findHost(input.providerId);
      if (!current?.enabled || revision(current) !== input.configurationRevision) {
        throw new ProviderError("conflict", "Remote provider configuration changed");
      }
      return { query: input.query, version: input.version, data };
    }
    if (input.query === "environment") {
      z.strictObject({}).parse(input.args);
      const { remote, token } = await client(host);
      const { hostname: _hostname, ...environment } = await remote.environment();
      const data = { locality: "remote", hostId: host.slug, hostName: host.name, driver, driverLabel: driverLabels[driver], ...(driver === "pi" && { projectModels: true }), ...environment };
      return { query: input.query, version: 1, data: redactTranscript(data, [token]) };
    }
    if (input.query === "directories") {
      const args = directoryArgs.parse(input.args);
      const { remote, token } = await client(host);
      return { query: input.query, version: 1, data: redactTranscript(await remote.directories(args), [token]) };
    }
    if (input.query === "preview") {
      const data = await previews.inspect(input.version, input.args, async (args, signal) => {
        const { remote } = await client(host, driver);
        const response = await remote.preview(args, signal);
        if (input.version !== 3 || args.action !== 'stat' || !response.ok) return response;
        const entry = await response.json();
        if (entry.kind !== 'text' || !entry.revision || !(entry.size > 0 && entry.size <= 32768)) return Response.json(entry);
        const content = await remote.preview({ ...args, action: 'content', revision: entry.revision, range: 'bytes=0-32767' }, signal);
        if (!content.ok) return content;
        if (Number(content.headers.get('content-length')) !== entry.size) {
          await content.body?.cancel();
          return Response.json({code:'conflict'}, {status:409});
        }
        return Response.json({ ...entry, text: await content.text() });
      });
      return { query: input.query, version: input.version, data };
    }
    if (input.query === "file") {
      const { remote, token } = await client(host);
      const file = await remote.file(fileReadArgs.parse(input.args));
      return { query: input.query, version: 1, data: file.encoding === "utf8" ? redactTranscript(file, [token]) : file };
    }
    if (input.query !== "models") throw new ProviderError("invalid", "Unsupported remote provider inspection");
    const { cursor, cwd } = z.strictObject({ cursor: z.string().min(1).max(600).optional(), cwd: z.string().min(1).max(4096).optional() }).parse(input.args);
    if (cwd && driver !== "pi") throw new ProviderError("invalid", "Project catalogs require Pi");
    const data = await (driver === "pi" ? piPages : modelCache).read(
      driver === "pi" ? (cwd ? digestOf([revision(host), cwd]) : revision(host)) : `${driver}:${revision(host)}`, cursor,
      async rawCursor => {
        const { remote, token } = await client(host, driver);
        return redactTranscript(await remote.models(rawCursor, cwd), [token]);
      },
      error => log("models_unavailable", error),
    );
    return { query: "models", version: 1, data };
  }
  async function worktree(input: WorktreeArgs) {
    const host = findHost(input.providerId);
    if (driverFor(input.providerId) !== "pi" || !host?.enabled) throw new ProviderError("not_found", "Remote Pi provider is unavailable");
    const { remote } = await client(host);
    if ((await remote.health()).workspaceVersion !== 1) throw new ProviderError("not_found", "Remote Pi workspace is unavailable");
    const current = findHost(input.providerId);
    if (stopping.signal.aborted || !current?.enabled || current.endpoint !== host.endpoint) {
      throw new ProviderError("conflict", "Remote Pi node changed");
    }
    // A retry must not dispatch the same intent to a replacement endpoint.
    const key = digestOf([input.providerId, input.requestKey]);
    const digest = digestOf({ ...input, base: input.base.toLowerCase(), endpoint: host.endpoint });
    db.query("INSERT OR IGNORE INTO worktree_requests (id, digest) VALUES (?, ?)").run(key, digest);
    const receipt = db.query<{ digest: string }, [string]>("SELECT digest FROM worktree_requests WHERE id = ?").get(key);
    if (receipt?.digest !== digest) throw new ProviderError("conflict", "Worktree request key was used with different arguments or another node");
    return remote.worktree(input);
  }
  function transcript(input: z.infer<typeof transcriptInput>) {
    const store = openTranscriptStore(input.sessionDir);
    try {
      if (input.page) return store.page(input.limit, input.cursor);
      const binding = input.runId ? live.get(input.runId) : undefined;
      const partial = binding?.partial;
      const limit = input.limit - (partial ? 1 : 0);
      const tail = limit ? store.tail(limit) : [];
      const results = new Map<string, NonNullable<ToolProgress['subagents']>>();
      for (const item of tail) {
        if (item.kind !== "result" || !item.callId) continue;
        const key = item.subagent?.batchId ?? item.callId;
        const children = results.get(key) ?? [];
        if (item.subagent) children.push(item.subagent);
        results.set(key, children);
      }
      const drafts = new Map(binding?.progress);
      const items = tail.flatMap(item => {
        if (item.kind !== "tool" || !item.callId) return [item];
        drafts.delete(item.callId);
        const finished = results.get(item.callId);
        const progress = finished ? undefined : binding?.progress?.get(item.callId);
        const subagents = finished ?? progress?.subagents;
        if (subagents?.length) return attachPiSubagents(item, subagents);
        return [{ ...item, ...(progress?.output && { output: progress.output }),
          ...(progress?.draft && !item.toolPhase && { toolPhase: progress.draft.toolPhase }) }];
      }).slice(-limit);
      if (partial && input.runId) items.push({ id: input.runId, at: new Date().toISOString(), kind: "text", text: partial, partial: true, ...(binding?.thinking ? { thinking: true } : {}) });
      for (const [callId, { draft }] of drafts) if (draft && input.runId && !results.has(callId)) {
        items.push({ ...draft, id: input.runId, kind: 'tool', callId, partial: true });
      }
      return items.slice(-input.limit);
    } finally { store.close(); }
  }
  async function settingsView() {
    const tokens = await credentials();
    const configured = list();
    const items = configured.map(host => view(host, tokens));
    const nodes = configured.map(updates.describe);
    const banners = nodes.flatMap((node, i) => !items[i].enabled ? [] : [
      { tone: node.mode === 'notify' && node.actions.some(action => action.id.startsWith('update-')) ? 'warning' : 'info', text: node.detail },
      ...node.history.map(text => ({ tone: 'info', text })),
    ]);
    return { version: 1, ...(banners.length && { banners }), sections: [{ id: "remote", title: "远端主机", fields: [{
      key: "hosts", kind: "collection", label: "主机", itemKey: "slug", itemTitleField: "name", itemSubtitleField: "endpoint", addLabel: "添加远端主机",
      fields: [
        { key: "slug", kind: "string", label: "主机标识", required: true, immutableOnEdit: true },
        { key: "name", kind: "string", label: "显示名称", placeholder: "默认使用主机标识" },
        { key: "endpoint", kind: "string", label: "服务地址", required: true, placeholder: "https://host.example" },
        { key: "enabled", kind: "boolean", label: "启用", defaultValue: true },
        { key: 'updatePolicy', kind: 'select', label: '节点更新策略', placeholder: '手动', options: [
          { value: 'manual', label: '手动' }, { value: 'notify', label: '仅在设置中提醒' }, { value: 'idle', label: '空闲时自动更新' },
        ] },
      ],
      secretBinding: { secretName, fieldFromItemKey: true, inputLabel: "Bearer Token", requiredOnCreate: true },
      rowAction: { id: "test", label: "测试连接" }, rowActions: nodes.flatMap(node => node.actions),
    }] }], values: { hosts: items.map((host, index) => {
      const probe = hostProbes.get(host.slug);
      const available = probe?.revision === revision(configured[index]) ? probe.available : undefined;
      const label = !host.enabled ? "已停用" : !host.tokenConfigured ? "缺少凭据" : available === undefined ? "待测试" : available ? "在线" : "离线";
      return { ...host, updatePolicy: nodes[index].mode, _actions: nodes[index].actions.map(item => item.id), _status: { tone: available === true ? "success" : available === false || !host.tokenConfigured ? "warning" : "info", label, detail: providerId(host) } };
    }) } };
  }
  function checkHosts(rows: unknown) {
    const next = parseHostConfiguration(rows);
    for (const run of open.all()) {
      if (next.hosts.get(run.slug)?.endpoint !== run.endpoint) throw new ProviderError("conflict", "This host has an unsettled conversation");
    }
    for (const previous of hosts.values()) {
      const host = next.hosts.get(previous.slug);
      if ((!host?.enabled || host.endpoint !== previous.endpoint) && updates.changing(previous))
        throw new ProviderError("conflict", "请先取消或完成节点更新");
    }
    return next;
  }
  function preview(input: NonNullable<ReturnType<typeof settingsInput.parse>["input"]>) {
    const next = new Map(hostRows.map(row => [row.slug, row]));
    if (input.action === "delete-item") {
      if (!next.delete(input.itemKey)) throw new ProviderError("not_found", "Host not found");
    } else {
      const previous = next.get(input.item.slug);
      const { updatePolicy, ...fields } = { ...previous, ...input.item };
      const row: HostConfig = fields;
      if (updatePolicy) row.updatePolicy = updatePolicy;
      if (row.name === "") delete row.name;
      // The settings form echoes effective defaults even when only the endpoint changed.
      if (previous) {
        if (previous.name === undefined && row.name === row.slug) delete row.name;
        if (previous.enabled === undefined && row.enabled === true) delete row.enabled;
        if (previous.updatePolicy === undefined && row.updatePolicy === "manual") delete row.updatePolicy;
      }
      next.set(row.slug, row);
    }
    return { ok: true, message: "OK", settings: { hosts: checkHosts([...next.values()]).rows } };
  }
  return {
    configure(rows: unknown) {
      const next = checkHosts(rows);
      if (db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pending_hosts'").get()) {
        const pending = db.query<{ digest: string }, []>("SELECT digest FROM pending_hosts").get();
        if (pending && pending.digest !== configurationDigest(next.hosts)) throw new ProviderError("conflict", "请先导出并应用原 Remote 主机和更新策略");
        db.exec("DROP TABLE pending_hosts");
      }
      for (const host of hosts.values()) if (next.hosts.get(host.slug)?.endpoint !== host.endpoint) {
        updates.forget(host);
        db.query("DELETE FROM codex_hosts WHERE slug=?").run(host.slug);
      }
      ({ rows: hostRows, hosts } = next);
      registrationDirty = true;
    },
    async activate() { registrationDirty = true; await change(sync); },
    resume() { for (const row of open.all()) follow(row.operationId); },
    async refresh() {
      if (registrationDirty) await change(() => sync());
      await Promise.all(list().map(host => updates.refresh(host)));
    },
    async stop() {
      previews.stop();
      stopping.abort();
      await Promise.all([mutations, updates.close(), ...following.values(), ...executingTools.values()]);
      db.close();
    },
    async handle(name: keyof typeof endpoints, raw: unknown, caller?: { kind?: string; module?: string }) {
      if (name === "worktree") {
        requireChatWorktreeCaller(caller);
        return worktree(endpoints.worktree.input.parse(raw));
      }
      if (!Object.hasOwn(endpoints, name)) throw new ProviderError("not_found", "Remote provider tool not found");
      if (name === "hosts") {
        endpoints.hosts.input.parse(raw);
        const values = await credentials();
        return list().map(host => view(host, values));
      }
      if (name === "settings") {
        const settings = settingsInput.parse(raw);
        const manager = caller?.kind === 'owner' || caller?.kind === 'module' && caller.module === 'web';
        if (settings.action === "item-action") {
          const host = hosts.get(settings.itemKey!);
          if (settings.actionId !== 'test') {
            if (!host || !host.enabled || !manager)
              throw new ProviderError('forbidden', '仅允许用户管理已启用节点');
            return { ok: true, message: await updates.act(host, settings.actionId!) };
          }
          if (host) await updates.refresh(host, false);
          const started = performance.now();
          const result = await health(host, true);
          if (host) hostProbes.set(host.slug, { revision: revision(host), available: result.available });
          if (!host || !result.available) return { ok: false, message: result.error ?? "主机不可用" };
          const latency = Math.round(performance.now() - started);
          try {
            const { remote, token } = await client(host);
            const [catalog, info] = await Promise.all([remote.models().catch(() => null), remote.piDiagnostics().catch(() => null)]);
            const details = [`连接成功（${latency} ms）`, catalog ? `当前页 ${catalog.models.length} 个模型 · 默认 ${catalog.defaultModel ?? '未确定'}` : '模型列表暂不可读'];
            if (info) details.push(`Pi ${info.version ?? '未知'} · 受限委派${info.restricted ? '可用' : '不可用（绑定 ' + info.pin + '）'}`,
              `运行时 ${info.runtime ? '已配置' : '未配置'} · 桌面 ${info.desktop ? '已配置' : '未配置'} · SSH Agent ${info.ssh ? '已配置' : '未配置'}`,
              info.missing.length ? '未找到 ' + info.missing.join(', ') : '常用工具齐全');
            return { ok: true, message: redact(details.join(' · '), [token]) };
          } catch {
            return { ok: true, message: `连接成功（${latency} ms），模型列表暂不可读` };
          }
        }
        if (settings.action === "validate") return preview(settings.input!);
        return settingsView();
      }
      if (name === "test-host") return health(hosts.get(endpoints["test-host"].input.parse(raw).slug), true);
      if (name === "health") {
        const { providerId } = endpoints.health.input.parse(raw);
        return health(findHost(providerId), false, driverFor(providerId));
      }
      if (name === "inspect") return inspect(inspectInput.parse(raw));
      if (name === "start") return start(startInput.parse(raw));
      if (name === "transcript") return transcript(transcriptInput.parse(raw));
      const injection = name === "inject" ? endpoints.inject.input.parse(raw) : undefined;
      const row = operation(injection?.operationId ?? endpoints.status.input.parse(raw).operationId);
      if (name === "status") { follow(row.operationId); return { operationId: row.operationId, outcome: row.outcome ? remoteOutcome.parse(JSON.parse(row.outcome)) : null, failure: false }; }
      if (name === "release") {
        if (row.outcome) clearToolCalls.run(row.operationId);
        if (row.outcome && row.dispatched) {
          try { await (await client(row)).remote.release(row.operationId); }
          catch (error) { log("remote_release_failed", error); }
        }
        return { released: true };
      }
      if (name === "abort") {
        if (row.outcome) {
          const outcome = remoteOutcome.parse(JSON.parse(row.outcome));
          if (outcome.stopEvidence === "provider_idle") {
            const { remote } = await client(row);
            await remote.abort(row.operationId, Boolean(row.restricted));
            const confirmed = (await remote.status(row.operationId)).outcome;
            if (!confirmed || confirmed.stopEvidence === "provider_idle") throw new ProviderError("unknown", "Idle Pi process stop is unconfirmed");
            checkpoint.run(row.seq, JSON.stringify(confirmed), row.dispatched, row.operationId);
          }
          return { requested: true };
        }
        stopRequest.run(row.operationId);
        wakeFollow(row.operationId);
        if (!row.dispatched) {
          await settleLocally(row, { outcome: "failed", sessionId: null, error: "Remote operation cancelled before dispatch" });
          return { requested: true };
        }
      }
      try {
        const { remote } = await client(row);
        const reply = injection ? await remote.inject(row.operationId, injection.message)
          : await remote.abort(row.operationId, Boolean(row.restricted));
        wakeFollow(row.operationId);
        return reply;
      } catch { throw new ProviderError("unknown", "Remote control could not be confirmed"); }
    },
  };
}
