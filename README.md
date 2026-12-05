# Chrona Remote

Registers Pi providers running on remote hosts with Chrona. The build produces the module and a standalone Bun daemon used on the remote host.

Check out `Chrona`, `chrona-provider-kit`, and `chrona-module-pi` alongside this repository. Install the locked dependencies in each checkout. The daemon build uses the Chrona native process guardian and a C compiler where available.

```sh
bun install --frozen-lockfile
bun run typecheck
bun run build
bun test daemon.test.ts
```

The generated module material and `daemon.js` are under `dist/module/` by default.

`bun run test` runs the Bun suite, including the offline Chat/Remote integration. Build Remote first and keep `chrona-module-chat` alongside this repository.

`bun run test:browser` runs the registered Web/Chat flow against temporary SQLite and loopback services with a synthetic provider. It also needs built module materials in the sibling `chrona-module-web` and `chrona-module-chat` directories.

```sh
bun --bun playwright install chromium
bun run test:browser --list
bun run test:browser
```

To use an installed Chrome explicitly, run `CHRONA_TEST_CHROME=/absolute/path/to/google-chrome bun run test:browser`.
