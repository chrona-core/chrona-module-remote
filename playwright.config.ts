import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "integration",
  testMatch: "chat.browser-test.ts",
  outputDir: "node_modules/.cache/chrona-playwright/results",
  timeout: 90_000,
  use: {
    browserName: "chromium",
    launchOptions: { executablePath: process.env.CHRONA_TEST_CHROME },
    viewport: { width: 1440, height: 900 },
    locale: "en-US",
    serviceWorkers: "block",
    actionTimeout: 8_000,
    navigationTimeout: 8_000,
  },
});
