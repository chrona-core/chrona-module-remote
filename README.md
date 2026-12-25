# Chrona Remote

Registers Pi and optional Codex providers running on remote hosts with Chrona. The package includes a separately released Bun daemon. Driver discovery, update state and run receipts use the private `provider` data tree. Tokens come from `remote_provider_tokens`.

## Host configuration

In the Remote module configuration, use the host slug as the key:

```ts
hosts: { nikki: { endpoint: "https://nikki.example" } }
```

The kernel passes this to Remote as `[{ slug: "nikki", endpoint: "https://nikki.example" }]`. The display name (`name`) defaults to the slug, `enabled` to `true`, and `updatePolicy` to `"manual"`. Validation keeps omitted fields out of the saved configuration. Configure the bearer token separately under the same slug in `remote_provider_tokens`.

## Pi launch configuration

Use a stable absolute path for `--pi`. New processes follow profile symlinks. Keep configuration writes in the host activation step. The launcher must support read-only version probes. Set these options in the supervising service environment. Changes to service variables require a new supervisor process.

- `CHRONA_PI_ENV` accepts comma-separated groups. The default is the minimal model environment. `development` adds user, Nix, XDG, shell and locale settings. `desktop` adds the user runtime, D-Bus and display variables. `ssh` and `proxy` independently opt into agent and proxy access. Grant only on trusted nodes.
- `CHRONA_PI_PATH` sets the user tool search path for normal Pi and model discovery. Use absolute trusted directories. Shell startup scripts do not run.
- `CHRONA_PI_CLEAN` selects the restricted Pi executable. Use an absolute path with model authentication and no injected extensions. Without this option the service assumes the main executable meets that requirement. The version file at `CHRONA_PI_VERSION_FILE` overrides `--pi-version` for the strict delegation pin. Keep it bound to the clean package.
- `CHRONA_PI_CATALOG` selects a model-only launcher. It defaults to the clean command, then the main executable. Include trusted model registrations here. Pi evaluates project trust and defaults in the approved working directory with automatic extensions disabled. Project-only model extensions require separate registration in the catalog launcher.

Test the connection in Remote settings to see the installed version, delegation compatibility, default model and missing tools. The bundled Bun patch carries the matching Provider Kit changes until a package upgrade.

Prepare the frozen dependencies and build the application with Chrona. The locked provider kit supplies the daemon sources and Pi extension.

```sh
chrona package prepare . --cache ../build-cache
chrona package build . ../release/remote --cache ../build-cache
```

Run `bun run typecheck` and `bun test` with the locked development dependencies and the independent packages under `../release/`.

### Linux daemon builds

Build on Linux x64 or arm64 for the matching architecture. The build embeds a native Chrona process guardian and checks that it can supervise a process on the build host. It fails before writing a new `daemon.js` if no matching guardian is usable.

- Set `CHRONA_PROCESS_HELPER` to the absolute path of an executable guardian to embed it. Otherwise the build uses `CC` if set, or looks for `musl-gcc`, `cc`, `clang`, then `gcc`. It tries static linking first and then dynamic linking. If the compiler is absent or its output is unusable, set `CHRONA_PROCESS_HELPER` to a guardian built for the host.
- For glibc deployments, build with a compatible toolchain and runtime, preferably on the oldest glibc version you deploy to. A dynamically linked guardian requires the same ELF interpreter path and compatible shared libraries on the daemon host. For distribution across different Linux environments, use a statically linked guardian and a Bun build compatible with the host's libc.
- For an existing bundle, `--guardian /absolute/path/to/chrona-process-guardian` overrides the embedded helper and takes precedence over the runtime `CHRONA_PROCESS_HELPER` setting. A bundle moved to a different Linux architecture needs a matching runtime helper or a native C compiler on that host to build one from the embedded source.

### Managed daemon updates

Install the matching `launcher.js` and `daemon.js` from a verified Remote release in a private, writable directory outside the project. Start Bun with the launcher path in place of the daemon path, keeping all existing arguments and the service environment. Run one supervisor per state directory. Direct daemon invocation remains supported without maintenance endpoints.

For a Linux user service with an existing single-line ExecStart override, run the following from the verified release directory. Use a new destination and the path to the effective override. This only prepares files.

```sh
bun prepare-launcher.ts /absolute/new/directory /absolute/current-override.conf
```

During an idle maintenance window, install the generated `zz-managed.conf` as the last override, reload the user service manager and restart the node. Check any dependent tunnel. Keep the old override and release until the new service passes its connection check. To undo the initial migration, remove only that new override during an idle window, reload and restart the original service. No routine release requires another service edit.

Before upgrading from schema 1, stop the application and run `bun export-hosts.ts <provider directory>` on its original resource. Copy the result into the module's `settings`. The offline migration transfers discovered drivers and keeps a digest until the declared hosts match. It never reads tokens. The kernel retains the original migration snapshot.

Remote settings support manual updates by default, reminders in settings, and automatic updates when idle. Test the connection to refresh a node immediately. The Web settings renderer must support collection row actions for the update, cancel and rollback buttons. The module checks hosts every 30 seconds. A saved request can finish after the browser closes. A node needs access to the official repository on raw.githubusercontent.com. Downloads are limited to 8 MiB, must match the installed release digest, and never use node credentials. If main has moved to a different daemon, update Remote first. The launcher itself stays pinned. Keep the authenticated node endpoint on a trusted network or use TLS. Treat its bearer credential as administrative access.

The daemon blocks new launches after staging and waits for outstanding operations on both drivers and in-flight calls. Cancel a queued change before cutover if an operation cannot settle. The candidate has 120 seconds to pass health checks and registration with Remote. Failure, missing confirmation or an interrupted trial restores the last confirmed version. Explicit rollback targets the previous verified file. Failed, cancelled and rolled-back targets require manual retry or a new release. The last 12 events are retained locally, with the most recent four visible in settings. Releases and session data are retained. No updater endpoint accepts a download URL, executable, launch arguments or shell commands.

For a new daemon release, run `bun run release:daemon` with the frozen dependencies. Ship `daemon.js` and `daemon-release.ts` together. The application build uses that exact release and builds the launcher and its preparation tool from source.

### macOS daemon builds

Build on macOS with `cc` or set `CHRONA_PROCESS_HELPER` to the absolute path of a native guardian. The build verifies that the guardian can run Bun and confirm group shutdown. A bundle from another POSIX target can build the embedded guardian source on first launch, or use `--guardian` to supply the local helper.

On macOS, process shutdown evidence covers the supervised process group. If the daemon restarts before it records the turn outcome, that operation remains unconfirmed under its original ID.

Add `--codex /absolute/path/to/codex` to the remote daemon's existing arguments. Codex uses the daemon user’s Codex configuration and authentication. After updating the Remote module and daemon, save the host in Remote settings to register `remote-<slug>-codex` alongside Pi. Codex supports streamed replies to text and image prompts, model selection, turn steering and interruption, and resuming a conversation. Its native tools use a workspace-write sandbox with automatic rejection of approval requests. Image input requires a daemon that advertises Codex image support. On the daemon host, make Node.js available and add `native-plugin/` from the matching Chrona Codex release as a local Codex marketplace. In the daemon user's Codex profile, enable `chrona-turn@chrona-local` version `1.0.0` and trust its `UserPromptSubmit` hook in `/hooks`. For Nix-managed daemons, declare the plugin install and loading path in Nix. Each turn receives the current Run's authorized Chrona tools. Restricted delegation is unavailable for Codex.

`bun run test` runs the Bun suite, including the offline Chat/Remote integration. Build Remote first and keep `chrona-module-chat` alongside this repository.

`bun run test:browser` runs the registered Web/Chat flow against temporary SQLite and loopback services with a synthetic provider. It also needs built module materials in the sibling `chrona-module-web` and `chrona-module-chat` directories.

```sh
bun --bun playwright install chromium
bun run test:browser --list
bun run test:browser
```

To use an installed Chrome explicitly, run `CHRONA_TEST_CHROME=/absolute/path/to/google-chrome bun run test:browser`.
