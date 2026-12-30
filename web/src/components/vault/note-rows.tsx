import { FileText, Paperclip } from 'lucide-react';
import { Link } from '@/components/ui/app-link';
import type { ProjectSummary } from '@/lib/api/projects';
import { type VaultView, vaultWhen } from '@/lib/api/vault';

/** Notes with who saved them. One without a project can be moved into one from here, first of all the one it seems to be about. */
export function NoteRows({ notes, projects, hideProject, onMove }: {
  notes: VaultView['notes'];
  projects: ProjectSummary[];
  hideProject?: boolean;
  onMove: (id: string, projectId: string) => void;
}) {
  return (
    <ul className="flex flex-col divide-y divide-ev-line">
      {notes.map((note) => {
        const fits = note.may_belong_to ? projects.find((one) => one.name === note.may_belong_to) : undefined;
        const unfiled = !projects.some((one) => one.name === note.project);
        const others = projects.filter((one) => one !== fits);
        return (
          <li key={note.id} className="flex flex-col gap-1 py-3">
            <Link href={`/app/captures/${note.id}`} className="flex min-w-0 items-center gap-2 font-round text-[15px] font-bold text-ev-ink hover:text-ev-coat">
              <FileText className="h-4 w-4 shrink-0 text-ev-ink-3" /> <span className="truncate">{note.title}</span>
            </Link>
            <p className="line-clamp-2 break-words text-sm text-ev-ink-2">{note.excerpt}</p>
            <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-ev-ink-2">
              {hideProject ? null : <span>{note.project} ·</span>}
              <span>{note.saved_by === 'the user' ? 'You' : note.saved_by}{note.teammate && note.teammate !== note.saved_by ? ` for ${note.teammate}` : ''} · {vaultWhen(note.updated_at)}</span>
              {note.only_you ? <span>· Only you see this</span> : null}
              {note.files ? <span className="inline-flex items-center gap-0.5">· <Paperclip className="h-3 w-3" /> {note.files} {note.files === 1 ? 'file' : 'files'}</span> : null}
              {fits ? <button type="button" className="font-semibold text-ev-coat hover:text-ev-coat-hover" onClick={() => onMove(note.id, fits.id)}>Move to {fits.name}{fits.access ? ' (others will read it)' : ''}</button> : null}
              {unfiled && !note.teammate && others.length ? (
                <select aria-label={`Move ${note.title} to a project`} value="" onChange={(event) => onMove(note.id, event.target.value)} className="max-w-40 cursor-pointer rounded-[6px] bg-transparent font-semibold text-ev-ink-2 hover:text-ev-ink">
                  <option value="" disabled>{fits ? 'Another project…' : 'Move to…'}</option>
                  {others.map((one) => <option key={one.id} value={one.id}>{one.name}{one.access ? ' (others will read it)' : ''}</option>)}
                </select>
              ) : null}
            </div>
          </li>
        );
      })}
    </ul>
  );
}
