import { daemon } from "./daemon-release.ts";

export const buildConfig = {
  "steps": [
    {
      "type": "bun",
      "target": "linux-x64",
      "toolchain": "1.4.5",
      "entry": "runtime.ts",
      "inputs": [
        "application.ts",
        "bun.lock",
        "daemon-release.ts",
        "hosts-config.ts",
        "maintenance.ts",
        "package.json",
        "patches/provider-kit-0.3.1.patch",
        "runtime.ts",
        "schema.ts",
        "updates.ts"
      ],
      "outputs": ["index.ts"]
    },
    {
      "type": "bun",
      "target": "linux-x64",
      "toolchain": "1.4.5",
      "entry": "material-test.ts",
      "inputs": [
        "application.ts",
        "bun.lock",
        "daemon-release.ts",
        "hosts-config.ts",
        "maintenance.ts",
        "material-test.ts",
        "package.json",
        "patches/provider-kit-0.3.1.patch",
        "schema.ts",
        "updates.ts"
      ],
      "outputs": ["material-test.ts"]
    },
    {
      "type": "bun",
      "target": "linux-x64",
      "toolchain": "1.4.5",
      "entry": "launcher-cli.ts",
      "inputs": [
        "bun.lock",
        "launcher-cli.ts",
        "launcher.ts",
        "maintenance.ts",
        "package.json",
        "patches/provider-kit-0.3.1.patch"
      ],
      "outputs": ["launcher.js"]
    },
    {
      "type": "bun",
      "target": "linux-x64",
      "toolchain": "1.4.5",
      "entry": "prepare-launcher.ts",
      "inputs": [
        "bun.lock",
        "package.json",
        "patches/provider-kit-0.3.1.patch",
        "prepare-launcher.ts"
      ],
      "outputs": ["prepare-launcher.ts"]
    }
  ],
  "assets": [
    daemon,
    {
      "path": "LICENSE",
      "sha256": "ec698798d97e2fdf85077e23eca23ec4ab31f3c205d7d84ffb8b686a4b4069e7"
    },
    {
      "path": "THIRD-PARTY-NOTICES.txt",
      "sha256": "47232c1d90ae5e192320cc3ff7bd15769f19ea582bfbf0e900edc2ac66490b1c"
    }
  ]
};
