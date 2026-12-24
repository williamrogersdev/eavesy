import { defineConfig } from '@playwright/test';

const baseURL = 'http://127.0.0.1:1421';

/** The desktop panel's own page, on its browser stand-in for the native side (`?mock`). */
export default defineConfig({
  testDir: './test/launcher',
  fullyParallel: true,
  workers: 2,
  timeout: 20_000,
  reporter: 'line',
  use: {
    baseURL,
    // CHROMIUM_PATH names a browser already on the machine; without it Chrome is used.
    ...(process.env.CHROMIUM_PATH ? { launchOptions: { executablePath: process.env.CHROMIUM_PATH } } : { channel: 'chrome' }),
    screenshot: 'only-on-failure',
  },
  projects: [
    // DEFAULT_SIZE in desktop/src-tauri/src/panel.rs, and the panel pulled taller.
    { name: 'opening size', use: { viewport: { width: 420, height: 440 } } },
    { name: 'taller', use: { viewport: { width: 420, height: 620 } } },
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
