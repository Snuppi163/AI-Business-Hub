import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './tests/e2e',
  globalSetup: './tests/e2e/setup.ts',
  timeout: 50_000,
  workers: 1,
  reporter: 'list',
  use: {
    browserName: 'chromium',
    hasTouch: true,
    colorScheme: 'light',
    launchOptions: {
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
})
