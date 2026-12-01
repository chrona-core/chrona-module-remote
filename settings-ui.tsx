import { useId, useState, type FormEvent } from "react";
import * as ui from "@chrona/web-ui";
import type { z } from "zod";
import type { hostView } from "./hosts-config";

type Host = z.infer<typeof hostView>;

const messages = {
  en: {
    pageTitle: "Remote hosts",
    pageDescription: "Connect remote Pi daemons to use their models and workspaces from Chat.",
    loading: "Loading remote hosts…",
    loadFailed: "Could not load remote hosts.",
    retry: "Retry",
    empty: "Start a remote Pi daemon, add its address below, then save its credential to test the connection.",
    addTitle: "Add a host",
    enterAddress: "Enter the remote daemon address.",
    enabled: "Enabled",
    disabled: "Disabled",
    credentialSaved: "Credential saved",
    credentialMissing: "Credential missing",
    slugLabel: "Host identifier",
    nameLabel: "Display name",
    endpointLabel: "Daemon URL",
    enabledLabel: "Enabled",
    credentialHintPrefix: "In this app’s credentials, add a field named ",
    credentialHintMiddle: " to ",
    working: "Working…",
    saved: "Host saved.",
    saveChanges: "Save changes",
    addHost: "Add host",
    testConnection: "Test connection",
    removeHost: "Remove host",
    connectionVerified: "Connection verified.",
    unavailable: "Remote Pi is unavailable.",
    actionFailed: "Action failed. Try again.",
    removeTitle: (name: string) => `Remove ${name}?`,
    removeMessage: "This host will become unavailable for new runs. Existing history stays readable.",
  },
  "zh-CN": {
    pageTitle: "远程主机",
    pageDescription: "连接远程 Pi 守护进程，在对话中直接使用远端模型与工作目录。",
    loading: "正在读取远程主机…",
    loadFailed: "无法读取远程主机列表。",
    retry: "重试",
    empty: "请先在远端机器启动远程 Pi 守护进程，在下方添加地址并配置对应凭据后测试连接。",
    addTitle: "添加远程主机",
    enterAddress: "填写远程守护进程连接信息。",
    enabled: "已启用",
    disabled: "已停用",
    credentialSaved: "凭据已配置",
    credentialMissing: "缺少凭据",
    slugLabel: "主机标识 (slug)",
    nameLabel: "显示名称",
    endpointLabel: "守护进程 URL",
    enabledLabel: "启用该主机",
    credentialHintPrefix: "请在本应用的凭据设置中，向 ",
    credentialHintMiddle: " 添加字段 ",
    working: "处理中…",
    saved: "主机已保存。",
    saveChanges: "保存修改",
    addHost: "添加主机",
    testConnection: "测试连接",
    removeHost: "移除主机",
    connectionVerified: "连接验证通过。",
    unavailable: "远程 Pi 当前不可用。",
    actionFailed: "操作失败，请重试。",
    removeTitle: (name: string) => `移除「${name}」？`,
    removeMessage: "移除后新建运行将无法使用该主机，已有聊天记录仍可正常阅读。",
  },
};
type Messages = (typeof messages)[keyof typeof messages];

function HostForm({ host, refresh, text, isZh }: { host?: Host; refresh: () => Promise<unknown>; text: Messages; isZh: boolean }) {
  const api = ui.useModuleHost(), confirm = ui.useConfirmation(), heading = useId();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  async function act(work: () => Promise<void>) {
    setBusy(true); setError(""); setStatus("");
    try { await work(); }
    catch (failure) { setError(failure instanceof Error ? failure.message : text.actionFailed); }
    finally { setBusy(false); }
  }
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    void act(async () => {
      await api.call("save-host", { slug: host?.slug ?? String(data.get("slug")), name: String(data.get("name")),
        endpoint: String(data.get("endpoint")), enabled: data.has("enabled") });
      if (!host) form.reset();
      setStatus(text.saved);
      await refresh();
    });
  }
  async function remove() {
    if (!host || !await confirm({ title: text.removeTitle(host.name), message: text.removeMessage, danger: true })) return;
    await act(async () => { await api.call("remove-host", { slug: host.slug }); await refresh(); });
  }
  async function test() {
    if (!host) return;
    await act(async () => {
      const health = await api.call<{ available: boolean; error: string | null }>("test-host", { slug: host.slug });
      if (health.available) setStatus(text.connectionVerified);
      else setError(health.error ?? text.unavailable);
      await refresh();
    });
  }
  return <ui.SectionPanel title={host?.name ?? text.addTitle}>
    <form className="ui-stack" aria-labelledby={heading} method="post" onSubmit={save}>
      <p id={heading}>{host ? `${host.enabled ? text.enabled : text.disabled} · ${host.tokenConfigured ? text.credentialSaved : text.credentialMissing}` : text.enterAddress}</p>
      <ui.Input label={text.slugLabel} name="slug" required pattern="[a-z][a-z0-9_]{0,39}" defaultValue={host?.slug}
        readOnly={Boolean(host)} autoCapitalize="none" spellCheck={false} />
      <ui.Input label={text.nameLabel} name="name" required maxLength={100} defaultValue={host?.name} />
      <ui.Input label={text.endpointLabel} name="endpoint" type="url" required defaultValue={host?.endpoint} autoCapitalize="none" spellCheck={false} />
      <label><input type="checkbox" name="enabled" defaultChecked={host?.enabled ?? true} /> {text.enabledLabel}</label>
      {host && !host.tokenConfigured && <p className="muted">
        {isZh
          ? <>{text.credentialHintPrefix}<code>remote_provider_tokens</code>{text.credentialHintMiddle}<code>{host.slug}</code>。</>
          : <>{text.credentialHintPrefix}<code>{host.slug}</code>{text.credentialHintMiddle}<code>remote_provider_tokens</code>.</>}
      </p>}
      {error && <p role="alert" className="error">{error}</p>}
      <div role="status" className="muted">{busy ? text.working : status}</div>
      <div className="row" style={{ flexWrap: "wrap" }}>
        <ui.Button type="submit" disabled={busy}>{host ? text.saveChanges : text.addHost}</ui.Button>
        {host && <>
          <ui.Button type="button" variant="outline" disabled={busy} onClick={() => void test()}>{text.testConnection}</ui.Button>
          <ui.Button type="button" variant="ghost" disabled={busy} onClick={() => void remove()}>{text.removeHost}</ui.Button>
        </>}
      </div>
    </form>
  </ui.SectionPanel>;
}

export default ui.defineChronaPage(function Settings() {
  const locale = ui.useLocale();
  const isZh = locale === "zh-CN";
  const text = messages[isZh ? "zh-CN" : "en"];
  const hosts = ui.useModuleQuery<Host[]>("hosts");
  return <ui.PageShell width="narrow">
    <ui.PageHeader level={2} title={text.pageTitle} description={text.pageDescription} />
    {hosts.isPending && <p role="status">{text.loading}</p>}
    {hosts.isError && <div role="alert"><p>{text.loadFailed}</p><ui.Button onClick={() => void hosts.refetch()}>{text.retry}</ui.Button></div>}
    {hosts.data && <>
      {hosts.data.length === 0 && <p className="muted">{text.empty}</p>}
      {hosts.data.map(host => <HostForm key={host.slug} host={host} refresh={hosts.refetch} text={text} isZh={isZh} />)}
      <HostForm refresh={hosts.refetch} text={text} isZh={isZh} />
    </>}
  </ui.PageShell>;
});
