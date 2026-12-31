import { Link } from '@/components/ui/app-link';
import { type LogEntry, vaultWhen } from '@/lib/api/vault';

/** The log, newest first: who did what, to which note or task, and where. */
export function LogList({ entries, hideProject }: { entries: LogEntry[]; hideProject?: boolean }) {
  return (
    <ol className="flex flex-col divide-y divide-ev-line">
      {entries.map((entry, i) => (
        <li key={`${entry.at}:${i}`} className="flex flex-col gap-0.5 py-2.5 text-sm">
          <p className="min-w-0 break-words text-ev-ink">
            <strong className="font-semibold">{entry.who === 'the user' ? 'You' : entry.who}</strong> {entry.did === 'logged' ? '' : entry.did}{' '}
            {'note' in entry && entry.note ? <Link href={`/app/captures/${entry.note.id}`} className="font-medium text-ev-coat hover:text-ev-coat-hover">{entry.note.title || 'a note'}</Link> : null}
            {'task' in entry ? <Link href={`/app/agents#${entry.task.id}`} className="font-medium text-ev-coat hover:text-ev-coat-hover">{entry.task.title}</Link> : null}
          </p>
          {entry.text && entry.text !== 'Created.' ? <p className="line-clamp-4 whitespace-pre-wrap break-words text-ev-ink-2">{entry.text}</p> : null}
          <p className="text-xs text-ev-ink-2">
            <time dateTime={entry.at}>{vaultWhen(entry.at)}</time>
            {hideProject ? '' : ` · ${entry.project}`}
            {'via' in entry && entry.via && entry.via !== entry.who ? ` · through ${entry.via}` : ''}
            {'teammate' in entry && entry.teammate && entry.teammate !== entry.who ? ` · for ${entry.teammate}` : ''}
          </p>
        </li>
      ))}
    </ol>
  );
}
