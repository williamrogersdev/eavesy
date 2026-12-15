// Replay the committed Codex edit without rewriting files in the checkout.
import assert from 'node:assert/strict';

export async function captureStudio(browser) {
  const page = await browser.newPage();
  const snapshots = {};
  try {
    await page.goto(new URL('./index.html', import.meta.url).href);
    for (const width of [390, 799, 800, 1040]) {
      await page.setViewportSize({ width, height: 1500 });
      const workspace = page.locator('.workspace');
      const shots = [];
      for (const enabled of [false, true]) {
        await page.evaluate(on => {
          const sheet = document.querySelector('link[href="changes.css"]')?.sheet;
          if (!sheet) throw new Error('Studio changes.css did not load');
          sheet.disabled = !on;
        }, enabled);
        const metrics = await page.locator('aside').evaluate(el => ({
          width: el.offsetWidth,
          padding: parseFloat(getComputedStyle(el).paddingBottom),
          gap: el.getBoundingClientRect().bottom - el.querySelector('.settings').getBoundingClientRect().bottom,
        }));
        if (width >= 800) {
          assert.equal(metrics.width, enabled ? 198 : 300);
          if (enabled) assert.ok(Math.abs(metrics.gap - metrics.padding) < 1);
          else assert.ok(metrics.gap > metrics.padding + 1);
        }
        shots.push(await workspace.screenshot());
      }
      if (width < 800) assert.ok(shots[0].equals(shots[1]), 'Mobile pixels changed at ' + width);
      snapshots[width] = shots.map(buffer => 'data:image/png;base64,' + buffer.toString('base64'));
    }
    return snapshots;
  } finally {
    await page.close();
  }
}
