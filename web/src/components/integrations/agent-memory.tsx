import { Brain } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { appButton, appInput } from '@/components/ui/app-page';
import { parseMcpTokens, type McpToken } from '@/lib/mcp-tokens';
import { IntegrationCard } from './integration-card';

export function AgentMemory({ instructions }: { instructions?: React.ReactNode }) {
  const [connections,setConnections] = useState<McpToken[]>([]);
  const [busy,setBusy] = useState(true);
  const [error,setError] = useState('');
  const load = useCallback(async () => {
    setBusy(true);
    try {
      const r = await fetch('/api/mcp-tokens',{cache:'no-store'});
      if (!r.ok) throw Error();
      setConnections(parseMcpTokens(await r.json()));
      setError('');
    } catch { setError('Could not load agent connections. Try refreshing.'); }
    finally { setBusy(false); }
  },[]);
  useEffect(()=>{void load();},[load]);
  async function change(id:string,mode:string) {
    setBusy(true);
    try {
      const r=await fetch('/api/mcp-tokens',{method:'PATCH', headers:{'content-type':'application/json'},body:JSON.stringify({id,mode})});
      if(!r.ok) throw Error();
      await load();
    } catch { setError('Could not save this setting. Refresh to check the connection.'); setBusy(false); }
  }
  return <IntegrationCard icon={<Brain />} name="Shared agent memory"
    blurb="Let assistants pick up previous work from your library."
    action={<button type="button" disabled={busy} className={appButton('secondary','sm')} onClick={()=>void load()}>Refresh</button>}>
    <div className="grid gap-3 text-sm">
      <p>Recall uses relevant notes, meetings, saved captures and tasks. Remember also lets this agent keep notes and a log in your vault as it works, and save decisions, preferences and handoffs, without asking each time. Everyone with access to your library through your account can read them.</p>
      <div className="flex flex-wrap items-center gap-3">
        <a href="/app/projects" className="underline">Open the vault</a>
        <a href="/app/memory" className="underline">Review memories and assistant activity</a>
        {instructions}
      </div>
      {connections.map(c=>{
        const expired=c.expiresAt !== null && c.expiresAt <= Date.now();
        return <div key={c.id} className="border-t border-ev-line pt-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div><strong>{c.name}</strong><p className="text-xs text-ev-ink-2">{expired?'Expired':c.workspaceOnly?'Cloud workspace only':c.canWrite?'Read and write':'Read only'}{c.canReachMac?', can reach your Mac':''} · Added {new Date(c.createdAt).toLocaleDateString()} · {c.id.slice(-6)}</p></div>
            {!expired && !c.workspaceOnly && <select aria-label={'Memory for '+c.name+' '+c.id.slice(-6)} disabled={busy} className={appInput+' max-w-full sm:w-auto'} value={c.mode === 'remember' && !c.canWrite ? 'recall' : c.mode ?? 'manual'} onChange={e=>void change(c.id,e.target.value)}>
              <option value="manual">Only when asked</option><option value="recall">Recall automatically</option>
              {c.canWrite && <option value="remember">Recall and remember</option>}
            </select>}
          </div>
          <details className="mt-2 text-xs text-ev-ink-2"><summary className="cursor-pointer">Recent tool calls ({c.activity?.length ?? 0})</summary>
            {c.activity?.length ? c.activity.map((a,i)=><div className="flex flex-wrap justify-between gap-1 py-1" key={i}>
              <span>{a.tool.replaceAll('_',' ')} · {a.ok?'Succeeded':'Failed'}</span><span>{new Date(a.at).toLocaleString()}</span>
            </div>):<p>No activity recorded yet.</p>}
          </details>
        </div>;
      })}
      {!connections.length && !busy && !error && <p>Connect an assistant above to choose what it remembers.</p>}
      {error && <p role="alert">{error}</p>}
      <p className="text-xs text-ev-ink-2">Restart the agent session after changing modes. These preferences guide automatic behavior. Existing library permissions still apply. Revoke the connection to block access. The last 30 calls show tool names, times, outcomes and random check-in IDs.</p>
    </div>
  </IntegrationCard>;
}
