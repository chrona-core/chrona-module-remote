import { daemon } from "./daemon-release.ts";

const bunStep = { type: "bun", target: "linux-x64", toolchain: "1.4.5" };
const dependencies = ["bun.lock", "package.json", "patches/provider-kit-0.3.1.patch"];
const providerInputs = [
  ...dependencies, "application.ts", "daemon-release.ts", "hosts-config.ts", "maintenance.ts", "schema.ts", "updates.ts",
];

export const buildConfig = {
  steps: [
    {
      ...bunStep,
      entry: "runtime.ts",
      inputs: [...providerInputs, "runtime.ts"],
      outputs: ["index.ts"],
    },
    { ...bunStep, entry: "migrate.ts", inputs: [...dependencies, "migrate.ts", "export-hosts.ts", "hosts-config.ts", "maintenance.ts"], outputs: ["migrate.ts"] },
    {
      ...bunStep,
      entry: "material-test.ts",
      inputs: [...providerInputs, "material-test.ts"],
      outputs: ["material-test.ts"],
    },
    {
      ...bunStep,
      entry: "launcher-cli.ts",
      inputs: [...dependencies, "launcher-cli.ts", "launcher.ts", "maintenance.ts"],
      outputs: ["launcher.js"],
    },
    {
      ...bunStep,
      entry: "prepare-launcher.ts",
      inputs: [...dependencies, "prepare-launcher.ts"],
      outputs: ["prepare-launcher.ts"],
    },
  ],
  assets: [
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
