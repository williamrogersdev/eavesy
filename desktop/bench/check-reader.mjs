// Run beside the launcher's Vite preview. Only generated silent audio and mock data.
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
const { chromium } = createRequire(new URL('../../web/package.json', import.meta.url))('@playwright/test');
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--mute-audio'] });
try {
  const page = await browser.newPage({ viewport: { width: 420, height: 620 }, colorScheme: 'dark' });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.setDefaultTimeout(5000);
  await page.goto((process.env.EAVESY_LAUNCHER_URL || 'http://127.0.0.1:1420') + '/?mock');
  const note = page.locator('[data-capture-id="r1"]');
  await note.waitFor();
  await page.evaluate(() => {
    const core = window.__TAURI__.core;
    const invoke = core.invoke;
    const bytes = new ArrayBuffer(44 + 16000 * 14);
    const view = new DataView(bytes);
    for (const [at, value] of [[0, 'RIFF'], [8, 'WAVEfmt '], [36, 'data']]) {
      new Uint8Array(bytes, at, value.length).set(new TextEncoder().encode(value));
    }
    for (const [at, value] of [[4, bytes.byteLength-8], [16,16], [20,65537], [24,8000], [28,16000], [32,1048578], [40,bytes.byteLength-44]]) view.setUint32(at,value,true);
    const url = URL.createObjectURL(new Blob([bytes], {type:'audio/wav'}));
    const convert = core.convertFileSrc;
    core.convertFileSrc = path => path === 'sample' ? url : convert(path);
    core.invoke = async (cmd, args) => {
      if (cmd === 'capture_media' && args.id === 'r1') return 'sample';
      if (cmd === 'original_transcript') return 'Original wording';
      const result = await invoke(cmd, args);
      if (cmd === 'list_recordings') for (const row of result.items) {
        if (row.id === 'r1') row.transcript = '[00:00:00] Send Priya the revised onboarding deck before Thursday.\n\n[00:00:06] Check whether the pricing page is final.';
      }
      return result;
    };
    window.__evMock.refreshHistory();
  });
  await note.getByText(/Send Priya/).first().click();
  const dialog = page.locator('dialog.ev-reader');
  const click = name => dialog.getByRole('button', { name, exact:true }).click();
  await dialog.getByLabel('Playback speed').selectOption('1.25');
  await dialog.getByText('0:06').click();
  assert.equal(await dialog.getByLabel('Playback speed').inputValue(), '1.25');
  await dialog.getByRole('button', {name:'Pause',exact:true}).waitFor();
  await click('Pause');
  await dialog.getByLabel('Playback speed').selectOption('1.5');
  await dialog.getByLabel('Find in note').fill('pricing');
  await dialog.getByLabel('Find in note').press('Enter');
  await dialog.locator('[data-active=true] mark').waitFor();
  await click('Pause');
  await click('Copy text');
  assert.match(await page.evaluate(() => window.__evMock.copiedText), /pricing page/);
  if (process.env.READER_SCREENSHOT) await page.screenshot({path:process.env.READER_SCREENSHOT});
  assert.ok((await dialog.boundingBox()).height < 510, 'short notes fit their contents');
  await click('Original');
  await dialog.getByText('Original wording').waitFor();
  await click('Show current');
  await click('Play audio');
  await click('Keep player in history');
  await page.getByRole('button',{name:'Stop playback'}).click();
  await note.getByText(/Send Priya/).first().click();
  await click('Edit transcript');
  await page.locator('.ev-correction textarea').waitFor();
  await page.keyboard.press('Escape');
  await click('Back');
  await page.setViewportSize({width:920,height:720});
  await page.goto((process.env.EAVESY_LAUNCHER_URL || 'http://127.0.0.1:1420') + '/settings.html?mock');
  await page.getByRole('button', {name:'Recording', exact:true}).click();
  const mode = page.getByLabel('Dictation speed', {exact:true});
  await mode.selectOption('instant');
  await page.getByText(/Use on-device words/).waitFor();
  await mode.selectOption('balanced');
  await page.getByText(/Allow up to 0.9/).waitFor();
  await mode.selectOption('polished');
  await page.getByText(/Wait for your full writing style/).waitFor();
  assert.deepEqual(errors, []);
  console.log('Reader playback, search, copy, comparison, mini-player and editing passed.');
} finally { await browser.close(); }
