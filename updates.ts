import type { Database } from 'bun:sqlite';
import { digestOf, ProviderError } from '@chrona-org/provider-kit/shell/operations';
import { command, policy, report, sha, type Command, type Report } from './maintenance';
import { revision, type Host } from './hosts-config';
import { daemon as release, platform, arch } from './daemon-release';

export const target = sha.parse(release.sha256);
const compatible = (node: Report) => node.platform === platform && node.arch === arch;
const short = (hash: string) => hash.slice(0, 12);
const labels = { waiting: '等待空闲', cancelled: '已取消', verified: '已核验', reverted: '验证失败，已恢复', failed: '准备失败，请检查官方版本、网络或磁盘' };
type Row = { policy: string; request: string | null; blocked: string | null };
const key = (host: Host) => digestOf([host.slug, host.endpoint]);

export function createUpdates(db: Database, transport: typeof fetch, getToken: (host: Host) => Promise<string>,
  register: (host: Host) => Promise<void>, current: (host: Host) => boolean, signal: AbortSignal) {
  db.exec("CREATE TABLE IF NOT EXISTS node_updates (host TEXT PRIMARY KEY, policy TEXT NOT NULL DEFAULT 'manual', request TEXT, blocked TEXT)");
  const read = (host: Host) => db.query<Row, [string]>('SELECT policy,request,blocked FROM node_updates WHERE host=?').get(key(host));
  const status = new Map<string, Report | string>();
  const switching = new Set<string>();
  const sent = new Set<string>();
  const running = new Map<string, Promise<void>>();
  function setPolicy(host: Host, value: string) {
    db.query('INSERT INTO node_updates(host,policy) VALUES(?,?) ON CONFLICT(host) DO UPDATE SET policy=excluded.policy').run(key(host), policy.parse(value));
  }
  function remember(host: Host, request: Command | null, blocked: string | null) {
    db.query('INSERT INTO node_updates(host,request,blocked) VALUES(?,?,?) ON CONFLICT(host) DO UPDATE SET request=excluded.request,blocked=excluded.blocked')
      .run(key(host), request && JSON.stringify(request), blocked);
  }
  async function exchange(host: Host, body?: Command) {
    const token = await getToken(host);
    if (!current(host)) throw Error('Host changed');
    const response = await transport(`${host.endpoint}/v1/maintenance`, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(body ? 35000 : 4000)]),
      headers: { Authorization: `Bearer ${token}`, ...(body && { 'Content-Type': 'application/json' }) }, body: body && JSON.stringify(body),
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 404) throw new ProviderError('not_found', '需要首次迁移启动器');
      if (response.status === 409) throw new ProviderError('conflict', '节点状态已改变或制品校验失败');
      throw Error('Maintenance unavailable');
    }
    const value = report.parse(await response.json());
    if (!current(host)) throw Error('Host changed');
    status.set(key(host), value);
    return value;
  }
  async function reconcile(host: Host, automatic: boolean) {
    const before = status.get(key(host));
    let node = await exchange(host);
    if (node.pending || node.trial) switching.add(key(host)); else switching.delete(key(host));
    const row = read(host);
    let task = row?.request ? command.parse(JSON.parse(row.request)) : undefined;
    if (!task && automatic && compatible(node) && row?.policy === 'idle' && row.blocked !== target && !node.pending && !node.trial && node.current !== target) {
      task = { id: crypto.randomUUID(), action: 'update', from: node.current, target, actor: 'idle' };
      remember(host, task, null);
    }
    if (task && 'from' in task) {
      if (node.trial?.id === task.id && node.trial.target === task.target && node.trial.from === task.from) {
        await register(host);
        node = await exchange(host, { id: task.id, action: 'confirm', target: task.target });
      }
      const receipt = node.history.find(item => item.id === task!.id && item.target === task!.target);
      if (receipt && receipt.result !== 'waiting') {
        if (receipt.result === 'reverted') await register(host);
        switching.delete(key(host));
        remember(host, null, receipt.result === 'verified' && task.action === 'update' ? null : target);
      } else if (!receipt && !node.trial && !node.pending) {
        if (node.current !== task.from || task.action === 'update' && (task.target !== target || !compatible(node))) { remember(host, null, target); return; }
        sent.add(key(host));
        try {
          const started = await exchange(host, task);
          if (started.pending || started.trial) switching.add(key(host));
        } finally { sent.delete(key(host)); }
      }
    } else if (before && typeof before !== 'string' && node.current !== before.current && !node.trial) await register(host);
  }
  function refresh(host: Host, automatic = true) {
    const id = key(host);
    if (!host.enabled || host.removed || signal.aborted) return Promise.resolve();
    const prior = running.get(id);
    if (prior) return prior;
    const task = reconcile(host, automatic).catch(error => {
      if (signal.aborted) return;
      status.set(id, error instanceof ProviderError ? error.message : '维护连接暂不可用');
    }).finally(() => running.delete(id));
    running.set(id, task);
    return task;
  }
  function describe(host: Host) {
    const value = status.get(key(host));
    const row = read(host);
    const mode = row?.policy ?? 'manual';
    const node = typeof value === 'object' ? value : undefined;
    const actions: { id: string; label: string; confirm: string }[] = [];
    const add = (action: string, label: string, hash: string) => actions.push({
      id: `${action}-${digestOf([revision(host), node?.current, hash, node?.pending?.id, node?.history[0]?.id])}`,
      label, confirm: `${label} · ${short(hash)}？${action === 'cancel' ? '' : '新任务将暂停接收，已有任务结束后切换。'}`,
    });
    if (node && host.enabled && !host.removed && !node.trial) {
      if (node.pending) add('cancel', '取消排队', node.pending.target);
      else if (!row?.request) {
        if (node.current !== target && compatible(node)) add('update', node.active ? '任务结束后更新' : '立即更新', target);
        if (node.previous) add('rollback', '回滚', node.previous);
      }
    }
    const phase = !node ? value ?? '请测试连接以检查版本'
      : node.trial ? '正在验证' : node.pending ? '等待空闲' : row?.request ? '请求待核对'
      : node.current === target ? '版本一致' : !compatible(node) ? '目标平台不匹配' : row?.blocked === target ? '自动更新已暂停'
      : mode === 'notify' ? '有可用更新' : '版本不同';
    const history = node?.history.slice(0, 4).map(entry => `${entry.at.slice(0, 16)} UTC · ${entry.actor === 'idle' ? '自动' : '用户'}${entry.action === 'rollback' ? '回滚' : '更新'} ${short(entry.from)} → ${short(entry.target)} · ${labels[entry.result]}`) ?? [];
    return { mode, actions, node, detail: `${host.name} · ${phase}${node ? ` · ${node.platform}/${node.arch} · ${short(node.current)} · Pi 配置 ${node.configuredPi ?? '未知'}${node.codex ? ' + Codex' : ''} · 未结 ${node.active}` : ''} · 目标 ${short(target)}`, history };
  }
  async function act(host: Host, actionId: string) {
    await refresh(host, false);
    const { actions, node } = describe(host);
    if (!node || !actions.some(item => item.id === actionId)) throw new ProviderError('conflict', '节点状态已变化，请刷新设置');
    if (node.pending) {
      await exchange(host, { action: 'cancel', id: node.pending.id, target: node.pending.target });
      switching.delete(key(host));
      remember(host, null, target);
      return '已取消排队';
    }
    const rollback = actionId.startsWith('rollback-');
    remember(host, { id: crypto.randomUUID(), from: node.current, target: rollback ? node.previous! : target,
      action: rollback ? 'rollback' : 'update', actor: 'owner' }, null);
    void refresh(host, false);
    return '请求已保存。节点空闲后切换，请刷新设置核对结果。';
  }
  return { describe, act, refresh, setPolicy,
    pending(host: Host) { return switching.has(key(host)); },
    changing(host: Host) { return sent.has(key(host)) || switching.has(key(host)) || !!read(host)?.request; },
    close: () => Promise.all(running.values()),
    forget(host: Host) { switching.delete(key(host)); status.delete(key(host)); db.query('DELETE FROM node_updates WHERE host=?').run(key(host)); } };
}
