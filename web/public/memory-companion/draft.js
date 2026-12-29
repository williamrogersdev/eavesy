async function fill() {
  if (location.pathname !== '/app/memory' || !location.hash.startsWith('#handoff-')) return;
  const form = document.getElementById('memory-import');
  if (!form) return;
  clearInterval(timer);
  const draft = await chrome.runtime.sendMessage({ key: location.hash.slice(9) });
  if (!draft) return;
  form.elements.namedItem('client').value = draft.client;
  form.elements.namedItem('text').value = draft.text;
  form.closest('details').open = true;
  form.elements.namedItem('topic').focus();
}
const timer = setInterval(fill, 500);
setTimeout(() => clearInterval(timer), 60000);
