import { createHash } from 'node:crypto';
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

// Offline preparation only. Service changes are deliberately left to the node operator.
export async function prepareLauncher(material: string, destination: string, override: string) {
  if (!isAbsolute(destination) || !/^\/[A-Za-z0-9_./-]+$/.test(destination)) throw Error('Use an absolute installation directory without systemd substitutions');
  const parent = await realpath(join(destination, '..'));
  if (join(parent, destination.split('/').at(-1)!) !== destination) throw Error('Choose a canonical installation directory');
  const source = await readFile(override, 'utf8');
  const lines = source.split(/\r?\n/).filter(line => /^ExecStart=.+/.test(line));
  if (lines.length !== 1 || !/^ExecStart=\/[\w./-]+\/bun +\/[\w./-]+\/daemon\.js +--/.test(lines[0]) || /\\$/.test(lines[0]))
    throw Error('Expected one single-line ExecStart with absolute Bun and daemon paths');
  const command = lines[0].replace(/ +\/[\w./-]+\/daemon\.js /, ` ${destination}/launcher.js `);
  const { artifacts } = JSON.parse(await readFile(join(material, 'chrona-material.json'), 'utf8')) as { artifacts: { path: string; sha256: string }[] };
  const files = await Promise.all(['launcher.js', 'daemon.js'].map(async path => {
    const bytes = await readFile(join(material, path));
    if (createHash('sha256').update(bytes).digest('hex') !== artifacts.find(item => item.path === path)?.sha256) throw Error(`Invalid ${path}`);
    return { path, bytes };
  }));
  await mkdir(destination, { mode: 0o700 });
  try {
    for (const file of files) await writeFile(join(destination, file.path), file.bytes, { flag: 'wx', mode: 0o600 });
    await writeFile(join(destination, 'zz-managed.conf'), `[Service]\nExecStart=\n${command}\n`, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    await rm(destination, { recursive: true, force: true });
    throw error;
  }
}

if (import.meta.main) {
  const [destination, override] = process.argv.slice(2);
  if (!destination || !override) throw Error('Usage: bun prepare-launcher.ts DESTINATION EXISTING_OVERRIDE');
  await prepareLauncher(import.meta.dir, destination, override);
  console.log('Prepared launcher and zz-managed.conf. No service changes applied.');
}
