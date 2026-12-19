import { createHash } from 'node:crypto';
import { spawnSync } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildProcessHelper } from "@chrona-org/provider-kit/process/build-helper";
import { requireSupervisedStop, spawnSupervised } from "@chrona-org/provider-kit/process";
import { providerManifest } from "@chrona-org/provider-kit/shell/manifest";
import { stageModuleMaterial } from "@chrona-org/provider-kit/shell/module-material";
import { endpoints, transcriptManifestOutput } from "./schema";

const posixSourcePath = fileURLToPath(import.meta.resolve("@chrona-org/provider-kit/process/native/posix"));
const processDir = dirname(dirname(posixSourcePath));
const linuxMachines: Record<string, number> = { x64: 62, arm64: 183 }; // ELF e_machine

async function readGuardian(path: string, target: string) {
  if (!(await stat(path)).isFile()) throw new Error(`Guardian is not a file: ${path}`);
  await access(path, constants.X_OK);
  const bytes = await readFile(path);
  if (!bytes.length) throw new Error(`Guardian is empty: ${path}`);
  if (process.platform === "linux") {
    const elf64LE = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1]);
    if (bytes.length < 64 || !bytes.subarray(0, elf64LE.length).equals(elf64LE) || bytes.readUInt16LE(18) !== linuxMachines[process.arch]) {
      throw new Error(`Guardian must be a matching ${target} ELF executable: ${path}`);
    }
  }
  if (process.platform === "linux" || process.platform === "darwin") {
    const probe = spawnSupervised(process.execPath, ["--version"], { helperPath: path, timeoutMs: 5000 });
    probe.process.stdout.resume();
    probe.process.stderr.resume();
    const exit = requireSupervisedStop(await probe.exited);
    if (exit.code !== 0) throw new Error(`Guardian failed to run Bun on ${target}: ${path} (exit ${exit.code})`);
  }
  return { bytes, target };
}

function compileGuardian(path: string) {
  if (process.platform !== "linux") return buildProcessHelper(path);
  const compiler = process.env.CC ?? Bun.which("musl-gcc") ?? Bun.which("cc") ?? Bun.which("clang") ?? Bun.which("gcc");
  if (!compiler) throw new Error("No native C compiler found (CC, musl-gcc, cc, clang or gcc)");
  const staticBuild = spawnSync(compiler, ["-static", "-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", posixSourcePath, "-o", path], { encoding: "utf8" });
  if (staticBuild.status === 0) return path;
  try {
    return buildProcessHelper(path, compiler);
  } catch (error) {
    const staticError = staticBuild.error ?? (staticBuild.stderr.trim() || `exit ${staticBuild.status ?? staticBuild.signal}`);
    throw new Error(`Guardian build failed with ${compiler}. Static build: ${staticError}. Dynamic build: ${error}`);
  }
}

async function findOrBuildGuardian(work: string) {
  const target = `${process.platform}-${process.arch}`;
  const guidance = "Build with a native C toolchain or set CHRONA_PROCESS_HELPER to an absolute path to a matching guardian";
  const explicitHelper = process.env.CHRONA_PROCESS_HELPER;
  if (explicitHelper !== undefined) {
    if (!isAbsolute(explicitHelper)) throw new Error(`CHRONA_PROCESS_HELPER must be an absolute path for ${target}`);
    try {
      return await readGuardian(explicitHelper, target);
    } catch (error) {
      throw new Error(`Invalid CHRONA_PROCESS_HELPER for ${target}: ${explicitHelper}`, { cause: error });
    }
  }
  const extension = process.platform === "win32" ? ".exe" : "";
  try {
    return await readGuardian(compileGuardian(join(work, `guardian${extension}`)), target);
  } catch (buildError) {
    const sdk = process.env.CHRONA_SDK;
    const binaries = sdk ? join(dirname(sdk), "process", "bin") : join(processDir, "bin");
    const packaged = sdk && basename(sdk) === "module-sdk" ? join(dirname(sdk), "process") : binaries;
    const prebuilt = join(packaged, target, `chrona-process-guardian${extension}`);
    try {
      return await readGuardian(prebuilt, target);
    } catch (prebuiltError) {
      throw new Error(`No matching process guardian for ${target}. ${guidance}. Native build: ${buildError}. Prebuilt at ${prebuilt}: ${prebuiltError}`);
    }
  }
}

export async function buildDaemon(outdir: string) {
  await mkdir(outdir, { recursive: true });
  const work = await mkdtemp(join(resolve(outdir), ".build-daemon-"));
  try {
    const guardian = await findOrBuildGuardian(work);
    const posixSource = await readFile(posixSourcePath, "utf8");
    const extension = await Bun.build({
      entrypoints: [fileURLToPath(import.meta.resolve("@chrona-org/provider-kit/drivers/pi/resources/chrona-tools"))], target: "node",
    });
    if (!extension.success) throw new AggregateError(extension.logs, "Pi tool extension build failed");
    const result = await Bun.build({ entrypoints: [join(import.meta.dir, "daemon-cli.ts")], target: "bun", outdir, naming: "daemon.js", minify: true,
      define: {
        DAEMON_GUARDIAN: JSON.stringify(guardian.bytes.toString("base64")),
        DAEMON_GUARDIAN_TARGET: JSON.stringify(guardian.target),
        DAEMON_GUARDIAN_SOURCE: JSON.stringify(posixSource),
        DAEMON_TOOL_EXTENSION: JSON.stringify(await extension.outputs[0].text()),
      },
    });
    if (!result.success) throw new AggregateError(result.logs, "Remote daemon build failed");
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

export async function buildModule(output: string) {
  const outdir = resolve(output);
  await buildDaemon(outdir);
  const launcher = await Bun.build({ entrypoints: [join(import.meta.dir, 'launcher-cli.ts')], target: 'bun', outdir, naming: 'launcher.js', minify: true });
  if (!launcher.success) throw new AggregateError(launcher.logs, 'Launcher build failed');
  if (outdir === import.meta.dir && !process.env.CHRONA_BUILD_SOURCE_COMMIT) {
    const sha256 = createHash('sha256').update(await readFile(join(outdir, 'daemon.js'))).digest('hex');
    await writeFile(join(outdir, 'daemon-release.json'), JSON.stringify({ sha256, platform: process.platform, arch: process.arch }) + '\n');
  }
  const base = providerManifest({ name: "remote", description: "Remote Pi and Codex providers for Chrona Chat", entry: "index.ts", tests: ["test-entry.ts"],
    keepAlive: true, activated: true, uses: ["agent.register", "agent.prune", "runtime-callback.event", "runtime-callback.before-agent-start", "tool-delegation.invoke", "secrets.get"],
    effects: ["network"], data: { schema: 1 }, secrets: ["remote_provider_tokens"] }, {
    ...endpoints, transcript: { ...endpoints.transcript, output: transcriptManifestOutput },
  });
  const manifest = { manifestVersion: 1, version: "0.1.0", provides: { provider: "1.0.0" }, requires: { "kernel.agent": "^1.1.0" },
    ...base, tools: base.tools.map(tool => tool.visibility.includes("kernel") || tool.visibility.includes("modules")
      ? { ...tool, contract: "provider" } : tool) };
  if (!process.env.CHRONA_BUILD_SOURCE_COMMIT) {
    await writeFile(join(outdir, "module.json"), JSON.stringify(manifest, null, 2) + "\n");
  }
  const runtime = await Bun.build({ entrypoints: [join(import.meta.dir, "runtime.ts"), join(import.meta.dir, "material-test.ts")],
    outdir, target: "bun", external: ["chrona"], minify: true });
  if (!runtime.success) throw new AggregateError(runtime.logs, "Remote module build failed");
  const licenses = await Promise.all(["@chrona-org/provider-kit/contracts/LICENSE", "@chrona-org/provider-kit/LICENSE"].map(path =>
    readFile(fileURLToPath(import.meta.resolve(path)), "utf8")));
  await writeFile(join(outdir, "THIRD-PARTY-NOTICES.txt"), licenses.join("\n"));
  await stageModuleMaterial(outdir, { sourceDirectory: import.meta.dir,
    source: ["LICENSE", "README.md", "application.ts", "build.ts", "bun.lock", "daemon-cli.ts", "daemon-maintenance.ts", "daemon-release.json", "docs/behavior-spec.md",
      "launcher-cli.ts", "launcher.ts", "maintenance.ts", "prepare-launcher.ts", "updates.ts",
      "hosts-config.ts", "index.ts", "material-test.ts", "meta.json", "module.json", "package.json", "patches/provider-kit-0.3.1.patch", "runtime.ts",
      "schema.ts", "test-entry.ts", "tsconfig.json"],
    artifacts: ["runtime.js", "material-test.js", "daemon.js", "launcher.js", "THIRD-PARTY-NOTICES.txt"],
    build: { commands: ["bun run build --release"], toolchain: `Bun ${Bun.version}`, target: "bun" } });
}

if (import.meta.main) {
  await buildModule(process.argv[2] === "--release" ? import.meta.dir : process.argv[2] ?? join(import.meta.dir, "dist/module"));
}
