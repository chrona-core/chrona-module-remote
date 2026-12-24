import { z } from "zod";
import { worktreeArgs, worktreeResult } from "@chrona-org/provider-kit/transport/workspace";
import { agentInspectOutput, providerInspectInput, runtimeHealthSchema, runtimeStartSchema, runtimeTranscriptSchema } from "@chrona-org/provider-kit/contracts";
import { operationId, remoteStatus } from "@chrona-org/provider-kit/transport/remote-protocol";
import { policy } from './maintenance';
import { hostInput, hostView, slug } from "./hosts-config";

const routed = z.strictObject({ providerId: z.string().min(1).max(64) });
const operation = z.strictObject({ operationId });
export const startInput = runtimeStartSchema.extend({ providerId: routed.shape.providerId, callbacks: z.uuid(), operationId });
export const inspectInput = providerInspectInput.extend({ providerId: routed.shape.providerId });
export const transcriptInput = routed.extend({ sessionDir: runtimeStartSchema.shape.sessionDir,
  limit: z.number().int().min(1).max(300), runId: operationId.optional(), page: z.literal(true).optional(), cursor: z.string().min(1).max(100).optional() });
const inject = operation.extend({ message: z.string().min(1).max(2 * 1024 * 1024) });
export const settingsInput = z.strictObject({
  action: z.enum(["read", "upsert-item", "delete-item", "item-action"]).default("read"),
  collection: z.literal("hosts").optional(), item: hostInput.extend({ updatePolicy: policy.or(z.literal('')).optional() }).optional(), itemKey: slug.optional(), actionId: z.string().regex(/^(test|(update|cancel|rollback)-[0-9a-f]{64})$/).optional(),
}).refine(value => value.action === "read" || (value.collection === "hosts" &&
  (value.action === "upsert-item" ? !!value.item : !!value.itemKey && (value.action === "delete-item" || !!value.actionId))));
const settingsOutput = z.union([
  z.object({ version: z.literal(1), banners: z.array(z.object({ tone: z.enum(['warning', 'info']), text: z.string() })).optional(), sections: z.array(z.looseObject({ id: z.string(), title: z.string() })), values: z.looseObject({}) }),
  z.object({ ok: z.boolean(), message: z.string() }),
]);
const transcriptPage = z.strictObject({ items: runtimeTranscriptSchema, nextCursor: z.string().nullable(),
  gaps: z.array(z.strictObject({ reason: z.string() })) });
const hostKey = z.strictObject({ slug });
export const endpoints = {
  health: { input: routed, output: runtimeHealthSchema },
  start: { input: startInput, output: operation },
  inspect: { input: inspectInput, output: agentInspectOutput },
  worktree: { input: worktreeArgs, output: worktreeResult, visibility: "modules" },
  status: { input: operation, output: remoteStatus },
  abort: { input: operation, output: z.strictObject({ requested: z.literal(true) }) },
  inject: { input: inject, output: z.strictObject({ accepted: z.literal(true) }) },
  release: { input: operation, output: z.strictObject({ released: z.literal(true) }) },
  transcript: { input: transcriptInput, output: z.union([runtimeTranscriptSchema, transcriptPage]) },
  settings: { input: settingsInput, output: settingsOutput, visibility: "owner" },
  hosts: { input: z.strictObject({}), output: z.array(hostView), visibility: "owner" },
  "save-host": { input: hostInput, output: hostView, visibility: "owner" },
  "remove-host": { input: hostKey, output: hostView, visibility: "owner" },
  "test-host": { input: hostKey, output: runtimeHealthSchema, visibility: "owner" },
} as const;
