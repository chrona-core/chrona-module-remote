import { Database } from "bun:sqlite";
import { z } from "zod";
import { digestOf, ProviderError } from "@chrona-org/provider-kit/shell/operations";

export const secretName = "remote_provider_tokens";
export const slug = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/);
const endpoint = z.url().refine(value => {
  const url = new URL(value);
  return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password && !url.search && !url.hash;
}).transform(value => new URL(value).href.replace(/\/+$/, ""));
export const hostInput = z.strictObject({ slug, name: z.string().trim().min(1).max(100), endpoint, enabled: z.boolean() });
export const hostView = z.strictObject({ slug, name: z.string(), endpoint: z.string(), enabled: z.boolean(), tokenConfigured: z.boolean() });
const storedHost = hostInput.extend({ removed: z.boolean() });
export type Host = z.infer<typeof storedHost>;
export const legacyProviderId = (host: Pick<Host, "slug">) => `remote-${host.slug.replaceAll("_", "-")}`;
export const providerId = (host: Pick<Host, "slug">, driver = "pi") => `${legacyProviderId(host)}-${driver}`;
export const revision = (host: Host) => digestOf(host);

export function openHosts(path: string, active: (slug: string) => boolean) {
  const db = new Database(path, { create: true, strict: true });
  db.exec("PRAGMA synchronous = FULL; CREATE TABLE IF NOT EXISTS hosts (slug TEXT PRIMARY KEY, host TEXT NOT NULL)");
  db.exec("CREATE TABLE IF NOT EXISTS codex_hosts (slug TEXT PRIMARY KEY)");
  const knownCodex = db.query<{ slug: string }, [string]>("SELECT slug FROM codex_hosts WHERE slug = ?");
  const rememberCodex = db.query("INSERT OR IGNORE INTO codex_hosts (slug) VALUES (?)");
  const all = db.query<{ host: string }, []>("SELECT host FROM hosts ORDER BY slug");
  const bySlug = db.query<{ host: string }, [string]>("SELECT host FROM hosts WHERE slug = ?");
  const save = db.query("INSERT INTO hosts VALUES (?, ?) ON CONFLICT(slug) DO UPDATE SET host = excluded.host");
  const decode = (row: { host: string }) => storedHost.parse(JSON.parse(row.host));
  const list = () => all.all().map(decode);
  const get = (key: string) => { const row = bySlug.get(key); return row ? decode(row) : undefined; };
  return {
    list, get, close: () => db.close(),
    hasCodex: (slug: string) => knownCodex.get(slug) !== null,
    rememberCodex: (slug: string) => rememberCodex.run(slug),
    put(raw: z.input<typeof hostInput>) {
      const host = { ...hostInput.parse(raw), removed: false };
      const prior = get(host.slug);
      if (prior && prior.endpoint !== host.endpoint && active(host.slug)) throw new ProviderError("conflict", "Cannot change the URL of a host with an unsettled conversation");
      if ((!prior || prior.removed) && list().filter(item => !item.removed).length >= 50) {
        throw new ProviderError("capacity", "Remote provider supports at most 50 configured hosts");
      }
      save.run(host.slug, JSON.stringify(host));
      return host;
    },
    remove(key: string) {
      const host = get(key);
      if (!host) throw new ProviderError("not_found", "Host not found");
      if (active(key)) throw new ProviderError("conflict", "This host has an unsettled conversation");
      const removed = { ...host, enabled: false, removed: true };
      save.run(key, JSON.stringify(removed));
      return removed;
    },
  };
}
