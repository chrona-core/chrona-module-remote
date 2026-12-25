import { expect, test } from "bun:test";
import { endpoints } from "./schema";

const providerId = "remote-fixture-pi";
const operationId = "run_1";
const sessionDir = "/local/fixture";
const host = { slug: "fixture", name: "Fixture", endpoint: "http://127.0.0.1:1234", enabled: true };
const start = {
  providerId, operationId, sessionDir, runId: "run-1", lane: "foreground", cwd: "/local/cwd", sessionId: null,
  prompt: "fixture", systemPrompt: "fixture", resources: "configured", deadline: null,
  callbacks: "95825701-ad9b-4d53-a3e2-d19afc6e4b3e",
};

const validInputs = {
  health: { providerId }, start, inspect: { providerId, query: "models", version: 1 },
  worktree: { providerId, path: "/workspace", base: "a".repeat(40), requestKey: "request" },
  status: { operationId }, abort: { operationId }, inject: { operationId, message: "steer" }, release: { operationId },
  transcript: { providerId, sessionDir, runId: operationId, limit: 1, page: true, cursor: "1" },
  settings: {}, hosts: {}, "test-host": { slug: host.slug },
} satisfies Record<keyof typeof endpoints, Record<string, unknown>>;

test("schema accepts valid endpoint inputs, supplies defaults and rejects unexpected fields", () => {
  for (const name of Object.keys(validInputs) as (keyof typeof endpoints)[]) {
    const input = validInputs[name], schema = endpoints[name].input;
    const defaults = name === "settings" ? { action: "read" } : name === "inspect" ? { args: {} } : {};
    expect<unknown>(schema.parse(input)).toEqual({ ...input, ...defaults });
    expect(schema.safeParse({ ...input, unexpected: true }).success).toBe(false);
  }
});

test("schema validates settings action fields and the immutable host key format", () => {
  const input = endpoints.settings.input;
  const collection = "hosts";
  for (const payload of [
    { action: "validate", input: { action: "upsert-item", collection, item: host } },
    { action: "validate", input: { action: "delete-item", collection, itemKey: host.slug } },
    { action: "item-action", collection, itemKey: host.slug, actionId: "test" },
  ] as const) expect(input.parse(payload)).toEqual(payload);
  for (const payload of [
    { action: "upsert-item", collection }, { action: "upsert-item", item: host },
    { action: "validate", input: { action: "upsert-item", collection, item: { ...host, enabled: null } } },
    { action: "validate", input: { action: "upsert-item", collection, item: { slug: host.slug } } },
    { action: "delete-item", collection }, { action: "delete-item", collection, itemKey: "not-a-slug" },
    { action: "item-action", collection, itemKey: host.slug },
    { action: "item-action", collection, itemKey: host.slug, actionId: "restart" },
    { action: "delete-item", collection: "other", itemKey: host.slug },
  ]) expect(input.safeParse(payload).success).toBe(false);
});

test("schema enforces routed IDs, start callback identity and transcript and inject bounds", () => {
  const maxId = "a".repeat(128);
  expect(endpoints.health.input.parse({ providerId: "a".repeat(64) }).providerId).toHaveLength(64);
  expect(endpoints.health.input.safeParse({ providerId: "a".repeat(65) }).success).toBe(false);
  for (const name of ["start", "status", "abort", "inject", "release"] as const) {
    const { input } = endpoints[name];
    expect(input.safeParse({ ...validInputs[name], operationId: maxId }).success).toBe(true);
    for (const invalid of ["", "a/b", `${maxId}a`]) {
      expect(input.safeParse({ ...validInputs[name], operationId: invalid }).success).toBe(false);
    }
  }
  for (const callbacks of [undefined, "not-a-uuid"]) {
    expect(endpoints.start.input.safeParse({ ...start, callbacks }).success).toBe(false);
  }
  expect(endpoints.start.input.safeParse({ ...start, deadline: "tomorrow" }).success).toBe(false);
  const transcript = { providerId, sessionDir, limit: 300, page: true, cursor: "a".repeat(100) } as const;
  expect(endpoints.transcript.input.parse(transcript)).toEqual(transcript);
  for (const patch of [{ limit: 0 }, { limit: 301 }, { limit: 1.5 }, { page: false }, { cursor: "" }, { cursor: "a".repeat(101) }, { runId: "x/y" }]) {
    expect(endpoints.transcript.input.safeParse({ ...transcript, ...patch }).success).toBe(false);
  }
  const maxMessage = "a".repeat(2 * 1024 * 1024);
  expect(endpoints.inject.input.safeParse({ operationId, message: maxMessage }).success).toBe(true);
  for (const message of ["", `${maxMessage}a`]) {
    expect(endpoints.inject.input.safeParse({ operationId, message }).success).toBe(false);
  }
});
