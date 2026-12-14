import { Database } from 'bun:sqlite';
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checksum, load, release, save, stage } from './launcher';
import { command, recordResult, type Command, type State } from './maintenance';

const authHash = (s: string) => createHash('sha256').update(s).digest();
const official = 'https://raw.githubusercontent.com/chrona-core/chrona-module-remote/main/daemon.js';
async function download() {
  const response = await fetch(official, { redirect: 'error', signal: AbortSignal.timeout(30_000) });
  if (!response.ok || !response.body) throw Error('Release not available');
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const data of response.body) {
    size += data.length;
    if (size > 8 * 1024 * 1024) throw Error('Release exceeds size limit');
    chunks.push(data);
  }
  return Buffer.concat(chunks);
}

export function operationCount(state: string, codex: boolean) {
  // Count persisted claims as well as launched turns. Unknown outcomes never count as idle.
  const journals = (codex ? ['operations.sqlite', 'codex-operations.sqlite'] : ['operations.sqlite'])
    .map(name => new Database(join(state, name), { readonly: true }));
  const pending = journals.map(db => db.query<{ n: number }, []>('SELECT count(*) AS n FROM operations WHERE outcome IS NULL'));
  return () => pending.reduce((n, query) => n + query.get()!.n, 0);
}

export function managedDaemon(root: string, token: string, active: () => number,
  handle: (request: Request) => Promise<Response>, shutdown: () => Promise<void>, getRelease = download, info?: { configuredPi: string; codex: boolean }) {
  const expected = authHash(`Bearer ${token}`);
  let s = load(root);
  let busy = 0, switching = false, preparing = false;
  function persist(next: State) { save(root, next); s = next; }
  function drain() {
    if (!s.pending || switching || busy) return;
    try { if (active()) return; } catch { return; }
    switching = true;
    void shutdown().catch(() => { console.error('Daemon shutdown incomplete'); process.exit(1); });
  }
  async function apply(input: Command) {
    if (switching || preparing) return false;
    const next = structuredClone(s);
    if (input.action === 'confirm') {
      if (!next.trial || next.trial.id !== input.id || next.trial.target !== input.target) return false;
      next.previous = next.current;
      next.current = input.target;
      recordResult(next, next.trial, 'verified');
      delete next.trial;
    } else if (input.action === 'cancel') {
      if (!next.pending || next.pending.id !== input.id || next.pending.target !== input.target) return false;
      recordResult(next, next.pending, 'cancelled');
      delete next.pending;
    } else if ('from' in input) {
      const prior = next.history.find(row => row.id === input.id);
      if (prior) return prior.target === input.target && prior.from === input.from && prior.action === input.action;
      if (next.trial || next.pending || input.from !== next.current || input.target === input.from) return false;
      preparing = true;
      try {
        if (input.action === 'rollback') {
          if (input.target !== next.previous || checksum(readFileSync(release(root, input.target))) !== input.target) throw Error('Rollback unavailable');
        } else stage(root, input.target, await getRelease());
      } catch {
        recordResult(next, input, 'failed');
        persist(next);
        return false;
      } finally { preparing = false; }
      next.pending = input;
      recordResult(next, input, 'waiting');
    }
    persist(next);
    return true;
  }
  return {
    drain,
    async fetch(request: Request) {
      const path = new URL(request.url).pathname;
      if (path === '/v1/maintenance') {
        if (!timingSafeEqual(expected, authHash(request.headers.get('authorization') ?? ''))) return new Response(null, { status: 401 });
        if (request.method === 'POST') {
          if (Number(request.headers.get('content-length')) > 2048) return new Response(null, { status: 413 });
          const body = command.safeParse(await request.json().catch(() => null));
          if (!body.success) return new Response(null, { status: 400 });
          if (!await apply(body.data)) return new Response(null, { status: 409 });
        } else if (request.method !== 'GET') return new Response(null, { status: 405 });
        return Response.json({ protocol: 1, platform: process.platform, arch: process.arch, ...info, active: active(), ...s }, { headers: { 'Cache-Control': 'no-store' } });
      }
      if (switching || (s.pending || s.trial) && (/\/operations\/start(?:-restricted)?\/?$/.test(path) || path.endsWith('/worktree')))
        return Response.json({ error: 'Node draining' }, { status: 409 });
      busy++;
      try { return await handle(request); } finally { busy--; }
    },
  };
}
