// A client-side route change can open a new conversation without a page load.
let last;
async function observe() {
  if (document.hidden || last === location.pathname) return;
  last = location.pathname;
  const pattern = {
    'claude.ai': /^\/chat\/([\w-]+)/,
    'chatgpt.com': /\/c\/([\w-]+)/,
    'gemini.google.com': /\/(?:app|chat)\/([\w-]+)/,
    'grok.com': /\/c\/([\w-]+)/,
  }[location.hostname];
  const id = last.match(pattern)?.[1];
  if (!id) return;
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id));
  const key = Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('');
  await chrome.runtime.sendMessage({ visit: key });
}
void observe();
setInterval(() => {
  if (chrome.runtime?.id) void observe();
}, 2000);
