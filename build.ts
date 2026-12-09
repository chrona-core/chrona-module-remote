import { spawnSync } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { buildProcessHelper } from "../Chrona/packages/process/scripts/build-helper";
import { requireSupervisedStop, spawnSupervised } from "../Chrona/packages/process/src";
import { providerManifest } from "../chrona-provider-kit/src/shell/manifest";
import { stageModuleMaterial } from "../chrona-module-pi/dependencies";
import { endpoints, transcriptManifestOutput } from "./schema";

const processDir = resolve(import.meta.dir, "../Chrona/packages/process");
const posixSourcePath = join(processDir, "native/guardian.c");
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
    const prebuilt = join(processDir, "bin", target, `chrona-process-guardian${extension}`);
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
      entrypoints: [join(import.meta.dir, "../chrona-provider-kit/src/drivers/pi/resources/chrona-tools.ts")], target: "node",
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

export async function buildModule(outdir: string) {
  await buildDaemon(outdir);
  const manifest = providerManifest({ name: "remote", description: "Remote Pi and Codex providers for Chrona Chat", entry: "index.ts", tests: ["test-entry.ts"],
    keepAlive: true, activated: true, uses: ["agent.register", "runtime-callback.event", "runtime-callback.before-agent-start", "tool-delegation.invoke", "secrets.get"],
    effects: ["network"], data: { schema: 1 }, secrets: ["remote_provider_tokens"] }, {
    ...endpoints, transcript: { ...endpoints.transcript, output: transcriptManifestOutput },
  });
  await writeFile(join(outdir, "module.json"), JSON.stringify(manifest, null, 2) + "\n");
  const runtime = await Bun.build({ entrypoints: [join(import.meta.dir, "runtime.ts"), join(import.meta.dir, "material-test.ts")],
    outdir, target: "bun", external: ["chrona"], minify: true });
  if (!runtime.success) throw new AggregateError(runtime.logs, "Remote module build failed");
  await writeFile(join(outdir, "index.ts"), 'import "./runtime.js";\n');
  await writeFile(join(outdir, "test-entry.ts"), 'import "./material-test.js";\n');
  await stageModuleMaterial(outdir, { artifacts: ["runtime.js", "material-test.js", "daemon.js"],
    build: { commands: ["bun run build"], toolchain: `Bun ${Bun.version}`, target: "bun" } });
}

if (import.meta.main) await buildModule(resolve(process.argv[2] ?? join(import.meta.dir, "dist", "module")));
