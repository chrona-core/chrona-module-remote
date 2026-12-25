import { policy } from "./maintenance";
import { z } from "zod";
import { digestOf, ProviderError } from "@chrona-org/provider-kit/shell/operations";

export const secretName = "remote_provider_tokens";
export const slug = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/);
const endpoint = z.url().refine(value => {
  const url = new URL(value);
  return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password && !url.search && !url.hash;
}).transform(value => new URL(value).href.replace(/\/+$/, ""));
export const hostInput = z.strictObject({ slug, name: z.string().trim().min(1).max(100).optional(), endpoint, enabled: z.boolean().optional() });
export const hostView = z.strictObject({ slug, name: z.string(), endpoint: z.string(), enabled: z.boolean(), tokenConfigured: z.boolean() });
export const configuredHost = hostInput.extend({ updatePolicy: policy.optional() });
export type HostConfig = z.infer<typeof configuredHost>;
function resolveHost(row: HostConfig) {
  return { ...row, name: row.name ?? row.slug, enabled: row.enabled ?? true };
}
export type Host = ReturnType<typeof resolveHost>;
export const legacyProviderId = (host: Pick<Host, "slug">) => `remote-${host.slug.replaceAll("_", "-")}`;
export const providerId = (host: Pick<Host, "slug">, driver = "pi") => `${legacyProviderId(host)}-${driver}`;
// Maintenance preference is not part of an existing conversation's remote binding.
export const revision = ({ updatePolicy: _, ...host }: Host) => digestOf({ ...host, removed: false });

export function configurationDigest(hosts: Map<string, Host>) {
  return digestOf([...hosts.values()].map(({ slug, name, endpoint, enabled, updatePolicy }) =>
    [slug, name, endpoint, enabled, updatePolicy ?? 'manual']).sort(([a], [b]) => String(a).localeCompare(String(b))));
}

export function parseHostConfiguration(input: unknown) {
  const rows = z.array(configuredHost).parse(input);
  if (rows.length > 50) throw new ProviderError("capacity", "Remote provider supports at most 50 configured hosts");
  const hosts = new Map(rows.map(row => [row.slug, resolveHost(row)]));
  if (hosts.size !== rows.length) throw new ProviderError("conflict", "Duplicate remote host slug");
  return { rows, hosts };
}

export const configuredHosts = (input: unknown) => parseHostConfiguration(input).hosts;
