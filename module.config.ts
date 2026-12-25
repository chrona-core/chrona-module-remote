import { defineModule } from "chrona";
import { z } from "zod";
import { daemon } from "./daemon-release.ts";

const host = z.strictObject({
  slug: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/),
  name: z.string().optional(),
  endpoint: z.url({ protocol: /^https?$/ }).meta({ pattern: /^https?:\/\/[^@/?#\s\\]+(?:\/[^?#\s\\]*)?$/.source }),
  enabled: z.boolean().default(true),
  updatePolicy: z.enum(["manual", "idle", "notify"]).default("manual"),
});

const transcriptItems = z.array(z.union([
  z.strictObject({
    id: z.string().optional(),
    messageId: z.string().optional(),
    at: z.string(),
    kind: z.literal("text"),
    text: z.string(),
    thinking: z.literal(true).optional(),
    partial: z.literal(true).optional(),
  }),
  z.strictObject({ id: z.string().optional(), at: z.string(), kind: z.literal("user"), inputDigest: z.string() }),
  z.strictObject({
    id: z.string().optional(),
    messageId: z.string().optional(),
    at: z.string(),
    kind: z.literal("tool"),
    callId: z.string().optional(),
    tool: z.string(),
    args: z.string(),
    partial: z.literal(true).optional(),
    argumentChars: z.int().optional(),
    toolPhase: z.enum(["generating", "ready", "executing", "interrupted"]).optional(),
    output: z.string().optional(),
    subagent: z.looseObject({ version: z.literal(1) }).optional(),
  }),
  z.strictObject({
    id: z.string().optional(),
    at: z.string(),
    kind: z.literal("result"),
    callId: z.string().optional(),
    tool: z.string(),
    text: z.string(),
    error: z.boolean(),
    batchDetails: z.strictObject({
      items: z.array(z.strictObject({
          index: z.int(),
          toolName: z.enum(["read", "grep", "find", "ls", "bash"]),
          isError: z.boolean(),
          resultText: z.string(),
          truncated: z.boolean(),
        })),
      total: z.int(),
      succeeded: z.int(),
      failed: z.int(),
    }).optional(),
    subagent: z.looseObject({ version: z.literal(1) }).optional(),
  }),
]));

export default defineModule({
  name: "remote",
  version: "0.1.0",
  description: "Remote Pi and Codex providers for Chrona Chat",

  provides: { provider: "1.0.0" },

  dependencies: { "kernel.agent": { version: "^1.2.0" } },

  runtime: { keepAlive: true, register: true },

  permissions: {
    effects: ["network"],
    uses: [
      "agent.register",
      "agent.prune",
      "runtime-callback.event",
      "runtime-callback.before-agent-start",
      "tool-delegation.invoke",
      "secrets.get",
    ],
  },

  data: { schema: 2, migrate: "migrate.ts", storage: { provider: { kind: "tree", area: "data" } } },

  settings: {
    hosts: { title: "Remote hosts", schema: z.array(host).max(50).default([]), itemKey: "slug", apply: "reload" },
  },

  secrets: { remote_provider_tokens: {} },

  tools: {
    health: {
      contract: "provider",
      description: "health",
      visibility: ["kernel"],
      readOnly: true,
      input: z.strictObject({ providerId: z.string() }),
    },
    start: {
      contract: "provider",
      description: "start",
      visibility: ["kernel"],
      input: z.strictObject({
        operationId: z.string(),
        runId: z.string(),
        token: z.string().optional(),
        lane: z.enum(["foreground", "background"]),
        cwd: z.string(),
        sessionDir: z.string(),
        sessionId: z.union([z.string(), z.null()]),
        prompt: z.string(),
        systemPrompt: z.string(),
        resources: z.enum(["configured", "minimal"]),
        deadline: z.union([z.string(), z.null()]),
        model: z.string().optional(),
        images: z.array(z.strictObject({ mime: z.string(), base64: z.string() })).optional(),
        extraTools: z.array(z.string()).optional(),
        searchTools: z.boolean().optional(),
        tools: z.array(z.strictObject({
            name: z.string(),
            description: z.string(),
            parameters: z.looseObject({}),
            reference: z.string(),
            direct: z.boolean().optional(),
            minimumWaitSeconds: z.number().optional(),
            namespace: z.strictObject({ name: z.string(), description: z.string() }).optional(),
          })).optional(),
        hostPaths: z.array(z.string()).optional(),
        providerOptions: z.looseObject({}).optional(),
        configurationRevision: z.string().optional(),
        callbacks: z.string(),
        providerId: z.string(),
      }),
    },
    inspect: {
      contract: "provider",
      description: "inspect",
      visibility: ["kernel"],
      readOnly: true,
      input: z.strictObject({
        query: z.string(),
        version: z.number(),
        args: z.looseObject({}).optional(),
        operationId: z.string().optional(),
        configurationRevision: z.string().optional(),
        providerId: z.string(),
      }),
    },
    worktree: {
      contract: "provider",
      description: "Create a detached worktree at the confirmed HEAD on the selected Pi node. Chat only.",
      visibility: ["modules"],
      idempotent: true,
      agent: "never",
      input: z.strictObject({ providerId: z.string(), path: z.string(), base: z.string(), requestKey: z.string() }),
      output: z.strictObject({ path: z.string(), base: z.string() }),
    },
    status: {
      contract: "provider",
      description: "status",
      visibility: ["kernel"],
      readOnly: true,
    },
    abort: {
      contract: "provider",
      description: "abort",
      visibility: ["kernel"],
    },
    inject: {
      contract: "provider",
      description: "inject",
      visibility: ["kernel"],
      input: z.strictObject({ operationId: z.string(), message: z.string() }),
    },
    release: {
      contract: "provider",
      description: "release",
      visibility: ["kernel"],
    },
    transcript: {
      contract: "provider",
      description: "transcript",
      visibility: ["kernel"],
      readOnly: true,
      input: z.strictObject({
        providerId: z.string(),
        sessionDir: z.string(),
        limit: z.number(),
        runId: z.string().optional(),
        page: z.boolean().optional(),
        cursor: z.string().optional(),
      }),
      output: z.union([
        transcriptItems,
        z.strictObject({
          items: transcriptItems,
          nextCursor: z.string().nullable(),
          gaps: z.array(z.strictObject({ reason: z.string() })),
        }),
      ]),
    },
    settings: {
      description: "Read or validate Remote host configuration and test connectivity.",
      agent: "never",
      input: z.strictObject({
        action: z.enum(["read", "validate", "item-action"]).optional(),
        collection: z.string().optional(),
        input: z.looseObject({}).optional(),
        itemKey: z.string().optional(),
        actionId: z.string().optional(),
      }),
      output: z.union([
        z.strictObject({
          version: z.literal(1),
          banners: z.array(z.strictObject({ tone: z.enum(["warning", "info"]), text: z.string() })).optional(),
          sections: z.array(z.looseObject({ id: z.string(), title: z.string() })),
          values: z.looseObject({}),
        }),
        z.strictObject({ ok: z.boolean(), message: z.string(), settings: z.looseObject({}).optional() }),
      ]),
    },
    hosts: {
      agent: "explicit",
      description: "List configured remote Pi hosts and their credential status.",
      readOnly: true,
      input: z.strictObject({}),
      output: z.array(z.strictObject({
          slug: z.string(),
          name: z.string(),
          endpoint: z.string(),
          enabled: z.boolean(),
          tokenConfigured: z.boolean(),
        })),
    },
    "test-host": {
      agent: "explicit",
      description: "Check connectivity and Pi runtime health for a remote host.",
      readOnly: true,
      input: z.strictObject({ slug: z.string() }),
      output: z.strictObject({
        name: z.string(),
        supportsRunModel: z.boolean(),
        complete: z.boolean(),
        available: z.boolean(),
        sandboxed: z.boolean(),
        error: z.string().nullable(),
      }),
    },
  },

  build: {
    scripts: {
      "index.ts": "runtime.ts",
      "launcher.js": "launcher-cli.ts",
      "prepare-launcher.ts": "prepare-launcher.ts",
    },
    assets: [
      daemon,
      "LICENSE",
      "THIRD-PARTY-NOTICES.txt",
    ],
    tests: ["material-test.ts"],
  },

  metadata: {
    schema: 1,
    title: "Remote",
    titleZh: "远程执行",
    description: "通过远程 Chrona Provider daemon 使用 Pi 或 Codex。",
    descriptionEn: "Use Pi or Codex through a remote Chrona provider daemon.",
    category: "Providers",
    categoryZh: "执行提供方",
    icon: "server"
  },
});
