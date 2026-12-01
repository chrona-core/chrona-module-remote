import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { buildChronaPage } from "@chrona/web-ui/build-page";
import { providerManifest } from "../chrona-provider-kit/src/shell/manifest";
import { stageModuleMaterial } from "../chrona-module-pi/dependencies";
import { endpoints } from "./schema";
import { join, resolve } from "node:path";
import { buildProcessHelper } from "../Chrona/packages/process/scripts/build-helper";

async function findOrBuildGuardian(work: string) {
  const target = `${process.platform}-${process.arch}`;
  const helper = join(work, process.platform === "win32" ? "guardian.exe" : "guardian");
  const posixSource = join(import.meta.dir, "../Chrona/packages/process/native/guardian.c");
  if (process.platform === "linux") {
    const compiler = process.env.CC ?? Bun.which("musl-gcc") ?? Bun.which("cc") ?? Bun.which("clang") ?? Bun.which("gcc");
    if (compiler) {
      const staticBuild = Bun.spawnSync([compiler, "-static", "-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", posixSource, "-o", helper]);
      if (staticBuild.exitCode === 0) return { bytes: await readFile(helper), target };
      const dynamicBuild = Bun.spawnSync([compiler, "-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", posixSource, "-o", helper]);
      if (dynamicBuild.exitCode === 0) return { bytes: await readFile(helper), target };
    }
  } else if (process.platform === "darwin" || process.platform === "win32") {
    try {
      buildProcessHelper(helper);
      return { bytes: await readFile(helper), target };
    } catch {}
  }
  const prebuilt = join(import.meta.dir, `../Chrona/packages/process/bin/${target}/chrona-process-guardian${process.platform === "win32" ? ".exe" : ""}`);
  try {
    await access(prebuilt, constants.R_OK);
    return { bytes: await readFile(prebuilt), target };
  } catch {}
  return { bytes: Buffer.alloc(0), target: "none" };
}

export async function buildDaemon(outdir: string) {
  await mkdir(outdir, { recursive: true });
  const work = await mkdtemp(join(outdir, ".build-daemon-"));
  try {
    const posixSource = await readFile(join(import.meta.dir, "../Chrona/packages/process/native/guardian.c"), "utf8");
    const guardian = await findOrBuildGuardian(work);
    const extension = await Bun.build({
      entrypoints: [join(import.meta.dir, "../chrona-module-pi/adapter/resources/chrona-tools.ts")], target: "node",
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
  const manifest = providerManifest({ name: "remote", description: "Remote Pi providers for Chrona Chat", entry: "index.ts", tests: ["test-entry.ts"],
    keepAlive: true, activated: true, uses: ["agent.register", "runtime-callback.event", "tool-delegation.invoke", "secrets.get", "web.page-set"],
    effects: ["network"], data: { schema: 1 }, secrets: ["remote_provider_tokens"] }, endpoints);
  await writeFile(join(outdir, "module.json"), JSON.stringify(manifest, null, 2) + "\n");
  const page = await buildChronaPage({ entry: join(import.meta.dir, "settings-ui.tsx"), module: "remote" });
  await writeFile(join(outdir, "settings.js"), page.javascript);
  const runtime = await Bun.build({ entrypoints: [join(import.meta.dir, "runtime.ts"), join(import.meta.dir, "material-test.ts")],
    outdir, target: "bun", external: ["chrona"], minify: true });
  if (!runtime.success) throw new AggregateError(runtime.logs, "Remote module build failed");
  await writeFile(join(outdir, "index.ts"), 'import "./runtime.js";\n');
  await writeFile(join(outdir, "test-entry.ts"), 'import "./material-test.js";\n');
  await stageModuleMaterial(outdir, { artifacts: ["runtime.js", "material-test.js", "settings.js", "daemon.js"],
    build: { commands: ["bun run build"], toolchain: `Bun ${Bun.version}`, target: "bun" } });
}

if (import.meta.main) await buildModule(resolve(process.argv[2] ?? join(import.meta.dir, "dist", "module")));
