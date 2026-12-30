import { defineConfig } from '@playwright/test';

const baseURL = 'http://127.0.0.1:1421';

/**
 * A time zone where it's around noon now. The stand-in's captures are minutes to hours old, so just after
 * midnight they'd split into Today and Yesterday, and the extra heading moves every row. (Etc/GMT-3 is UTC+3.)
 */
const ahead = 12 - new Date().getUTCHours();
const timezoneId = `Etc/GMT${ahead > 0 ? '-' : '+'}${Math.abs(ahead)}`;

/** The desktop panel's own page, on its browser stand-in for the native side (`?mock`). */
export default defineConfig({
  testDir: './test/launcher',
  fullyParallel: true,
  workers: 2,
  timeout: 20_000,
  reporter: 'line',
  use: {
    baseURL,
    timezoneId,
    // CHROMIUM_PATH names a browser already on the machine; without it Chrome is used.
    ...(process.env.CHROMIUM_PATH ? { launchOptions: { executablePath: process.env.CHROMIUM_PATH } } : { channel: 'chrome' }),
    screenshot: 'only-on-failure',
  },
  projects: [
    // DEFAULT_SIZE in desktop/src-tauri/src/panel.rs, and the panel made short.
    { name: 'opening size', use: { viewport: { width: 420, height: 700 } } },
    { name: 'short', use: { viewport: { width: 420, height: 440 } } },
  ],
  webServer: {
    command: 'bunx vite --host 127.0.0.1 --port 1421 --strictPort',
    cwd: '../desktop/launcher-ui',
    env: { PORT: '1421' },
    url: `${baseURL}/?mock`,
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
  },
});
