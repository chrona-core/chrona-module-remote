import { managedDaemon, operationCount } from './daemon-maintenance';
import { z } from "zod";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { access, constants, mkdir, realpath, writeFile, readFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { createHash } from "node:crypto";
import { createCodexDriver } from "@chrona-org/provider-kit/drivers/codex";
import { createPiDriver } from "@chrona-org/provider-kit/drivers/pi";
import { createDirectoryBrowser } from "@chrona-org/provider-kit/transport/directories";
import { createRemoteDaemon } from "@chrona-org/provider-kit/transport/remote-daemon";

declare const DAEMON_GUARDIAN: string;
declare const DAEMON_GUARDIAN_TARGET: string;
declare const DAEMON_GUARDIAN_SOURCE: string;
declare const DAEMON_TOOL_EXTENSION: string;

async function embeddedAsset(directory: string, extension: string, bytes: Buffer, mode: number) {
  const hash = createHash("sha256").update(bytes).digest("hex");
  const path = join(directory, `${hash}.${extension}`);
  try { await writeFile(path, bytes, { mode, flag: "wx" }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !(await readFile(path)).equals(bytes)) throw error;
  }
  return path;
}

async function resolveGuardian(resources: string, explicit?: string) {
  const override = explicit ?? process.env.CHRONA_PROCESS_HELPER;
  if (override) return realpath(override);
  const currentTarget = `${process.platform}-${process.arch}`;
  if (DAEMON_GUARDIAN && DAEMON_GUARDIAN_TARGET === currentTarget) {
    return embeddedAsset(resources, process.platform === "win32" ? "exe" : "bin", Buffer.from(DAEMON_GUARDIAN, "base64"), 0o700);
  }
  if ((process.platform === "linux" || process.platform === "darwin") && DAEMON_GUARDIAN_SOURCE) {
    const sourceHash = createHash("sha256").update(DAEMON_GUARDIAN_SOURCE).digest("hex");
    const output = join(resources, `guardian-${currentTarget}-${sourceHash}.bin`);
    try { return await realpath(output); } catch {}
    const src = await embeddedAsset(resources, "c", Buffer.from(DAEMON_GUARDIAN_SOURCE), 0o600);
    const compiler = process.env.CC ?? Bun.which("cc") ?? Bun.which("clang") ?? Bun.which("gcc");
    if (!compiler) throw new Error(`Embedded guardian targets ${DAEMON_GUARDIAN_TARGET}, and no C compiler was found for ${currentTarget}; set --guardian or CHRONA_PROCESS_HELPER`);
    const result = Bun.spawnSync([compiler, "-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", src, "-o", output]);
    if (result.exitCode !== 0) throw new Error(`Guardian compile failed on ${currentTarget}: ${result.stderr.toString()}`);
    return output;
  }
  throw new Error(`No process guardian available for ${currentTarget}; set --guardian or CHRONA_PROCESS_HELPER`);
}

export async function main(args = process.argv.slice(2)) {
  const { values } = parseArgs({ args, options: {
    listen: { type: "string", default: "127.0.0.1:7821" }, workspace: { type: "string" },
    "restrict-workspace": { type: "boolean" }, "allow-root": { type: "string", multiple: true },
    "pi-profile": { type: "string" }, "tls-cert": { type: "string" }, "tls-key": { type: "string" },
    pi: { type: "string" }, codex: { type: "string" }, "pi-version": { type: "string", default: "1.5.2" }, guardian: { type: "string" },
  } });
  const token = process.env.CHRONA_REMOTE_TOKEN;
  if (!token || /\s/.test(token) || !values.workspace) throw new Error("Set CHRONA_REMOTE_TOKEN and --workspace");
  const endpoint = /^(\[[^\]]+\]|[^:]+):(\d{1,5})$/.exec(values.listen);
  if (!endpoint || Number(endpoint[2]) > 65_535) throw new Error("--listen requires host:port");
  // Keep the configured launcher path so new Pi processes follow profile upgrades.
  const command = values.pi ? resolve(values.pi) : Bun.which("pi");
  if (!command) throw new Error("Pi executable not found; set --pi");
  await access(command, constants.X_OK);
  const root = resolve(values.workspace);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const workspace = await realpath(root), state = join(workspace, ".remote-agent-daemon");
  const receipts = join(state, "receipts"), resources = join(state, "resources");
  await mkdir(receipts, { recursive: true, mode: 0o700 });
  await mkdir(resources, { recursive: true, mode: 0o700 });
  const processHelper = await resolveGuardian(resources, values.guardian);
  const chronaExtension = await embeddedAsset(resources, "mjs", Buffer.from(DAEMON_TOOL_EXTENSION), 0o600);
  const agentDir = values["pi-profile"] ? await realpath(values["pi-profile"]) : undefined;
  const versionFile = process.env.CHRONA_PI_VERSION_FILE;
  function readVersionPin() {
    if (!versionFile) return values["pi-version"]!;
    try {
      const version = readFileSync(versionFile, "utf8").trim();
      if (/^1\.\d+\.\d+$/.test(version)) return version;
    } catch { /* Fail closed for restricted delegation while a profile is switching. */ }
    return "unavailable";
  }
  const userEnvironment = z.array(z.enum(["development", "desktop", "ssh", "proxy"])).parse(process.env.CHRONA_PI_ENV?.split(",") ?? []);
  const cleanCommand = process.env.CHRONA_PI_CLEAN;
  const catalogCommand = process.env.CHRONA_PI_CATALOG ?? cleanCommand;
  const driver = createPiDriver({ workspace, receipts, options: { command, agentDir, get expectedVersion() { return readVersionPin(); }, chronaExtension, processHelper, workspaceRoot: workspace,
    cleanCommand, catalogCommand, userEnvironment, userPath: process.env.CHRONA_PI_PATH } });
  const roots = values["allow-root"] ?? [];
  const directories = await createDirectoryBrowser(workspace, (values["restrict-workspace"] || roots.length) ? [workspace, ...roots.map(path => resolve(path))] : []);
  let codex: { driver: ReturnType<typeof createCodexDriver>; journal: string } | undefined;
  if (values.codex) {
    const codexReceipts = join(state, "codex-receipts");
    await mkdir(codexReceipts, { recursive: true, mode: 0o700 });
    codex = { driver: createCodexDriver({ command: await realpath(values.codex), workspace, receipts: codexReceipts, helperPath: processHelper }),
      journal: join(state, "codex-operations.sqlite") };
  }
  const daemon = createRemoteDaemon({ driver, codex, token, directories, journal: join(state, "operations.sqlite") });
  const listenHost = endpoint[1].replace(/^\[|\]$/g, "");
  const cert = values["tls-cert"], key = values["tls-key"];
  if (Boolean(cert) !== Boolean(key)) throw new Error("Set both --tls-cert and --tls-key to enable TLS");
  const managedRoot = process.env.CHRONA_MANAGED_ROOT;
  const managed = managedRoot ? managedDaemon(managedRoot, token, operationCount(state, !!codex), daemon.fetch, async () => {
    clearInterval(timer);
    await server.stop(false);
    await daemon.close();
    process.exit(75);
  }, undefined, { get configuredPi() { return readVersionPin(); }, codex: !!codex }) : undefined;
  const server = Bun.serve({ hostname: listenHost, port: Number(endpoint[2]),
    ...(cert && key ? { tls: { cert: Bun.file(cert), key: Bun.file(key) } } : {}),
    maxRequestBodySize: daemon.maxBody, fetch: managed?.fetch ?? daemon.fetch });
  const timer = managed ? setInterval(managed.drain, 1000) : undefined;
  console.log(JSON.stringify({ event: "listening", url: server.url.origin }));
  return server;
}

if (import.meta.main) await main();
