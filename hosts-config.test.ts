import { Database } from "bun:sqlite";
import { digestOf } from "@chrona-org/provider-kit/shell/operations";
import { migrateHosts } from "./export-hosts";
import { exportHosts } from "./export-hosts";
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { configurationDigest, hostInput, legacyProviderId, configuredHosts, providerId, revision } from "./hosts-config";

const slugCharacter = fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789_");
const slugs = fc.tuple(fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz"), fc.array(slugCharacter, { maxLength: 39 }))
  .map(([first, rest]) => first + rest.join(""));
const hostFields = fc.record({
  slug: slugs,
  name: fc.array(fc.constantFrom("a", "远", "-", "é"), { minLength: 1, maxLength: 100 }).map(parts => parts.join("")),
  scheme: fc.constantFrom("HTTP", "HTTPS"),
  path: fc.constantFrom("", "/daemon", "/remote%20pi"),
  enabled: fc.boolean(),
});
const validHost = { slug: "fixture", name: "Fixture", endpoint: "http://127.0.0.1:1234", enabled: true };

test("[REMOTE-001] hosts-config normalizes generated inputs and preserves revisions across declarative reload", async () => {
  const directory = await mkdtemp(join(tmpdir(), "chrona-remote-hosts-test-"));
  try {
    await fc.assert(fc.asyncProperty(fc.uniqueArray(hostFields, { selector: host => host.slug, minLength: 2, maxLength: 8 }), async raw => {
      const path = join(await mkdtemp(join(directory, "case-")), "hosts.sqlite");
      const hosts = new Database(path);
      hosts.exec("CREATE TABLE hosts(slug TEXT PRIMARY KEY, host TEXT); CREATE TABLE codex_hosts(slug TEXT PRIMARY KEY)");
      const operations = new Database(join(path, "..", "operations.sqlite"));
      operations.exec("CREATE TABLE node_updates(host TEXT PRIMARY KEY, policy TEXT)");      const expected = raw.map(({ slug, name, scheme, path, enabled }) => ({
        slug, name, endpoint: `${scheme.toLowerCase()}://127.0.0.1:1234${path}`, enabled, removed: false,
      }));
      for (const [index, { slug, scheme, name, path: suffix, enabled }] of raw.entries()) {
        const input = { slug, name: ` ${name} `, endpoint: `${scheme}://127.0.0.1:1234${suffix}///`, enabled };
        const host = expected[index]!;
        expect(hostInput.parse(JSON.parse(JSON.stringify(input)))).toEqual({ slug, name, endpoint: host.endpoint, enabled });
        hosts.run("INSERT INTO hosts VALUES (?,?)", [slug, JSON.stringify(host)]);
        operations.run("INSERT INTO node_updates VALUES (?,?)", [digestOf([slug, host.endpoint]), "notify"]);
      }
      hosts.close(); operations.close();
      const settings = exportHosts(join(path, ".."));
      migrateHosts(join(path, ".."));
      migrateHosts(join(path, ".."));
      expect(exportHosts(join(path, ".."))).toEqual({ hosts: [] });
      const reopened = configuredHosts(settings.hosts);
      expect([...reopened.keys()]).toEqual(expected.map(host => host.slug).sort());
      for (const host of expected) {
        const persisted = reopened.get(host.slug)!;
        const { removed: _, ...row } = host;
        expect(persisted).toEqual({ ...row, updatePolicy: "notify" });
        expect(revision(persisted)).toBe(revision(host));
        expect(legacyProviderId(persisted)).toBe(`remote-${host.slug.replaceAll("_", "-")}`);
        expect(providerId(persisted)).toBe(`${legacyProviderId(persisted)}-pi`);
      }
    }), { numRuns: 40 });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("[REMOTE-001] hosts-config rejects generated malformed inputs and leaves the saved configuration intact", () => {
  const hosts = configuredHosts([validHost]);
  fc.assert(fc.property(slugs, fc.oneof(
    slugs.map(slug => ({ slug: `_${slug}` })),
    slugs.map(slug => ({ endpoint: `https://${slug}@example.invalid` })),
    slugs.map(slug => ({ endpoint: `https://example.invalid?${slug}` })),
    slugs.map(slug => ({ endpoint: `https://example.invalid#${slug}` })),
    slugs.map(slug => ({ endpoint: `ftp://example.invalid/${slug}` })),
    fc.constantFrom({ name: " " }, { name: "x".repeat(101) }, { enabled: "true" }, { token: "inline-fixture" }),
  ), (slug, patch) => {
    const raw = { ...validHost, name: `Host ${slug}`, ...patch };
    expect(hostInput.safeParse(raw).success).toBe(false);
    expect(() => configuredHosts([raw])).toThrow();
    expect(hosts.get(validHost.slug)).toEqual(validHost);
  }));
});

test("[REMOTE-001] [CONFIG-002] implicit and explicit defaults share the same run binding and migration digest", () => {
  const row = { slug: "nikki", endpoint: validHost.endpoint };
  const implicit = configuredHosts([row]);
  const explicit = configuredHosts([{ ...row, name: row.slug, enabled: true, updatePolicy: "manual" }]);
  expect(revision(implicit.get(row.slug)!)).toBe(revision(explicit.get(row.slug)!));
  expect(configurationDigest(implicit)).toBe(configurationDigest(explicit));
  expect(configurationDigest(implicit)).not.toBe(configurationDigest(configuredHosts([{ ...row, updatePolicy: "idle" }])));
});

test("[REMOTE-001] [CONFIG-002] invalid collections cannot silently replace an existing host", () => {
  const hosts = Array.from({ length: 50 }, (_, i) => ({ ...validHost, slug: "host" + i }));
  expect(configuredHosts(hosts).size).toBe(50);
  expect(() => configuredHosts([...hosts, validHost])).toThrow(expect.objectContaining({ code: "capacity" }));
  expect(() => configuredHosts([validHost, validHost])).toThrow(expect.objectContaining({ code: "conflict" }));
  expect(revision(validHost)).not.toBe(revision({ ...validHost, enabled: false }));
});
