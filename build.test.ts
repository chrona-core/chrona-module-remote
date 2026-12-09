import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildProcessHelper } from "../Chrona/packages/process/scripts/build-helper";

const linux = process.platform === "linux";
const buildScript = join(import.meta.dir, "build.ts");
const buildProbe = (script: string, outdir: string, env: Record<string, string>) => Bun.spawnSync([
  process.execPath, "--no-env-file", "-e", `import { buildDaemon } from ${JSON.stringify(script)}; await buildDaemon(${JSON.stringify(outdir)});`,
], { env });

test.skipIf(!linux)("[REMOTE-017] daemon build fails without a compiler or matching prebuilt guardian", async () => {
  const root = await mkdtemp(join(tmpdir(), "chrona-remote-build-missing-"));
  try {
    // Reuse source inputs while omitting Chrona's optional locally built bin directory.
    const remote = join(root, "remote"), processDir = join(root, "Chrona", "packages", "process");
    const outdir = join(root, "out"), workspace = dirname(import.meta.dir);
    await mkdir(remote);
    await mkdir(processDir, { recursive: true });
    for (const source of ["native", "scripts", "src"]) {
      await symlink(join(workspace, "Chrona", "packages", "process", source), join(processDir, source));
    }
    for (const repo of ["chrona-provider-kit", "chrona-module-pi"]) {
      await symlink(join(workspace, repo), join(root, repo));
    }
    await symlink(join(import.meta.dir, "schema.ts"), join(remote, "schema.ts"));
    await writeFile(join(remote, "build.ts"), await readFile(buildScript));
    const result = buildProbe(join(remote, "build.ts"), outdir, { PATH: root });
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain(`No matching process guardian for linux-${process.arch}`);
    expect(result.stderr.toString()).toContain("CHRONA_PROCESS_HELPER");
    expect(await readdir(outdir)).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.skipIf(!linux)("[REMOTE-017] daemon build embeds a matching explicit helper and rejects a different architecture", async () => {
  const root = await mkdtemp(join(tmpdir(), "chrona-remote-build-explicit-"));
  try {
    const helper = buildProcessHelper(join(root, "guardian"));
    const bytes = await readFile(helper), outdir = join(root, "out");
    const env = { PATH: root, CHRONA_PROCESS_HELPER: helper };
    const result = buildProbe(buildScript, outdir, env);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(await readFile(join(outdir, "daemon.js"), "utf8")).toContain(bytes.toString("base64"));

    // Change e_machine and keep the rest of the real executable intact.
    bytes.writeUInt16LE(process.arch === "x64" ? 183 : 62, 18);
    await writeFile(helper, bytes);
    const failedOutdir = join(root, "rejected");
    const failure = buildProbe(buildScript, failedOutdir, env);
    expect(failure.exitCode).not.toBe(0);
    expect(failure.stderr.toString()).toContain(`Guardian must be a matching linux-${process.arch} ELF executable`);
    expect(await readdir(failedOutdir)).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "darwin")("[REMOTE-017] daemon build requires a verified macOS group stop from the embedded helper", async () => {
  const root = await mkdtemp(join(tmpdir(), "chrona-remote-build-darwin-"));
  try {
    const helper = buildProcessHelper(join(root, "guardian"));
    const outdir = join(root, "out");
    const env = { PATH: root, CHRONA_PROCESS_HELPER: helper };
    const result = buildProbe(buildScript, outdir, env);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(await readFile(join(outdir, "daemon.js"), "utf8")).toContain((await readFile(helper)).toString("base64"));

    // A program that exits successfully without a guardian record cannot prove stop.
    await writeFile(helper, "#!/bin/sh\nexit 0\n");
    const failedOutdir = join(root, "rejected");
    const failure = buildProbe(buildScript, failedOutdir, env);
    expect(failure.exitCode).not.toBe(0);
    expect(failure.stderr.toString()).toContain("Process stop unknown");
    expect(await readdir(failedOutdir)).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
