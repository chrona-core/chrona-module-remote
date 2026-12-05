import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { hostInput, legacyProviderId, openHosts, providerId, revision } from "./hosts-config";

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

test("[REMOTE-001] hosts-config normalizes generated inputs and preserves ordering and revisions across SQLite reopen", async () => {
  const directory = await mkdtemp(join(tmpdir(), "chrona-remote-hosts-test-"));
  try {
    await fc.assert(fc.asyncProperty(fc.uniqueArray(hostFields, { selector: host => host.slug, minLength: 2, maxLength: 8 }), async raw => {
      const path = join(await mkdtemp(join(directory, "case-")), "hosts.sqlite");
      const hosts = openHosts(path, () => false);
      const expected = raw.map(({ slug, name, scheme, path, enabled }) => ({
        slug, name, endpoint: `${scheme.toLowerCase()}://127.0.0.1:1234${path}`, enabled, removed: false,
      }));
      for (const [index, { slug, scheme, name, path: suffix, enabled }] of raw.entries()) {
        const input = { slug, name: ` ${name} `, endpoint: `${scheme}://127.0.0.1:1234${suffix}///`, enabled };
        const host = expected[index]!;
        expect(hostInput.parse(JSON.parse(JSON.stringify(input)))).toEqual({ slug, name, endpoint: host.endpoint, enabled });
        expect(hosts.put(input)).toEqual(host);
      }
      const reopened = openHosts(path, () => false);
      expect(reopened.list().map(host => host.slug)).toEqual(expected.map(host => host.slug).sort());
      for (const host of expected) {
        const persisted = reopened.get(host.slug)!;
        expect(persisted).toEqual(host);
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
  const hosts = openHosts(":memory:", () => false);
  const saved = hosts.put(validHost);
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
    expect(() => hosts.put(raw as typeof validHost)).toThrow();
    expect(hosts.list()).toEqual([saved]);
  }));
});

test("[REMOTE-001] hosts-config protects an active host and recovers a capacity slot after removal", () => {
  let active = true;
  const hosts = openHosts(":memory:", slug => slug === validHost.slug && active);
  expect(hosts.get(validHost.slug)).toBeUndefined();
  const initial = hosts.put(validHost);
  for (let index = 1; index < 50; index++) hosts.put({ ...validHost, slug: `host${index}` });
  const renamed = hosts.put({ ...validHost, name: "Renamed", endpoint: `${validHost.endpoint}/`, enabled: false });
  expect(renamed).toMatchObject({ enabled: false, endpoint: initial.endpoint, removed: false });
  expect(revision(renamed)).not.toBe(revision(initial));
  expect(() => hosts.put({ ...validHost, endpoint: `${validHost.endpoint}/other` })).toThrow(expect.objectContaining({ code: "conflict" }));
  expect(() => hosts.remove(validHost.slug)).toThrow(expect.objectContaining({ code: "conflict" }));
  expect(hosts.get(validHost.slug)).toEqual(renamed);
  expect(() => hosts.put({ ...validHost, slug: "overflow" })).toThrow(expect.objectContaining({ code: "capacity" }));
  expect(() => hosts.remove("unknown")).toThrow(expect.objectContaining({ code: "not_found" }));

  active = false;
  const removed = hosts.remove(validHost.slug);
  expect(removed).toEqual({ ...renamed, removed: true });
  expect(providerId(removed)).toBe(providerId(initial));
  expect(revision(removed)).not.toBe(revision(renamed));
  hosts.put({ ...validHost, slug: "overflow" });
  expect(() => hosts.put(validHost)).toThrow(expect.objectContaining({ code: "capacity" }));
  hosts.remove("overflow");
  expect(hosts.put(validHost)).toEqual(initial);
});
