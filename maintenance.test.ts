import { test, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtemp, mkdir, readFile, writeFile, rm, copyFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { managedDaemon, operationCount } from './daemon-maintenance';
import { checksum, load, release, save, stage } from './launcher';
import { endpoints } from './schema';
import { prepareLauncher } from './prepare-launcher';
import { createRemoteApplication } from './application';
import { createUpdates, target } from './updates';
import { type Intent } from './maintenance';

const token = 'isolated-maintenance-fixture';
const host: import('./hosts-config').Host = { slug: 'test', name: 'Test', endpoint: 'http://127.0.0.1', enabled: true };
const material = join(import.meta.dir, '../release/remote');
const previous = Buffer.from('test release');
const from = checksum(previous);
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'chrona-maintenance-'));
  const db = new Database(':memory:');
  const candidate = await readFile(join(material, 'daemon.js'));
  expect(checksum(candidate)).toBe(target);
  stage(root, from, previous);
  save(root, { current: from, history: [] });
  const intent: Intent = { action: 'update', id: crypto.randomUUID(), from, target, actor: 'owner' };
  return { root, db, candidate, intent, async [Symbol.asyncDispose]() { db.close(); await rm(root, { recursive: true, force: true }); } };
}
const request = (body?: unknown, credential = token) => new Request(host.endpoint + '/v1/maintenance', {
  method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${credential}` }, body: body && JSON.stringify(body) as string,
});

test('[REMOTE-021] verified releases only, cancellation and drain across both operation journals', async () => {
  await using f = await fixture();
  const journals = ['operations.sqlite', 'codex-operations.sqlite'].map(name => new Database(join(f.root, name), { create: true }));
  for (const db of journals) db.exec('CREATE TABLE operations(outcome TEXT); INSERT INTO operations VALUES(NULL)');
  const count = operationCount(f.root, true);
  const hold = Promise.withResolvers<Response>();
  let downloads = 0, exits = 0;
  const node = managedDaemon(f.root, token, count, () => hold.promise, async () => { exits++; }, async () => { downloads++; return f.candidate; });
  expect((await node.fetch(request(f.intent, 'invalid'))).status).toBe(401);
  expect((await node.fetch(request({ ...f.intent, url: 'http://example.invalid/' }))).status).toBe(400);
  expect(downloads).toBe(0);
  expect((await node.fetch(request({ ...f.intent, id: crypto.randomUUID(), target: 'b'.repeat(64) }))).status).toBe(409);
  expect(load(f.root).history[0].result).toBe('failed');
  const flight = node.fetch(new Request(host.endpoint + '/v1/operations/start', { method: 'POST' }));
  expect((await node.fetch(request(f.intent))).ok).toBe(true);
  expect((await node.fetch(request(f.intent))).ok).toBe(true);
  expect(downloads).toBe(2);
  expect((await node.fetch(request({ action: 'cancel', id: f.intent.id, target }))).ok).toBe(true);
  expect(load(f.root).pending).toBeUndefined();
  expect((await node.fetch(request({ ...f.intent, id: crypto.randomUUID() }))).ok).toBe(true);
  for (const path of ['/v1/operations/start', '/codex/v1/operations/start', '/v1/operations/start-restricted']) {
    expect((await node.fetch(new Request(host.endpoint + path, { method: 'POST' }))).status).toBe(409);
  }
  for (const db of journals) { node.drain(); expect(exits).toBe(0); db.exec("UPDATE operations SET outcome='{}'"); db.close(); }
  node.drain(); expect(exits).toBe(0);
  hold.resolve(new Response()); await flight;
  node.drain(); node.drain(); expect(exits).toBe(1);
  expect(await readFile(release(f.root, target))).toEqual(f.candidate);
});

test('[REMOTE-022] policy survives restart, receipt loss is reconciled, registration gates acceptance and rollback stays pinned', async () => {
  await using f = await fixture();
  let healthy = false, launches = 0, lost = true;
  const daemon = () => managedDaemon(f.root, token, () => 0, async () => new Response(), async () => {}, async () => { launches++; return f.candidate; });
  let node = daemon();
  const transport = async (url: string, init: RequestInit) => {
    const response = await node.fetch(new Request(url, init));
    if (lost && init.method === 'POST') { lost = false; throw Error('lost receipt'); }
    return response;
  };
  const open = () => createUpdates(f.db, transport as typeof fetch, async () => token, async () => { if (!healthy) throw Error('not registered'); }, () => true, new AbortController().signal);
  let app = open();
  host.updatePolicy = 'notify'; await app.refresh(host); expect(launches).toBe(0);
  host.updatePolicy = 'idle'; await app.refresh(host); expect(launches).toBe(1);
  app = open(); await app.refresh(host);
  expect(app.describe(host).mode).toBe('idle'); expect(launches).toBe(1);
  const s = load(f.root); s.trial = s.pending; delete s.pending; save(f.root, s); node = daemon();
  await app.refresh(host); expect(load(f.root).trial).toBeDefined();
  healthy = true; await app.refresh(host); expect(load(f.root).current).toBe(target);
  const rollback = app.describe(host).actions.find(a => a.id.startsWith('rollback-'))!;
  await app.act(host, rollback.id); await app.close();
  const next = load(f.root); expect(next.pending?.target).toBe(from);
  next.trial = next.pending; delete next.pending; save(f.root, next); node = daemon();
  await app.refresh(host); await app.refresh(host);
  expect(load(f.root).current).toBe(from); expect(launches).toBe(1);
  await expect(app.act(host, rollback.id)).rejects.toThrow();
});

test('[REMOTE-022] legacy nodes get no update request and failed verification prevents automatic retry', async () => {
  await using f = await fixture();
  let legacy = true, incompatible = true, attempts = 0;
  const node = managedDaemon(f.root, token, () => 0, async () => new Response(), async () => {}, async () => {
    attempts++;
    return previous;
  });
  const transport = async (url: string, init: RequestInit) => {
    if (legacy) {
      expect(init.method).toBe('GET');
      return new Response(null, { status: 404 });
    }
    const response = await node.fetch(new Request(url, init));
    if (incompatible) return Response.json({ ...await response.json() as object, arch: 'unsupported' });
    return response;
  };
  const app = createUpdates(f.db, transport as typeof fetch, async () => token, async () => {}, () => true, new AbortController().signal);
  host.updatePolicy = 'idle';
  await app.refresh(host);
  expect(app.describe(host).detail).toContain('迁移');
  expect(app.describe(host).actions).toHaveLength(0);
  legacy = false;
  await app.refresh(host);
  expect(app.describe(host).detail).toContain('平台不匹配');
  expect(app.describe(host).actions).toHaveLength(0);
  incompatible = false;
  await app.refresh(host);
  await app.refresh(host);
  await app.refresh(host);
  expect(app.describe(host).detail).toContain('自动更新已暂停');
  expect(app.describe(host).actions[0].label).toBe('立即更新');
  expect(attempts).toBe(1);
  expect(load(f.root).current).toBe(from);
});

test('[REMOTE-023] one-time migration preserves launch arguments and refuses to replace an existing installation', async () => {
  await using f = await fixture();
  const override = join(f.root, 'old.conf');
  const dest = join(f.root, 'managed');
  const args = '--workspace /work --pi /bin/pi --listen 127.0.0.1:7821';
  const config = '[Service]\nExecStart=\nExecStart=/usr/bin/bun /old/releases/abc/daemon.js ' + args + '\n';
  await writeFile(override, config);
  await prepareLauncher(material, dest, override);
  expect(await readFile(join(dest, 'zz-managed.conf'), 'utf8')).toBe(config.replace('/old/releases/abc/daemon.js', dest + '/launcher.js'));
  expect(await readFile(override, 'utf8')).toBe(config);
  await expect(prepareLauncher(material, dest, override)).rejects.toThrow();
});

test('[REMOTE-023] real launcher switches, registers and reopens admission through Remote settings', async () => {
  await using f = await fixture();
  await copyFile(join(material, 'launcher.js'), join(f.root, 'launcher.js'));
  const other = Buffer.concat([f.candidate, Buffer.from('\n')]);
  const old = checksum(other);
  stage(f.root, target, f.candidate); stage(f.root, old, other);
  save(f.root, { current: target, previous: old, history: [] });
  const pi = join(f.root, 'fake-pi');
  await writeFile(pi, '#!/bin/sh\necho 0.85.0\n', { mode: 0o700 });
  const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
  const endpoint = probe.url.origin; await probe.stop(true);
  const profile = join(f.root, 'profile'); await mkdir(profile);
  const proc = Bun.spawn([process.execPath, join(f.root, 'launcher.js'), '--listen', new URL(endpoint).host, '--workspace', join(f.root, 'work'),
    '--pi', pi, '--pi-profile', profile, '--pi-version', '0.85.0'], { stdout: 'pipe', stderr: 'inherit',
    env: { HOME: f.root, PATH: process.env.PATH, CHRONA_REMOTE_TOKEN: token } });
  const reader = proc.stdout.getReader();
  let registered = 0;
  const app = createRemoteApplication(join(f.root, 'app'), async name => {
    if (name === 'agent.prune') return {};
    if (name === 'agent.register') { registered++; return {}; }
    if (name === 'secrets.get') return { value: { test: token } };
    throw Error('Unexpected call');
  });
  const owner = { kind: 'module', module: 'web' };
  const settings = async (args: object = {}) => app.handle('settings', args, owner) as Promise<any>;
  try {
    expect((await reader.read()).done).toBe(false);
    app.configure([{ slug: 'test', endpoint }]);
    await app.activate();
    await app.refresh();
    const view = await settings();
    expect(endpoints.settings.output.parse(view)).toMatchObject({ banners: [{ text: expect.stringContaining('Pi 配置 0.85.0') }] });
    const actionId = view.values.hosts[0]._actions[0];
    expect(actionId).toStartWith('rollback-');
    const args = { action: 'item-action', collection: 'hosts', itemKey: 'test', actionId };
    await expect(app.handle('settings', args, { kind: 'module', module: 'other' })).rejects.toThrow();
    expect((await settings(args)).ok).toBe(true);
    await expect(settings({ action: 'validate', input: { action: 'upsert-item', collection: 'hosts',
      item: { slug: 'test', endpoint, enabled: false } } })).rejects.toMatchObject({ code: 'conflict' });
    expect((await reader.read()).done).toBe(false);
    expect(load(f.root).trial?.target).toBe(old);
    const blocked = await fetch(endpoint + '/v1/operations/start', { method: 'POST', headers: { Authorization: 'Bearer ' + token } });
    expect(blocked.status).toBe(409);
    const before = registered;
    await app.refresh();
    expect(registered).toBeGreaterThan(before);
    expect(load(f.root).current).toBe(old);
    expect(load(f.root).trial).toBeUndefined();
    expect((await settings()).values.hosts[0]._actions[0]).toStartWith('update-');
    await expect(settings(args)).rejects.toThrow();
  } finally { await app.stop(); proc.kill(); await proc.exited; }
}, 15000);

test('[REMOTE-023] built launcher recovers an interrupted trial and a candidate that exits before approval', async () => {
  await using f = await fixture();
  await copyFile(join(material, 'launcher.js'), join(f.root, 'launcher.js'));
  const original = Buffer.from(`console.log('original'); process.exit(1)`);
  const old = checksum(original);
  stage(f.root, old, original);
  const task = { ...f.intent, from: old };
  save(f.root, { current: old, trial: task, history: [] });
  function launch() {
    return Bun.spawn([process.execPath, join(f.root, 'launcher.js')], { env: { PATH: process.env.PATH, HOME: f.root }, stdout: 'pipe', stderr: 'ignore' });
  }
  const restarted = launch();
  expect(await restarted.exited).toBe(1);
  expect(await new Response(restarted.stdout).text()).toContain('original');
  expect(load(f.root).history[0].result).toBe('reverted');
  const switched = Buffer.from(`import {existsSync, writeFileSync} from 'node:fs'; const marker=process.env.HOME+'/once'; if (!existsSync(marker)) {writeFileSync(marker,'');process.exit(75)} console.log('recovered'); process.exit(1)`);
  const current = checksum(switched);
  stage(f.root, current, switched);
  const broken = Buffer.from('process.exit(2)');
  stage(f.root, checksum(broken), broken);
  save(f.root, { current, pending: { ...task, from: current, target: checksum(broken) }, history: [] });
  const failure = launch();
  await failure.exited;
  expect(await new Response(failure.stdout).text()).toContain('recovered');
  expect(load(f.root)).toMatchObject({ current, history: [{ result: 'reverted' }] });
});
