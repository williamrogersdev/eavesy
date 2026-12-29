async function render() {
  const entries = Object.entries(await chrome.storage.local.get(null));
  const counts = document.getElementById('counts');
  counts.replaceChildren();
  for (const client of ['Claude', 'ChatGPT', 'Gemini', 'Grok']) {
    const row = document.createElement('p');
    row.textContent =
      client +
      ' · ' +
      entries.filter(([key, at]) => key.startsWith(client + ':') && at > Date.now() - 7 * 86400000).length;
    counts.append(row);
  }
}
document.getElementById('clear').onclick = async () => {
  await chrome.storage.local.clear();
  await render();
};
void render();
