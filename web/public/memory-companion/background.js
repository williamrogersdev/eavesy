const hosts = {
  'claude.ai': 'Claude',
  'chatgpt.com': 'ChatGPT',
  'gemini.google.com': 'Gemini',
  'grok.com': 'Grok',
};
const target = 'https://eavesy.com/app/memory';
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: 'review',
    title: 'Review selection in Eavesy',
    contexts: ['selection'],
    documentUrlPatterns: Object.keys(hosts).map((h) => 'https://' + h + '/*'),
  });
});
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  const client = hosts[new URL(info.pageUrl).hostname];
  if (info.menuItemId !== 'review' || !client || tab.incognito || !info.selectionText) return;
  const key = crypto.randomUUID();
  await chrome.storage.session.set({
    draft: { key, client, text: info.selectionText.slice(0, 50000), expires: Date.now() + 300000 },
  });
  await chrome.tabs.create({ url: target + '#handoff-' + key });
});
chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (!sender.tab || sender.tab.incognito || sender.frameId !== 0) return;
  const url = new URL(sender.url);
  const client = hosts[url.hostname];
  if (client && /^[a-f0-9]{64}$/.test(msg.visit)) {
    chrome.storage.local.set({ [client + ':' + msg.visit]: Date.now() }).then(async () => {
      const entries = await chrome.storage.local.get(null);
      await chrome.storage.local.remove(
        Object.keys(entries).filter((k) => entries[k] < Date.now() - 7 * 86400000),
      );
      respond(true);
    });
    return true;
  }
  if (url.origin + url.pathname === target && msg.key) {
    chrome.storage.session.get('draft').then(async ({ draft }) => {
      if (!draft || draft.key !== msg.key) return respond(null);
      await chrome.storage.session.remove('draft');
      respond(draft.expires > Date.now() ? draft : null);
    });
    return true;
  }
});
