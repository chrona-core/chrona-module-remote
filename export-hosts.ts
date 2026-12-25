import { Database } from "bun:sqlite";
import { join } from "node:path";
import { existsSync, unlinkSync } from "node:fs";
import { digestOf } from "@chrona-org/provider-kit/shell/operations";
import { configurationDigest, configuredHosts, type Host } from "./hosts-config";

// Run offline before changing versions. Never read the separate credential store.
export function exportHosts(directory: string) {
  const path = join(directory, "hosts.sqlite");
  if (!existsSync(path)) return { hosts: [] };
  using old = new Database(path, { readonly: true });
  using operations = new Database(join(directory, "operations.sqlite"), { readonly: true });
  const policies = new Map(operations.query<{ host: string; policy: string }, []>("SELECT host,policy FROM node_updates").all().map(row => [row.host, row.policy]));
  const hosts = configuredHosts(old.query<{ host: string }, []>("SELECT host FROM hosts ORDER BY slug").all().flatMap(row => {
    const { removed, ...host } = JSON.parse(row.host) as Host & { removed: boolean };
    return removed ? [] : [{ ...host, updatePolicy: policies.get(digestOf([host.slug, host.endpoint])) ?? "manual" }];
  }));
  return { hosts: [...hosts.values()] };
}

// Only run against the kernel's staged migration copy.
export function migrateHosts(directory: string) {
  const path = join(directory, 'hosts.sqlite');
  if (!existsSync(path)) return;
  const hosts = configuredHosts(exportHosts(directory).hosts);
  using old = new Database(path, { readonly: true });
  using db = new Database(join(directory, 'operations.sqlite'));
  db.transaction(() => {
    db.exec('CREATE TABLE IF NOT EXISTS codex_hosts (slug TEXT PRIMARY KEY)');
    const save = db.query('INSERT OR IGNORE INTO codex_hosts VALUES (?)');
    for (const { slug } of old.query<{ slug: string }, []>('SELECT slug FROM codex_hosts').all()) if (hosts.has(slug)) save.run(slug);
    if (hosts.size) {
      db.exec('CREATE TABLE pending_hosts (digest TEXT NOT NULL)');
      db.run('INSERT INTO pending_hosts VALUES (?)', [configurationDigest(hosts)]);
    }
    db.exec('ALTER TABLE node_updates DROP COLUMN policy');
  })();
  old.close();
  unlinkSync(path);
}

if (import.meta.main && !process.env.CHRONA_DATA) console.log(JSON.stringify(exportHosts(process.argv[2]!), null, 2));
