import { Database } from "bun:sqlite";
import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRemoteApplication } from "./application";

const data = await mkdtemp(join(tmpdir(), "chrona-remote-material-"));
const legacy = new Database(join(data, "operations.sqlite"));
legacy.exec("CREATE TABLE runs (operationId TEXT PRIMARY KEY, slug TEXT NOT NULL, endpoint TEXT NOT NULL, directory TEXT NOT NULL, digest TEXT NOT NULL, seq INTEGER NOT NULL DEFAULT 0, outcome TEXT)");
legacy.query("INSERT INTO runs (operationId, slug, endpoint, directory, digest) VALUES (?, ?, ?, ?, ?)").run("legacy", "fixture", "http://127.0.0.1:1", data, "old-digest");
legacy.close();
const registrations: unknown[] = [];
const app = createRemoteApplication(data, async (target, args) => {
  if (target === "agent.prune") return {};
  if (target === "agent.register") { registrations.push(args); return {}; }
  if (target === "secrets.get") return { value: {} };
  throw new Error(`Unexpected test call to ${target}`);
});
try {
  await app.activate();
  assert.deepEqual(await app.handle("hosts", {}), []);
  assert.deepEqual(await app.handle("status", { operationId: "legacy" }), { operationId: "legacy", outcome: null, failure: false });
  await app.handle("save-host", { slug: "fixture", name: "Fixture", endpoint: "http://127.0.0.1:1", enabled: true });
  assert.equal((registrations[0] as { id: string }).id, "remote-fixture-pi");
  assert.equal((await app.handle("health", { providerId: "remote-fixture-pi" }) as { error: string }).error, "Remote credential is missing");
} finally {
  await app.stop();
  await rm(data, { recursive: true, force: true });
}
