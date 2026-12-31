import { useEffect, useState } from 'react';
import { appButton, appInput } from '@/components/ui/app-page';
import { MCP_URL, parseMcpTokens } from '@/lib/mcp-tokens';

const server = 'eavesy-browser';
const clients = {
  ChatGPT: {
    steps: 'In a workspace that supports custom MCP apps and actions, create an app with this server URL and OAuth. Enable the app in the conversation.',
    setup: MCP_URL,
  },
  'Claude Code': {
    steps: 'Run in your terminal to add the connection. Skip the first command if you already added eavesy-browser.',
    setup: `claude mcp add --scope user --transport http ${server} ${MCP_URL}\nclaude mcp login ${server}`,
  },
  Codex: {
    steps: 'Merge this entry into ~/.codex/config.toml. Run codex mcp login eavesy-browser --scopes workspace in your terminal.',
    setup: `[mcp_servers.${server}]\nurl = "${MCP_URL}"\nscopes = ["workspace"]`,
  },
  'Gemini CLI': {
    steps: 'Merge this entry with mcpServers in ~/.gemini/settings.json. Restart Gemini CLI and run /mcp auth eavesy-browser.',
    setup: JSON.stringify({ mcpServers: { [server]: { httpUrl: MCP_URL, oauth: { enabled: true, scopes: ['workspace'] } } } }, null, 2),
  },
};

const examples = {
  'Read a public page': 'Use Eavesy cloud_browser_propose to prepare a job for https://www.python.org/. Give me the review link and wait for approval. Then use cloud_browser_status and summarize the page with its source.',
  'Build a spreadsheet': 'Use Eavesy cloud_research_propose for Dallas, TX, category pallet. Give me the review link and wait for approval. Check cloud_computer_status and tell me how many prospects were saved. Do not assume they buy pallets.',
  'Create a presentation': 'Use Eavesy cloud_computer_propose with app impress for a project kickoff deck. Put the opening slide in content and three more slides in steps. Use a title and up to four short lines per slide. Show me the review link, then report phase and saved edits after approval.',
  'Draft a document': 'Use Eavesy cloud_computer_propose to prepare a Writer document with a short project kickoff agenda. Give me the review link. I will approve and edit it in Eavesy.',
};

function CopyText({ text, label }: { text: string; label: string }) {
  const [status, setStatus] = useState('');
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setStatus('Copied');
    } catch {
      setStatus('Select the text above to copy it.');
    }
  }
  return <div className="grid min-w-0 gap-2">
    <pre className="whitespace-pre-wrap break-words rounded-lg bg-ev-well p-3 text-xs">{text}</pre>
    <div className="flex flex-wrap items-center gap-2">
      <button className={appButton('secondary', 'sm')} onClick={() => void copy()}>{label}</button>
      <span role="status" className="text-xs">{status}</span>
    </div>
  </div>;
}

function Setup() {
  const [client, setClient] = useState<keyof typeof clients>('ChatGPT');
  const [task, setTask] = useState<keyof typeof examples>('Read a public page');
  const [check, setCheck] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    async function refresh() {
      try {
        const response = await fetch('/api/mcp-tokens', { cache: 'no-store', signal: controller.signal });
        if (!response.ok) throw new Error();
        const grants = parseMcpTokens(await response.json()).filter(t => t.expiresAt === null || t.expiresAt > Date.now());
        const count = grants.filter(t => t.workspaceOnly).length;
        setCheck(count ? `${count} workspace-only ${count === 1 ? 'connection' : 'connections'} on this account.`
          : grants.some(t => t.canWrite) ? 'An existing connection can run cloud jobs and access your library.'
          : 'No cloud workspace access granted yet.');
      } catch {
        if (!controller.signal.aborted) setCheck('Could not check account permissions.');
      }
    }
    const checkAccess = () => { void refresh(); };
    checkAccess();
    window.addEventListener('focus', checkAccess);
    return () => { controller.abort(); window.removeEventListener('focus', checkAccess); };
  }, []);

  return <div className="mt-4 grid min-w-0 gap-3 text-sm">
    <p className="text-ev-ink-2"><span role="status">{check}</span>{' '}
      <a className="underline" href="/app/integrations">Manage connections</a></p>
    <label className="grid gap-1 font-medium">Choose your agent
      <select className={appInput} value={client} onChange={e => setClient(e.currentTarget.value as keyof typeof clients)}>
        {Object.keys(clients).map(name => <option key={name}>{name}</option>)}
      </select>
    </label>
    <p>{clients[client].steps}</p>
    <CopyText key={client} text={clients[client].setup} label={client === 'ChatGPT' ? 'Copy server URL' : 'Copy setup'} />
    <p>Select <strong>Only the cloud workspace</strong> when you sign in. Your library stays private. If this option is missing, cancel and check the <a href="/docs/connect-mcp" className="underline">connection guide</a>.</p>
    <label className="grid gap-1 font-medium">Try a task
      <select className={appInput} value={task} onChange={e => setTask(e.currentTarget.value as keyof typeof examples)}>
        {Object.keys(examples).map(name => <option key={name}>{name}</option>)}
      </select>
    </label>
    <CopyText key={task} text={examples[task]} label="Copy prompt" />
    <p className="text-ev-ink-2">Paste the prompt into your agent. Follow the review link and check the sources or draft before approving. You can close your Mac once work starts.</p>
  </div>;
}

export function BrowserAgentSetup() {
  const [open, setOpen] = useState(false);
  return <details className="min-w-0 rounded-2xl border border-ev-line p-4" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary className="cursor-pointer text-sm font-semibold">Connect an agent and try a task</summary>
    {open && <Setup />}
  </details>;
}
