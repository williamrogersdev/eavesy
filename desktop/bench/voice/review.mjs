// Run with Node after installing web and launcher-ui dependencies.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createServer } from '../../launcher-ui/node_modules/vite/dist/node/index.js';
const { chromium } = createRequire(new URL('../../../web/package.json', import.meta.url))('@playwright/test');
const root = fileURLToPath(new URL('../../launcher-ui/', import.meta.url));
const port = Number(process.env.VOICE_PREVIEW_PORT || 15748);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('VOICE_PREVIEW_PORT must be an integer from 1 to 65535');
const server = await createServer({ root, server: { host: '127.0.0.1', port, strictPort: true } });
let browser;
try {
  await server.listen();
  console.log('Voice preview', process.pid, root, server.resolvedUrls.local[0]);
  browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_BIN });
  const page = await browser.newPage({ viewport: { width: 980, height: 800 } });
  page.setDefaultTimeout(12000);
  page.on('pageerror', error => console.error(error.message));
  const base = server.resolvedUrls.local[0];
  await page.goto(base + 'settings.html?mock&signedout');
  await page.locator('button[data-group="recording"]').click();
  await page.getByText('Dictation', { exact: true }).first().click();
  const mode = page.getByLabel('Eavesy Voice mode');
  assert.equal(await mode.inputValue(), 'dictate');
  for (const choice of ['clean', 'prompt', 'developer', 'showAndTell', 'recall', 'dictate']) {
    await mode.selectOption(choice);
    await page.waitForFunction(value => document.querySelector('[aria-label="Eavesy Voice mode"]')?.value === value, choice);
  }
  await mode.selectOption('developer');
  await page.getByText(/Local spellings and suggestions/).click();
  await page.getByLabel('Heard as').fill('UI settings, TSX');
  await page.getByLabel('Spell as').fill('ui/Settings.tsx');
  const spellings = page.locator('details').filter({ hasText: 'Local spellings and suggestions' });
  await spellings.getByRole('button', { name: 'Add', exact: true }).click();
  const saved = spellings.getByText('UI settings, TSX → ui/Settings.tsx');
  await saved.waitFor();
  await spellings.getByRole('button', { name: 'Forget', exact: true }).click();
  await saved.waitFor({ state: 'detached' });
  await page.setViewportSize({ width: 560, height: 700 });
  await page.goto(base + '?mock&signedout');
  await page.waitForFunction(() => !!window.__evMock);
  const review = (id, note) => page.evaluate(({ id, note }) => window.__evMock.reviewVoice({
    id, voice_mode: 'recall', voice_only: true, app_name: 'Eavesy Voice', voice_note: note,
    permissions: { screen: false, accessibility: false },
    references: [
      { title: 'Design review', date: 1700000000000, excerpt: 'Keep mobile unchanged.\n' + String.fromCharCode(96).repeat(3) + '\n# A title', screenshot: '/tmp/design.jpg' },
      { title: 'Other notes', date: 1700000000000, excerpt: 'Never include this.' },
    ],
  }), { id, note });
  await page.waitForFunction(() => document.querySelector('.ev-history'));
  await review('one', 'Original note');
  const ref = page.getByRole('switch', { name: /Design review/ });
  await ref.click();
  await review('two', 'Narrow the sidebar.');
  const note = page.locator('#ev-screen-context-note');
  await page.waitForFunction(() => document.querySelector('#ev-screen-context-note')?.value === 'Narrow the sidebar.');
  assert.equal(await ref.getAttribute('aria-checked'), 'false');
  await note.fill('Move Settings down.');
  await ref.click();
  await page.getByRole('button', { name: /Copy for Agent/ }).click();
  await page.waitForFunction(() => window.__evMock.copiedText);
  const copied = await page.evaluate(() => window.__evMock.copiedText);
  assert.match(copied, /^Move Settings down\./);
  assert.match(copied, /Keep mobile unchanged\./);
  assert.match(copied, /\/tmp\/design.jpg/);
  assert.doesNotMatch(copied, /Never include|Original note/);
  assert.ok(copied.includes(String.fromCharCode(96).repeat(4)));
  await page.goto(base + '?mock');
  await page.waitForSelector('.ev-history');
  await review('three', 'Review desktop.');
  await ref.click();
  await page.getByRole('switch', { name: /Sync to Eavesy Cloud/ }).click();
  await page.getByRole('button', { name: /Copy for Agent/ }).click();
  await page.waitForFunction(() => window.__evMock.copiedText);
  const synced = await page.evaluate(() => window.__evMock.copiedText);
  assert.match(synced, /Keep mobile unchanged/);
  assert.doesNotMatch(synced, /design.jpg|Never include/);
  console.log('Passed mode choices, draft isolation, reference opt-in, Markdown fencing and synced path omission');
} finally {
  await browser?.close();
  await server.close();
}
