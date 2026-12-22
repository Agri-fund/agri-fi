import { defineConfig, devices } from '@playwright/test';

/**
 * Read environment variables from file.
 * https://github.com/motdotla/dotenv
 */
// require('dotenv').config();

/**
 * See https://playwright.dev/docs/test-configuration.
 */
export default defineConfig({
  testDir: './tests',
  /* Needs the mock backend — run via playwright.invest.config.ts */
  testIgnore: ['**/investment-flow.spec.ts', '**/cooling-off-cancel.spec.ts'],
  /* Virtualization browser measurements (10,000-row datasets) */
  testMatch: ['**/*.spec.ts', '**/virtualization-measurements.spec.ts'],
  /* Run tests in files in parallel */
  fullyParallel: true,
  /* Fail the build on CI if you accidentally left test.only in the source code. */
  forbidOnly: !!process.env.CI,
  /* Retry on CI only */
  retries: process.env.CI ? 2 : 0,
  /* Opt out of parallel tests on CI. */
  workers: process.env.CI ? 1 : undefined,
  /* Reporter to use. See https://playwright.dev/docs/test-reporters */
  reporter: [
    ['html'],
    ['list'],
  ],
  /* Shared settings for all the projects below. See https://playwright.dev/docs/api/class-testoptions. */
  use: {
    /* Base URL to use in actions like `await page.goto('/')`. */
    baseURL: 'http://localhost:3000',
    /* Collect trace when retrying the failed test. See https://playwright.dev/docs/trace-viewer */
    trace: 'on-first-retry',
  },

  /* Configure projects for major browsers */
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },

    {
      name: 'firefox',
      use: { ...devices['Desktop Firefox'] },
    },

    {
      name: 'webkit',
      use: { ...devices['Desktop Safari'] },
    },

    /* Test against mobile viewports. */
    {
      name: 'Mobile Chrome',
      use: { ...devices['Pixel 5'] },
    },
    {
      name: 'Mobile Safari',
      use: { ...devices['iPhone 12'] },
    },

    /**
     * iOS Safari 15 simulation project
     *
     * Uses the iPhone 12 device profile (Mobile Safari user-agent + 390×844 viewport)
     * to simulate the rendering environment on iOS 14/15. WASM is disabled at the
     * test level via page.addInitScript() in pdf-viewer.spec.ts, matching the actual
     * behaviour of iOS Safari 15 and below with react-pdf's WASM worker.
     */
    {
      name: 'iOS Safari 15 (WASM disabled)',
      use: {
        ...devices['iPhone 12'],
        // Override the user-agent to reflect iOS 15 / Safari 15 more precisely.
        // The UA string matches a real iPhone running iOS 15.6.
        userAgent:
          'Mozilla/5.0 (iPhone; CPU iPhone OS 15_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.6 Mobile/15E148 Safari/604.1',
      },
    },

    /**
     * Cross-timezone projects for date-only display tests (#1526).
     *
     * Each project pins the browser timezone so date-only values are verified
     * against UTC, a negative offset, a positive offset, and DST boundaries.
     */
    {
      name: 'timezone-utc',
      testMatch: ['**/date-only-timezone.spec.ts'],
      use: {
        ...devices['Desktop Chrome'],
        timezoneId: 'UTC',
      },
    },
    {
      name: 'timezone-america-los-angeles',
      testMatch: ['**/date-only-timezone.spec.ts'],
      use: {
        ...devices['Desktop Chrome'],
        timezoneId: 'America/Los_Angeles',
      },
    },
    {
      name: 'timezone-america-new-york',
      testMatch: ['**/date-only-timezone.spec.ts'],
      use: {
        ...devices['Desktop Chrome'],
        timezoneId: 'America/New_York',
      },
    },
    {
      name: 'timezone-europe-berlin',
      testMatch: ['**/date-only-timezone.spec.ts'],
      use: {
        ...devices['Desktop Chrome'],
        timezoneId: 'Europe/Berlin',
      },
    },
    {
      name: 'timezone-pacific-auckland',
      testMatch: ['**/date-only-timezone.spec.ts'],
      use: {
        ...devices['Desktop Chrome'],
        timezoneId: 'Pacific/Auckland',
      },
    },

    /**
     * Offline mutation projects (#1527): reconnect, conflict and cancellation.
     */
    {
      name: 'offline-mutations',
      testMatch: ['**/offline-mutations.spec.ts'],
      use: {
        ...devices['Desktop Chrome'],
        // Offline tests drive connectivity via context.setOffline().
        serviceWorkers: 'allow',
      },
    },

    /**
     * Cooling-off cancellation flow (#1352): runs against the mock backend
     * with a deterministic clock so the countdown and expiry states are stable.
     */
    {
      name: 'cooling-off-cancel',
      testMatch: ['**/cooling-off-cancel.spec.ts'],
      use: {
        ...devices['Desktop Chrome'],
      },
    },

    /**
     * Wallet autofill / password-manager protection (#1539).
     */
    {
      name: 'wallet-autofill',
      testMatch: ['**/wallet-autofill.spec.ts'],
      use: {
        ...devices['Desktop Chrome'],
      },
    },

    /**
     * Print visual projects (#1528): portrait and landscape page output.
     */
    {
      name: 'print-portrait',
      testMatch: ['**/print-layouts.spec.ts'],
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 816, height: 1056 },
      },
    },
    {
      name: 'print-landscape',
      testMatch: ['**/print-layouts.spec.ts'],
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1056, height: 816 },
      },
    },
  ],

  /* Run your local dev server before starting the tests */
  webServer: {
    command: 'npm run dev',
    url: 'http://localhost:3000',
    reuseExistingServer: !process.env.CI,
    timeout: 120 * 1000,
  },

  /* Global timeout for all tests */
  timeout: 30 * 1000,

  /* Dedicated project for high-volume virtualization measurements */
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },

    {
      name: 'firefox',
      use: { ...devices['Desktop Firefox'] },
    },

    {
      name: 'webkit',
      use: { ...devices['Desktop Safari'] },
    },

    /* Test against mobile viewports. */
    {
      name: 'Mobile Chrome',
      use: { ...devices['Pixel 5'] },
    },
    {
      name: 'Mobile Safari',
      use: { ...devices['iPhone 12'] },
    },

    /**
     * iOS Safari 15 simulation project
     *
     * Uses the iPhone 12 device profile (Mobile Safari user-agent + 390×844 viewport)
     * to simulate the rendering environment on iOS 14/15. WASM is disabled at the
     * test level via page.addInitScript() in pdf-viewer.spec.ts, matching the actual
     * behaviour of iOS Safari 15 and below with react-pdf's WASM worker.
     */
    {
      name: 'iOS Safari 15 (WASM disabled)',
      use: {
        ...devices['iPhone 12'],
        // Override the user-agent to reflect iOS 15 / Safari 15 more precisely.
        // The UA string matches a real iPhone running iOS 15.6.
        userAgent:
          'Mozilla/5.0 (iPhone; CPU iPhone OS 15_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.6 Mobile/15E148 Safari/604.1',
      },
    },

    /**
     * Cooling-off cancellation flow (#1352): runs against the mock backend
     * with a deterministic clock so the countdown and expiry states are stable.
     */
    {
      name: 'cooling-off-cancel',
      testMatch: ['**/cooling-off-cancel.spec.ts'],
      use: {
        ...devices['Desktop Chrome'],
      },
    },

    /**
     * Wallet autofill / password-manager protection (#1539).
     */
    {
      name: 'wallet-autofill',
      testMatch: ['**/wallet-autofill.spec.ts'],
      use: {
        ...devices['Desktop Chrome'],
      },
    },

    /**
     * Virtualization measurement project: runs the 10,000-row deal and
     * investment table specs with a larger timeout and a fixed viewport so
     * scroll/filter restoration and performance assertions are deterministic.
     */
    {
      name: 'virtualization',
      testMatch: ['**/virtualization-measurements.spec.ts'],
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1440, height: 900 },
      },
      timeout: 120 * 1000,
    },
  ],
});
