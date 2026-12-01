import { z } from "zod";
import { agentInspectOutput, providerInspectInput, runtimeHealthSchema, runtimeStartSchema, runtimeTranscriptSchema } from "@chrona/contracts/steward";
import { operationId, remoteStatus } from "../chrona-provider-kit/src/transport/remote-protocol";
import { hostInput, hostView, slug } from "./hosts-config";

export const routed = z.strictObject({ providerId: z.string().min(1).max(64) });
export const operation = z.strictObject({ operationId });
export const startInput = runtimeStartSchema.extend({ providerId: routed.shape.providerId, callbacks: z.uuid(), operationId });
export const inspectInput = providerInspectInput.extend({ providerId: routed.shape.providerId });
export const transcriptInput = routed.extend({ sessionDir: runtimeStartSchema.shape.sessionDir,
  limit: z.number().int().min(1).max(300), runId: operationId.optional(), page: z.literal(true).optional(), cursor: z.string().min(1).max(100).optional() });
export const inject = operation.extend({ message: z.string().min(1).max(2 * 1024 * 1024) });
export const endpoints = {
  health: { input: routed, output: runtimeHealthSchema, readOnly: true },
  start: { input: startInput, output: operation },
  inspect: { input: inspectInput, output: agentInspectOutput, readOnly: true },
  status: { input: operation, output: remoteStatus, readOnly: true },
  abort: { input: operation, output: z.strictObject({ requested: z.literal(true) }) },
  inject: { input: inject, output: z.strictObject({ accepted: z.literal(true) }) },
  release: { input: operation, output: z.strictObject({ released: z.literal(true) }) },
  transcript: { input: transcriptInput, output: z.union([runtimeTranscriptSchema, z.strictObject({ items: runtimeTranscriptSchema,
    nextCursor: z.string().nullable(), gaps: z.array(z.strictObject({ reason: z.string() })) })]), readOnly: true },
  hosts: { input: z.strictObject({}), output: z.array(hostView), readOnly: true, visibility: "owner" },
  "save-host": { input: hostInput, output: hostView, visibility: "owner" },
  "remove-host": { input: z.strictObject({ slug }), output: hostView, visibility: "owner" },
  "test-host": { input: z.strictObject({ slug }), output: runtimeHealthSchema, readOnly: true, visibility: "owner" },
} as const;
