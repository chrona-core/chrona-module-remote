# Chrona Remote

Registers Pi and optional Codex providers running on remote hosts with Chrona. The build produces the module and a standalone Bun daemon used on the remote host.

Check out `Chrona`, `chrona-provider-kit`, and `chrona-module-pi` alongside this repository. Install the locked dependencies in each checkout.

```sh
bun install --frozen-lockfile
bun run typecheck
bun run build
bun test daemon.test.ts
```

The generated module material and `daemon.js` are under `dist/module/` by default.

### Linux daemon builds

Build on Linux x64 or arm64 for the matching architecture. The build embeds a native Chrona process guardian and checks that it can supervise a process on the build host. It fails before writing a new `daemon.js` if no matching guardian is usable.

- Set `CHRONA_PROCESS_HELPER` to the absolute path of an executable guardian to embed it. Otherwise the build uses `CC` if set, or looks for `musl-gcc`, `cc`, `clang`, then `gcc`. It tries static linking first and then dynamic linking. If the compiler is absent or its output is unusable, the build tries Chrona's `packages/process/bin/linux-<arch>/chrona-process-guardian`.
- For glibc deployments, build with a compatible toolchain and runtime, preferably on the oldest glibc version you deploy to. A dynamically linked guardian requires the same ELF interpreter path and compatible shared libraries on the daemon host. For distribution across different Linux environments, use a statically linked guardian and a Bun build compatible with the host's libc.
- For an existing bundle, `--guardian /absolute/path/to/chrona-process-guardian` overrides the embedded helper and takes precedence over the runtime `CHRONA_PROCESS_HELPER` setting. A bundle moved to a different Linux architecture needs a matching runtime helper or a native C compiler on that host to build one from the embedded source.

### macOS daemon builds

Build on macOS with `cc` or set `CHRONA_PROCESS_HELPER` to the absolute path of a native guardian. The build verifies that the guardian can run Bun and confirm group shutdown. A bundle from another POSIX target can build the embedded guardian source on first launch, or use `--guardian` to supply the local helper.

On macOS, Pi and Codex wait for confirmed process-group shutdown to settle an active turn. A process that leaves the group is outside this proof. Pi resumes later turns from the saved session. If the daemon restarts before it records the turn outcome, that operation remains unconfirmed under its original ID.

Add `--codex /absolute/path/to/codex` to the remote daemon's existing arguments. Codex uses the daemon user’s Codex configuration and authentication. After updating the Remote module and daemon, save the host in Remote settings to register `remote-<slug>-codex` alongside Pi. Codex supports streamed replies to text and image prompts, model selection, turn steering and interruption, and resuming a conversation. Its native tools use a read-only sandbox with automatic rejection of approval requests. Image input requires a daemon that advertises Codex image support. Chrona tools and restricted delegation are unavailable for Codex.

`bun run test` runs the Bun suite, including the offline Chat/Remote integration. Build Remote first and keep `chrona-module-chat` alongside this repository.

`bun run test:browser` runs the registered Web/Chat flow against temporary SQLite and loopback services with a synthetic provider. It also needs built module materials in the sibling `chrona-module-web` and `chrona-module-chat` directories.

```sh
bun --bun playwright install chromium
bun run test:browser --list
bun run test:browser
```

To use an installed Chrome explicitly, run `CHRONA_TEST_CHROME=/absolute/path/to/google-chrome bun run test:browser`.
