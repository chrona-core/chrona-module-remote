import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { recordResult, sha, state, type State } from './maintenance';

export const checksum = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
export const release = (root: string, hash: string) => join(root, 'releases', sha.parse(hash), 'daemon.js');
export const load = (root: string) => state.parse(JSON.parse(readFileSync(join(root, 'deployment.json'), 'utf8')));
function atomic(path: string, bytes: string | Uint8Array) {
  const temp = `${path}.${randomUUID()}`;
  const fd = openSync(temp, 'wx', 0o600);
  try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temp, path);
}
export function save(root: string, value: State) {
  atomic(join(root, 'deployment.json'), JSON.stringify(state.parse(value)));
}
export function stage(root: string, target: string, bytes: Uint8Array) {
  if (checksum(bytes) !== target) throw Error('Daemon digest mismatch');
  mkdirSync(join(root, 'releases', target), { recursive: true, mode: 0o700 });
  atomic(release(root, target), bytes);
}
export function revert(root: string, s: State) {
  if (!s.trial) return;
  recordResult(s, s.trial, 'reverted');
  delete s.trial;
  save(root, s);
}

// Only the launcher starts a new process. The child owns the journal while alive.
export async function supervise(root: string, args: string[], timeout = 120_000) {
  const lock = new Database(join(root, 'launcher.sqlite'), { create: true });
  try {
    lock.exec('BEGIN EXCLUSIVE');
    await run(root, args, timeout);
  } finally { lock.close(); }
}

async function run(root: string, args: string[], timeout: number) {
  if (!existsSync(join(root, 'deployment.json'))) {
    const bytes = readFileSync(join(root, 'daemon.js'));
    const current = checksum(bytes);
    stage(root, current, bytes);
    save(root, { current, history: [] });
  }
  let s = load(root);
  revert(root, s);
  let stopping = false;
  let child: ReturnType<typeof Bun.spawn> | undefined;
  const stop = () => { stopping = true; child?.kill('SIGTERM'); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  try {
    for (;;) {
      const hash = s.trial?.target ?? s.current;
      const file = release(root, hash);
      let status: number;
      try {
        if (checksum(readFileSync(file)) !== hash) throw Error('Invalid daemon artifact');
        child = Bun.spawn([process.execPath, file, ...args], { env: { ...process.env, CHRONA_MANAGED_ROOT: root },
          stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' });
        const deadline = s.trial && setTimeout(() => {
          if (load(root).trial?.id === s.trial?.id) child?.kill('SIGKILL');
        }, timeout);
        try { status = await child.exited; } finally { clearTimeout(deadline); child = undefined; }
      } catch (error) {
        if (!s.trial) throw error;
        status = 1;
      }
      s = load(root);
      if (stopping) return;
      if (s.trial) { revert(root, s); continue; }
      if (status !== 75 || !s.pending) throw Error(`Daemon exited (${status})`);
      s.trial = s.pending;
      delete s.pending;
      save(root, s);
    }
  } finally {
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
  }
}
