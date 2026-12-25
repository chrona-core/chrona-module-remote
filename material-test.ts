import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRemoteApplication } from "./application";

const data = await mkdtemp(join(tmpdir(), "chrona-remote-material-"));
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
  app.configure([{ slug: "fixture", name: "Fixture", endpoint: "http://127.0.0.1:1", enabled: true }]);
  await app.activate();
  assert.equal((registrations[0] as { id: string }).id, "remote-fixture-pi");
  assert.equal((await app.handle("health", { providerId: "remote-fixture-pi" }) as { error: string }).error, "Remote credential is missing");
} finally {
  await app.stop();
  await rm(data, { recursive: true, force: true });
}
