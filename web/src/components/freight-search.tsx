import { useState } from 'react';
import { appButton, appInput } from '@/components/ui/app-page';
import { categories, freightCsv, type Category, type FreightReport } from '@/lib/freight';

function download(report: FreightReport) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([freightCsv(report)], { type: 'text/csv;charset=utf-8' }));
  link.download = 'freight-' + report.city.replace(/[^A-Z]+/g, '-') + '-' + report.state + '.csv';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}

export function FreightSearch({ prepare, plan }: {
  prepare?: (rows: string[][]) => void;
  plan?: (source: { city: string; state: string; category: Category }) => void;
}) {
  const [report, setReport] = useState<FreightReport | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function search(data: FormData) {
    setBusy(true);
    setError('');
    setReport(null);
    try {
      const response = await fetch('/api/browser-jobs', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'discover', ...Object.fromEntries(data) }),
      });
      if (!response.ok) {
        const failure = await response.json<{ error?: string }>().catch(() => null);
        setError(response.status === 401 ? 'Sign in to search.' : failure?.error || 'Could not search. Check your location.');
        return;
      }
      setReport(await response.json<FreightReport>());
    } catch { setError('Could not reach the registry. Try again later.'); }
    finally { setBusy(false); }
  }
  return <section className="grid gap-3 rounded-2xl border border-ev-line p-5">
    <h2 className="font-semibold">Find freight companies</h2>
    <p className="text-sm text-ev-ink-2">Find up to 50 active US carriers that report transporting their own goods. Eavesy sends the location and cargo filter to the federal FMCSA registry. Purchasing activity is unverified.</p>
    <form className="grid gap-3" onSubmit={(e) => {
      e.preventDefault();
      const data = new FormData(e.currentTarget);
      if (plan && e.nativeEvent.submitter?.getAttribute('value') === 'plan') {
        const city = data.get('city');
        const state = data.get('state');
        const category = data.get('category');
        if (typeof city === 'string' && typeof state === 'string' && typeof category === 'string' && Object.hasOwn(categories, category)) {
          plan({ city, state, category: category as Category });
        }
        return;
      }
      void search(data);
    }}>
      <div className="grid grid-cols-[1fr_6rem] gap-3 text-sm">
        <label>City<input name="city" className={appInput} placeholder="Dallas" required maxLength={60} disabled={busy} /></label>
        <label>State<input name="state" className={appInput} placeholder="TX" required pattern="[a-zA-Z]{2}" maxLength={2} disabled={busy} /></label>
      </div>
      <label className="text-sm">Cargo<select name="category" className={appInput} disabled={busy}>
        {Object.entries(categories).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select></label>
      <div className="flex flex-wrap gap-2">
        <button className={appButton('primary')} disabled={busy}>{busy ? 'Searching…' : 'Find companies'}</button>
        {plan && <button value="plan" className={appButton('secondary')} disabled={busy}>Review for cloud spreadsheet</button>}
      </div>
    </form>
    {error && <p role="alert">{error}</p>}
    {report && <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong role="status">{report.prospects.length} {report.prospects.length === 1 ? 'match' : 'matches'} · {report.city}, {report.state}</strong>
        {!!report.prospects.length && <button className={appButton('secondary', 'sm')} onClick={() => download(report)}>Download companies CSV</button>}
      </div>
      {prepare && !!report.prospects.length && <div><button className={appButton('secondary', 'sm')}
        onClick={() => prepare([['Company', 'City', 'State', 'USDOT', 'Cargo', 'Power units', 'Filed', 'Source', 'Checked', 'Qualification'],
          ...report.prospects.map(p => [p.name, report.city, report.state, p.dot, p.cargo.join(', '), String(p.powerUnits), p.filed,
            p.source, report.retrieved, report.caveat])])}>Prepare in cloud Calc</button></div>}
      <p className="text-sm text-ev-ink-2">{categories[report.category]} · Checked {report.retrieved.slice(0, 10)} UTC. {report.coverage} Filings from the past three years come first, then larger fleets.</p>
      <div className="max-h-80 divide-y divide-ev-line overflow-y-auto text-sm">
        {report.prospects.map((p) => <div key={p.dot} className="grid gap-1 py-3">
          <a href={p.source} target="_blank" rel="noopener noreferrer" className="font-medium underline">{p.name} · USDOT {p.dot}</a>
          <span>{p.cargo.join(', ')} · {p.powerUnits} power units · Filed {p.filed || 'date unavailable'}</span>
        </div>)}
      </div>
    </>}
  </section>;
}
