import { z } from 'zod';

export const sha = z.string().regex(/^[a-f0-9]{64}$/);
export const policy = z.enum(['manual', 'idle', 'notify']);
const intent = z.strictObject({ id: z.uuid(), from: sha, target: sha, action: z.enum(['update', 'rollback']), actor: z.enum(['owner', 'idle']) });
export type Intent = z.infer<typeof intent>;
export const command = z.union([intent, z.strictObject({ action: z.enum(['confirm', 'cancel']), id: z.uuid(), target: sha })]);
export type Command = z.infer<typeof command>;
const record = intent.extend({ at: z.string(), result: z.enum(['waiting', 'cancelled', 'verified', 'reverted', 'failed']) });
export const state = z.strictObject({ current: sha, previous: sha.optional(), pending: intent.optional(), trial: intent.optional(), history: z.array(record).max(12) });
export type State = z.infer<typeof state>;
export const report = state.extend({ protocol: z.literal(1), platform: z.string(), arch: z.string(), configuredPi: z.string().optional(), codex: z.boolean().optional(), active: z.number().int().nonnegative() });
export type Report = z.infer<typeof report>;
export function recordResult(s: State, task: Intent, result: State['history'][number]['result']) {
  s.history.unshift({ ...task, at: new Date().toISOString(), result });
  s.history.length = Math.min(s.history.length, 12);
}
