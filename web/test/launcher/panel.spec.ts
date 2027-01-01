import { expect, test, type Locator, type Page } from '@playwright/test';

/**
 * The panel as someone sees it: every step aims at a point on the screen and
 * types, the way a person or an agent working from screenshots does. A target
 * that is hidden, covered or off the edge fails the test instead of being
 * scrolled to or clicked through.
 */
async function press(page: Page, target: Locator): Promise<void> {
  await expect(target).toBeVisible();
  const view = page.viewportSize()!;
  let point = { x: 0, y: 0 };
  // Measured until it holds still: a scroll lands a frame or two after the wheel.
  await expect(async () => {
    const box = (await target.boundingBox())!;
    expect(box.x, 'on screen').toBeGreaterThanOrEqual(0);
    expect(box.x + box.width, 'on screen').toBeLessThanOrEqual(view.width);
    expect(box.y + box.height, 'on screen').toBeLessThanOrEqual(view.height);
    expect(Math.min(box.width, box.height), 'big enough to hit').toBeGreaterThanOrEqual(24);
    point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    expect(await target.evaluate((node, at) => node.contains(document.elementFromPoint(at.x, at.y)), point), 'not covered').toBe(true);
  }).toPass({ timeout: 2_000 });
  await page.mouse.click(point.x, point.y);
}

/** Puts words on the clipboard event a paste sends. */
async function paste(page: Page, text: string): Promise<void> {
  await page.evaluate((words) => {
    const data = new DataTransfer();
    data.setData('text/plain', words);
    document.activeElement?.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, text);
}

const tab = (page: Page, name: string) => page.getByRole('group', { name: 'Panel view' }).getByRole('button', { name });
const filter = (page: Page, name: string) => page.getByRole('group', { name: 'Show' }).getByRole('button', { name });
const note = (page: Page) => page.getByRole('textbox', { name: 'New note, or paste or drop a file' });
const row = (page: Page, name: string | RegExp) => page.getByRole('article', { name });

test.beforeEach(async ({ page }) => {
  await page.goto('/?mock');
  await expect(row(page, /^Voice note, Remind me/)).toBeVisible();
});

test('every filter can be reached at the size the panel opens at, and says what search covers', async ({ page }) => {
  const filters: [string, string][] = [
    ['Voice', 'Search voice notes'], ['Meetings', 'Search meetings'], ['Screens', 'Search screens'],
    ['Notes', 'Search notes'], ['Favorites', 'Search favorites'], ['All', 'Search all captures'],
  ];
  for (const [name, scope] of filters) {
    await press(page, filter(page, name));
    await expect(filter(page, name)).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByPlaceholder(scope)).toBeVisible();
    // Only captures of the kind that was asked for stay in the list.
    if (name !== 'All' && name !== 'Favorites') {
      await expect(page.locator(`.ev-row[data-kind="${name.toLowerCase()}"]`).first()).toBeVisible();
      await expect(page.locator(`.ev-row:not([data-kind="${name.toLowerCase()}"])`)).toHaveCount(0);
    }
  }
});

test('Enter on a control inside a picked capture works that control, and opens nothing', async ({ page }) => {
  await press(page, filter(page, 'Notes'));
  await page.keyboard.press('ArrowDown');
  await expect(page.locator('.ev-row[aria-current="true"]')).toHaveCount(1);
  await page.getByRole('button', { name: 'Actions: Handoff: onboarding email' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('menuitem', { name: 'Open' })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('the recording project is named as a destination, not a filter', async ({ page }) => {
  await expect(page.getByText('Record to')).toBeVisible();
  await press(page, page.getByRole('button', { name: /^Record to: / }));
  await expect(page.getByText('Doesn’t filter the library', { exact: false })).toBeVisible();
});

test('a saved note shows itself past a filter that would hide it', async ({ page }) => {
  await press(page, filter(page, 'Meetings'));
  await expect(row(page, /^Voice note/)).toHaveCount(0);
  await press(page, note(page));
  await page.keyboard.type('Order more labels');
  await press(page, page.getByRole('button', { name: 'Save note' }));
  await expect(row(page, /^Note, Order more labels/)).toBeInViewport();
  await expect(row(page, /^Note, Order more labels/)).toHaveAttribute('aria-current', 'true');
  await expect(filter(page, 'All')).toHaveAttribute('aria-pressed', 'true');
});

test('the Notes filter stays on when a note is saved under it', async ({ page }) => {
  await press(page, filter(page, 'Notes'));
  await press(page, note(page));
  await page.keyboard.type('Order more labels');
  await page.keyboard.press('Enter');
  await expect(row(page, /^Note, Order more labels/)).toBeInViewport();
  await expect(filter(page, 'Notes')).toHaveAttribute('aria-pressed', 'true');
});

test('a long paste shows its words before it is saved, and Esc keeps it', async ({ page }) => {
  await press(page, note(page));
  await paste(page, Array.from({ length: 20 }, (_, i) => `Step ${i + 1} of the plan`).join('\n'));
  await expect(page.getByText('Step 1 of the plan')).toBeVisible();
  await expect(page.getByText('20 lines', { exact: false })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByText('Step 1 of the plan')).toBeVisible();
  await press(page, page.getByRole('button', { name: /^Edit the pasted text/ }));
  await expect(note(page)).toHaveValue(/^Step 1 of the plan\n/);
});

test('a screen context never traps the panel, and waits with what was written on it', async ({ page }) => {
  await press(page, page.getByRole('button', { name: /^Context/ }));
  const context = page.getByRole('region', { name: 'Screen context' });
  await expect(context).toBeVisible();
  await page.keyboard.type('Compare the plans');
  await expect(context.getByRole('button', { name: 'Copy for agent' })).toBeInViewport({ ratio: 1 });
  await press(page, tab(page, 'Ask Eavesy'));
  await expect(context).toBeHidden();
  await expect(tab(page, 'Ask Eavesy')).toHaveAttribute('aria-pressed', 'true');
  await press(page, tab(page, 'Library'));
  await press(page, page.getByRole('button', { name: 'Continue' }));
  await expect(context.getByRole('textbox')).toHaveValue('Compare the plans');
  // With words on it Esc only steps back.
  await page.keyboard.press('Escape');
  await expect(context).toBeHidden();
  await press(page, page.getByRole('button', { name: 'Discard' }));
  await expect(page.getByRole('button', { name: 'Continue' })).toHaveCount(0);
});

test('Esc drops a screen context nothing was written on', async ({ page }) => {
  await press(page, page.getByRole('button', { name: /^Context/ }));
  await expect(page.getByRole('region', { name: 'Screen context' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(tab(page, 'Library')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: 'Continue' })).toHaveCount(0);
});

test('a capture’s actions are in view without hovering, and its times line up', async ({ page }) => {
  const times = await page.locator('.ev-row .ev-rh-time').evaluateAll((nodes) => nodes.map((node) => Math.round(node.getBoundingClientRect().right)));
  expect(times.length).toBeGreaterThan(3);
  expect(new Set(times).size).toBe(1);
  await press(page, filter(page, 'Notes'));
  await expect(page.getByText('Saved by Claude Code')).toBeVisible();
  // In a short panel a second capture starts under the note bar: scrolled to, as anyone would.
  await page.locator('.ev-scroll').hover();
  await page.mouse.wheel(0, 400);
  await press(page, page.getByRole('button', { name: 'Actions: Handoff: onboarding email' }));
  await press(page, page.getByRole('menuitem', { name: 'Open' }));
  await expect(page.getByRole('dialog')).toContainText('Saved by Claude Code');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('no two buttons in the library share a name', async ({ page }) => {
  const names = await page.getByRole('button').evaluateAll((nodes) => nodes
    .filter((node) => node.checkVisibility())
    .map((node) => (node.getAttribute('aria-label') ?? node.textContent ?? '').trim()));
  expect(names.filter((name) => !name)).toEqual([]);
  expect(names.filter((name, i) => names.indexOf(name) !== i)).toEqual([]);
});

test('agent sessions open from the title bar', async ({ page }) => {
  await page.evaluate(() => {
    const core = (window as unknown as { __TAURI__: { core: { invoke: (name: string, args?: unknown) => Promise<unknown> } } }).__TAURI__.core;
    const invoke = core.invoke;
    core.invoke = (name, args) => { if (name === 'toggle_overview') document.title = 'sessions opened'; return invoke(name, args); };
  });
  await expect(page.getByText('Agents', { exact: true })).toBeVisible();
  await press(page, page.getByRole('button', { name: 'Agent sessions' }));
  await expect(page).toHaveTitle('sessions opened');
});

test('the clipboard, screenshots and downloads window leads back to the library', async ({ page }) => {
  await page.goto('/clipboard.html?mock&view=screenshots');
  await expect(page.getByRole('option').first()).toBeVisible();
  await page.evaluate(() => {
    const core = (window as unknown as { __TAURI__: { core: { invoke: (name: string, args?: unknown) => Promise<unknown> } } }).__TAURI__.core;
    const invoke = core.invoke;
    const calls: string[] = [];
    core.invoke = (name, args) => { if (name === 'show_launcher' || name === 'hide_clipboard') { calls.push(name); document.title = calls.join(','); } return invoke(name, args); };
  });
  await press(page, page.getByRole('button', { name: 'Library' }));
  await expect(page).toHaveTitle('show_launcher,hide_clipboard');
  // Tab moves between the views here, so the library has a key too.
  await page.keyboard.press('ControlOrMeta+1');
  await expect(page).toHaveTitle('show_launcher,hide_clipboard,show_launcher,hide_clipboard');
});

test('a screenshot or a clip goes on a ticket without leaving the panel', async ({ page }) => {
  await page.setViewportSize({ width: 760, height: 500 });
  await page.goto('/clipboard.html?mock&view=screenshots');
  await expect(page.getByRole('option').first()).toBeVisible();
  await page.evaluate(() => {
    const core = (window as unknown as { __TAURI__: { core: { invoke: (name: string, args?: unknown) => Promise<unknown> } } }).__TAURI__.core;
    const invoke = core.invoke;
    const calls: unknown[] = [];
    core.invoke = (name, args) => {
      const call = args as { method?: string; body?: unknown };
      if (name === 'hide_clipboard' || name === 'clipboard_save') calls.push(name);
      if (call?.method === 'POST') calls.push(call.body);
      (window as unknown as { calls: unknown[] }).calls = calls;
      return invoke(name, args);
    };
  });
  const calls = () => page.evaluate(() => (window as unknown as { calls: unknown[] }).calls);
  await page.keyboard.press('ControlOrMeta+t');
  const picker = page.getByRole('dialog', { name: 'Add to ticket' });
  await expect(picker.getByRole('option')).toHaveCount(2);
  await page.keyboard.type('invoice');
  await expect(picker.getByRole('option')).toHaveCount(2);
  await page.keyboard.press('Enter');
  await expect(page.getByRole('status')).toHaveText('Added to “Invoice export drops the last row”');
  expect(await calls()).toMatchObject([{ action: 'note', id: 'tsk_1', refs: [expect.stringMatching(/^cap_/)] }]);

  // Escape closes the picker, not the panel.
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await page.keyboard.press('ControlOrMeta+t');
  await page.keyboard.press('Escape');
  await expect(picker).toHaveCount(0);
  await press(page, page.getByRole('button', { name: 'Add to ticket' }));
  await page.keyboard.type('Dark mode');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('status')).toHaveText('Added to “Dark mode”');
  expect((await calls()).slice(1)).toMatchObject(['clipboard_save', { action: 'create', title: 'Dark mode', refs: [expect.stringMatching(/^cap_clip_/)] }]);
});

test('search waits for a pick before Enter opens anything, and says what it is doing', async ({ page }) => {
  await page.keyboard.press('/');
  await page.keyboard.type('onboarding');
  await page.keyboard.press('Enter');
  const status = page.getByRole('status').filter({ hasText: 'onboarding' });
  await expect(status).toContainText('3 results for “onboarding”');
  await expect(page.locator('.ev-row[aria-current="true"]')).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(status).toContainText('to pick one');
  await page.keyboard.press('ArrowDown');
  await expect(page.locator('.ev-row[aria-current="true"]')).toHaveCount(1);
  await expect(status).toContainText('to open');
  // Typing again lets go of the pick, so Enter searches once more.
  await page.keyboard.type(' email');
  await expect(status).toContainText('2 results for “onboarding email”');
  await expect(page.locator('.ev-row[aria-current="true"]')).toHaveCount(0);
});

/** Every list the panel asks for arrives this much later. */
async function slowLists(page: Page, ms: number): Promise<void> {
  await page.evaluate((delay) => {
    const core = (window as unknown as { __TAURI__: { core: { invoke: (name: string, args?: unknown) => Promise<unknown> } } }).__TAURI__.core;
    const invoke = core.invoke;
    core.invoke = async (name, args) => {
      if (name === 'list_recordings') await new Promise((done) => setTimeout(done, delay));
      return invoke(name, args);
    };
  }, ms);
}

test('↓ and Enter pressed before the results are here wait for them, and never touch the old list', async ({ page }) => {
  await slowLists(page, 500);
  await page.evaluate(() => {
    const opened: string[] = [];
    (window as unknown as { opened: string[] }).opened = opened;
    new MutationObserver(() => {
      const label = document.querySelector('[role="dialog"] h2')?.textContent;
      if (label && opened.at(-1) !== label) opened.push(label);
    }).observe(document.body, { childList: true, subtree: true });
  });
  await page.keyboard.press('/');
  await page.keyboard.type('handoff');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(page.getByText('Searching for “handoff”…')).toBeVisible();
  await expect(page.locator('.ev-row[aria-current="true"]')).toHaveCount(0);
  await expect(page.getByRole('dialog').getByRole('heading', { name: 'Handoff: onboarding email' })).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { opened: string[] }).opened)).toEqual(['Handoff: onboarding email']);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  // The keys are back where they were, and nothing opens by itself once the search is cleared.
  await expect(page.getByPlaceholder('Search all captures')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(row(page, /^Voice note, Remind me/)).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('↓ then ↑ before the results are here picks the first one, as it does on a loaded list', async ({ page }) => {
  await slowLists(page, 500);
  await page.keyboard.press('/');
  await page.keyboard.type('onboarding');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowUp');
  await expect(page.getByText('Searching for “onboarding”…')).toBeVisible();
  await expect(page.locator('.ev-row').first()).toHaveAttribute('aria-current', 'true');
});

test('a pick the filter hides is let go, and the line never offers to open nothing', async ({ page }) => {
  await page.keyboard.press('/');
  await page.keyboard.type('onboarding');
  const status = page.getByRole('status').filter({ hasText: 'onboarding' });
  await expect(status).toContainText('3 results');
  await page.keyboard.press('ArrowDown');
  await expect(status).toContainText('to open');
  await press(page, filter(page, 'Notes'));
  await expect(status).toContainText('2 results');
  await expect(status).toContainText('to pick one');
});

for (const [state, query, extra] of [
  ['signed in', '', []],
  ['signed out', 'signedout', ['Sign in']],
  ['with an update', 'update', ['Update']],
  ['signed out with an update', 'signedout&update', ['Update', 'Sign in']],
] as const) {
  test(`the title bar’s buttons stay clear of the tabs ${state}`, async ({ page }) => {
    await page.goto(`/?mock&${query}`);
    const end = page.locator('.ev-tb-end');
    await expect(end.getByRole('button')).toHaveCount(extra.length + 2);
    let edge = (await page.getByRole('group', { name: 'Panel view' }).boundingBox())!;
    for (const name of ['Agent sessions', ...extra, 'Settings and account']) {
      const button = end.getByRole('button', { name });
      const box = (await button.boundingBox())!;
      expect(box.x, name).toBeGreaterThanOrEqual(edge.x + edge.width);
      expect(await button.evaluate((node) => node.scrollWidth <= node.clientWidth), `${name}, whole label`).toBe(true);
      edge = box;
    }
    expect(edge.x + edge.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  });
}

test('the panel opens with several captures in view', async ({ page }, info) => {
  test.skip(info.project.name !== 'opening size', 'only at the size it opens at');
  // Midday: just after midnight, a heading for yesterday comes between these captures.
  await page.clock.setFixedTime(new Date(2026, 5, 10, 12));
  await page.reload();
  await expect(row(page, /^Voice note, Remind me/)).toBeVisible();
  for (const kept of await page.locator('.ev-row').all().then((rows) => rows.slice(0, 3))) await expect(kept).toBeInViewport({ ratio: 1 });
  const third = (await page.locator('.ev-row').nth(2).boundingBox())!;
  expect(third.y + third.height).toBeLessThanOrEqual((await note(page).boundingBox())!.y);
});

test('the picked capture’s actions open from the keyboard', async ({ page }) => {
  await page.keyboard.press('/');
  await page.keyboard.type('handoff');
  await page.keyboard.press('ArrowDown');
  await expect(page.locator('.ev-row[aria-current="true"]')).toHaveCount(1);
  await page.keyboard.press('ControlOrMeta+k');
  await expect(page.getByRole('menuitem', { name: 'Open' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog').getByRole('heading', { name: 'Handoff: onboarding email' })).toBeVisible();
});

test('a menu opened with ⌘K stays closed once closed, whatever brings its capture back', async ({ page }) => {
  await page.keyboard.press('/');
  await page.keyboard.type('handoff');
  await page.keyboard.press('ArrowDown');
  await expect(page.locator('.ev-row[aria-current="true"]')).toHaveCount(1);
  await page.keyboard.press('ControlOrMeta+k');
  await expect(page.getByRole('menuitem', { name: 'Open' })).toBeFocused();
  const menu = (await page.getByRole('menu').boundingBox())!;
  expect(menu.y).toBeGreaterThanOrEqual(0);
  expect(menu.y + menu.height, 'whole menu on screen').toBeLessThanOrEqual(page.viewportSize()!.height);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await press(page, page.getByRole('button', { name: 'Clear search' }));
  for (const name of ['Meetings', 'All', 'Meetings', 'Notes']) {
    await press(page, filter(page, name));
    await expect(filter(page, name)).toHaveAttribute('aria-pressed', 'true');
    if (name !== 'Meetings') await expect(row(page, /^Note, Handoff/)).toBeAttached();
    else await expect(row(page, /^Note, Handoff/)).toHaveCount(0);
    await expect(page.getByRole('menu')).toHaveCount(0);
  }
});

test('closing a menu opened with ⌘K gives the arrows and Return back to the results', async ({ page }) => {
  const picked = page.locator('.ev-row[aria-current="true"]');
  await page.keyboard.press('/');
  await page.keyboard.type('onboarding');
  await page.keyboard.press('ArrowDown');
  await expect(picked).toHaveCount(1);
  const first = await picked.getAttribute('aria-label');
  await page.keyboard.press('ControlOrMeta+k');
  await expect(page.getByRole('menuitem').first()).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(page.getByRole('searchbox')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(picked).not.toHaveAttribute('aria-label', first!);
  await expect(page.getByRole('menu')).toHaveCount(0);
});

test('↓ on a capture’s ⋯ button opens its menu without picking another capture', async ({ page }) => {
  const picked = page.locator('.ev-row[aria-current="true"]');
  await page.keyboard.press('/');
  await page.keyboard.type('onboarding');
  await page.keyboard.press('ArrowDown');
  await expect(picked).toHaveCount(1);
  const first = await picked.getAttribute('aria-label');
  await picked.getByRole('button', { name: /^Actions:/ }).focus();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('menu')).toHaveCount(1);
  await expect(picked).toHaveAttribute('aria-label', first!);
});

test('a capture opened from its ⌘K menu gives the keyboard back when it closes', async ({ page }) => {
  const picked = page.locator('.ev-row[aria-current="true"]');
  await page.keyboard.press('/');
  await page.keyboard.type('onboarding');
  await page.keyboard.press('ArrowDown');
  const first = await picked.getAttribute('aria-label');
  await page.keyboard.press('ControlOrMeta+k');
  await page.getByRole('menuitem', { name: 'Open', exact: true }).press('Enter');
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.keyboard.press('ArrowDown');
  await expect(picked).not.toHaveAttribute('aria-label', first!);
});

test('a new search starts at the top of its results', async ({ page }) => {
  const list = page.locator('.ev-scroll');
  await list.hover();
  await page.mouse.wheel(0, 300);
  await expect.poll(() => list.evaluate((node) => node.scrollTop)).toBeGreaterThan(50);
  await page.keyboard.press('/');
  await page.keyboard.type('onboarding');
  await expect(page.getByRole('status').filter({ hasText: 'onboarding' })).toContainText('3 results');
  expect(await list.evaluate((node) => node.scrollTop)).toBe(0);
});

test('every filter shows its whole focus ring', async ({ page }) => {
  await page.keyboard.press('/');
  const star = page.getByRole('group', { name: 'Show' }).getByRole('button', { name: 'Favorites' });
  for (let i = 0; i < 5 && !(await star.evaluate((node) => node === document.activeElement)); i++) await page.keyboard.press('Tab');
  await expect(star).toBeFocused();
  // The row of filters scrolls sideways and cuts off what is drawn outside them.
  expect(await star.evaluate((node) => getComputedStyle(node).boxShadow)).toContain('inset');
});

test('moving through results keeps the line above them whole', async ({ page }) => {
  await page.keyboard.press('/');
  await page.keyboard.type('onboarding');
  const status = page.getByRole('status').filter({ hasText: 'onboarding' });
  await expect(status).toContainText('3 results');
  for (let i = 0; i < 3; i++) {
    await page.keyboard.press('ArrowDown');
    await expect(status).toContainText('to open');
    await expect(status).toBeInViewport({ ratio: 1 });
  }
});

test('a spoken note opened from a search keeps its match in view when its timing arrives later', async ({ page }) => {
  await page.evaluate(() => {
    const core = (window as unknown as { __TAURI__: { core: { invoke: (name: string, args?: { query?: string }) => Promise<unknown> } } }).__TAURI__.core;
    const invoke = core.invoke;
    const text = [...Array.from({ length: 80 }, (_, i) => `Phrase number ${i + 1} is here.`), 'The onboarding deck.', ...Array.from({ length: 40 }, (_, i) => `Later phrase ${i + 1} is here.`)].join(' ');
    core.invoke = async (name, args) => {
      if (name === 'note_offsets') {
        await new Promise((resolve) => { (window as unknown as { timingArrives: (value?: unknown) => void }).timingArrives = resolve; });
        return Array.from(text.matchAll(/[^.]+\./g), (phrase, i) => [i * 1000, phrase.index + (i && 1)]);
      }
      const answer = await invoke(name, args);
      const items = (answer as { items?: { id?: string; revision?: number; transcript?: string; duration_sec?: number }[] } | null)?.items;
      if (name === 'list_recordings' && items) for (const item of items) {
        if (item.id === 'r1') Object.assign(item, { transcript: text, revision: 1, duration_sec: 300 });
      }
      return answer;
    };
  });
  const reader = page.getByRole('dialog');
  await page.keyboard.press('/');
  await page.keyboard.type('onboarding deck');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  const match = reader.locator('mark').first();
  await expect(match).toBeInViewport();
  await page.waitForFunction(() => 'timingArrives' in window);
  await page.evaluate(() => (window as unknown as { timingArrives: () => void }).timingArrives());
  await expect.poll(() => reader.locator('.ev-reader-text').evaluate((node) => node.childElementCount)).toBeGreaterThan(100);
  await expect(match).toBeInViewport();
});

test('a capture opened from a search opens at its first match, and says when only the title has it', async ({ page }) => {
  await page.evaluate(() => {
    const core = (window as unknown as { __TAURI__: { core: { invoke: (name: string, args?: { query?: string }) => Promise<unknown> } } }).__TAURI__.core;
    const invoke = core.invoke;
    core.invoke = async (name, args) => {
      const answer = await invoke(name, args);
      const items = (answer as { items?: { source?: string; title?: string; transcript?: string }[] } | null)?.items;
      if (name === 'list_recordings' && items) for (const item of items) {
        if (item.title === 'Handoff: onboarding email') item.transcript = [...Array.from({ length: 80 }, (_, i) => `Line ${i + 1}.`), 'The onboarding deck.', ...Array.from({ length: 80 }, (_, i) => `Line ${i + 90}.`)].join('\n\n');
      }
      return answer;
    };
  });
  const reader = page.getByRole('dialog');
  await page.keyboard.press('/');
  await page.keyboard.type('handoff');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(reader.getByRole('button', { name: 'Only in the title' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(reader).toHaveCount(0);
  await page.keyboard.type(' onboarding');
  await expect(page.getByRole('status').filter({ hasText: 'handoff onboarding' })).toContainText('1 result');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(reader.getByRole('button', { name: '1 / 1' })).toBeVisible();
  await expect(reader.locator('.ev-reader-text mark')).toBeInViewport({ ratio: 1 });
});

test('a search that fails claims no results', async ({ page }) => {
  await page.evaluate(() => {
    const core = (window as unknown as { __TAURI__: { core: { invoke: (name: string, args?: { query?: string }) => Promise<unknown> } } }).__TAURI__.core;
    const invoke = core.invoke;
    core.invoke = (name, args) => (name === 'list_recordings' && args?.query ? Promise.reject(new Error('disk is busy')) : invoke(name, args));
  });
  await page.keyboard.press('/');
  await page.keyboard.type('deck');
  await expect(page.getByRole('alert')).toContainText('disk is busy');
  await expect(page.getByText(/results? for/)).toHaveCount(0);
});

test('a second screen context keeps the first one and what was written on it', async ({ page }) => {
  const context = page.getByRole('region', { name: 'Screen context' });
  await press(page, page.getByRole('button', { name: /^Context/ }));
  await expect(context).toBeVisible();
  await page.keyboard.type('Compare the plans');
  await page.keyboard.press('Escape');
  await press(page, page.getByRole('button', { name: /^Context/ }));
  // Named by its own label, with the first one still in the page behind it.
  await expect(context.getByRole('textbox', { name: 'Note or instruction for AI agent' })).toHaveValue('');
  await page.keyboard.press('Escape');
  await expect(note(page)).toBeFocused();
  // Nothing was written on the second, so only the first still waits.
  await expect(page.getByRole('button', { name: /^Continue/ })).toHaveCount(1);
  await press(page, page.getByRole('button', { name: /^Continue/ }));
  await expect(context.getByRole('textbox')).toHaveValue('Compare the plans');
  await press(page, page.getByRole('button', { name: 'Discard' }));
  await expect(note(page)).toBeFocused();
});

test('keyboard focus shows on the filters and the capture buttons', async ({ page }) => {
  for (const target of [filter(page, 'Meetings'), page.getByRole('button', { name: /^Meeting/ }).first()]) {
    const plain = await target.evaluate((node) => getComputedStyle(node).boxShadow);
    await page.keyboard.press('Tab');
    await target.focus();
    await expect(target).not.toHaveCSS('box-shadow', plain);
  }
});

test('words typed straight after N keep their first letters', async ({ page }) => {
  await page.locator('.ev-scroll').focus();
  await page.keyboard.type('nBuy new notebooks');
  await expect(note(page)).toHaveValue('Buy new notebooks');
});

test('a slow search says it is looking, dims the old rows, and Enter asks at once', async ({ page }) => {
  await page.evaluate(() => {
    const core = (window as unknown as { __TAURI__: { core: { invoke: (name: string, args?: { query?: string }) => Promise<unknown> } } }).__TAURI__.core;
    const invoke = core.invoke;
    core.invoke = async (name, args) => {
      if (name === 'list_recordings' && args?.query) await new Promise((done) => setTimeout(done, 700));
      return invoke(name, args);
    };
  });
  await page.keyboard.press('/');
  await page.keyboard.type('deck');
  await page.keyboard.press('Enter');
  await expect(page.getByText('Searching for “deck”…')).toBeVisible();
  await expect(page.locator('.ev-scroll')).toHaveAttribute('aria-busy', 'true');
  await expect(page.getByText('1 result for “deck”')).toBeVisible();
  await expect(page.locator('.ev-scroll')).not.toHaveAttribute('aria-busy', 'true');
});

test('a menu can open the library straight on notes', async ({ page }) => {
  await press(page, tab(page, 'Ask Eavesy'));
  await page.evaluate(() => (window as unknown as { __evMock: { show: (filter: string) => void } }).__evMock.show('notes'));
  await expect(filter(page, 'Notes')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByPlaceholder('Search notes')).toBeFocused();
  await expect(row(page, /^Voice note/)).toHaveCount(0);
  await expect(page.getByText(/^Updated /)).toBeVisible();
});

for (const bar of [false, true]) {
  test(`the ${bar ? 'bar the pill opens into' : 'pill at rest'} leads to the library in one click`, async ({ page }) => {
    await page.setViewportSize({ width: 600, height: 160 });
    await page.goto('/hud.html');
    if (bar) await press(page, page.getByRole('button', { name: 'Open the Eavesy bar' }));
    // The page previews itself without the app; from here its calls are heard.
    await page.evaluate(() => {
      (window as unknown as { __TAURI__: unknown }).__TAURI__ = { core: { invoke: async (name: string) => { if (name === 'show_launcher') document.title = 'library opened'; return null; } } };
    });
    const library = page.getByRole('button', { name: 'Open Library' });
    await expect(library).toHaveText('Library');
    await press(page, library);
    await expect(page).toHaveTitle('library opened');
  });
}

test('a waiting card’s buttons stay in sight when the answer above it grows', async ({ page }) => {
  await page.getByRole('button', { name: /^Ask Eavesy/ }).first().click();
  const allow = page.locator('.ev-action-buttons').getByRole('button').last();
  await expect(allow).toBeInViewport({ ratio: 1 });
  await page.locator('.ev-turn-text').last().evaluate((words) => { words.textContent = 'One more line of the answer. '.repeat(60); });
  await expect(allow).toBeInViewport({ ratio: 1 });
  // Scrolled up to read, you stay there.
  const box = page.locator('.ev-eavesy-scroll');
  await box.hover();
  await page.mouse.wheel(0, -5_000);
  await expect.poll(() => box.evaluate((el) => el.scrollTop)).toBe(0);
  await page.locator('.ev-turn-text').last().evaluate((words) => { words.textContent += 'And one more. '.repeat(60); });
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  expect(await box.evaluate((el) => el.scrollTop)).toBe(0);
});
