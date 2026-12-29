// Run against synthetic pages only. The profile never contacts a provider.
import { chromium } from '@playwright/test';
import { strict as assert } from 'node:assert';
import { resolve } from 'node:path';
const folder = resolve('public/memory-companion');
const context = await chromium.launchPersistentContext('', {
  channel: 'chromium',
  executablePath: process.env.CHROMIUM_BINARY,
  headless: true,
  args: ['--disable-extensions-except=' + folder, '--load-extension=' + folder],
});
try {
  await context.route(/^https:\/\//, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<details><form id="memory-import"><input name="client"><input name="topic"><textarea name="text"></textarea></form></details>',
    }),
  );
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  const page = await context.newPage();
  const sites = ['claude.ai/chat', 'chatgpt.com/c', 'gemini.google.com/app', 'grok.com/c'];
  for (const [i, site] of sites.entries()) {
    await page.goto('https://' + site + '/fixture-' + i);
    assert.equal(await page.locator('#memory-import').count(), 1);
    for (let j = 0; j < 60; j++) {
      const count = await worker.evaluate(
        async () => Object.keys(await globalThis.chrome.storage.local.get(null)).length,
      );
      if (count === i + 1) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  const popup = await context.newPage();
  await popup.goto(worker.url().split('/background.js')[0] + '/popup.html');
  const counts = popup.locator('#counts');
  await counts.locator('p').first().waitFor();
  assert.deepEqual(await counts.locator('p').allTextContents(), [
    'Claude · 1',
    'ChatGPT · 1',
    'Gemini · 1',
    'Grok · 1',
  ]);
  const records = await worker.evaluate(() => globalThis.chrome.storage.local.get(null));
  assert(!JSON.stringify(records).includes('fixture'));
  await popup.locator('#clear').click();
  await popup.getByText('Claude · 0').waitFor();
  await worker.evaluate(() =>
    globalThis.chrome.storage.session.set({
      draft: { key: 'fixture', client: 'Claude', text: 'Synthetic handoff', expires: Date.now() + 60000 },
    }),
  );
  await page.goto('https://eavesy.com/app/memory#handoff-fixture');
  await page.bringToFront();
  await page.locator('textarea').waitFor({ timeout: 5000 });
  assert.equal(await page.locator('textarea').inputValue(), 'Synthetic handoff');
  assert.equal(await page.locator('[name=client]').inputValue(), 'Claude');
  assert.deepEqual(await worker.evaluate(() => globalThis.chrome.storage.session.get('draft')), {});
  console.log('Four distinct chat routes, hashed local counts, clearing and one-use draft passed.');
} finally {
  await context.close();
}
