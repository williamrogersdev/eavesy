import { createFileRoute } from '@tanstack/react-router';
import { ArrowLeft, Check, Copy, Download, ExternalLink, Loader2, Monitor, Trash2 } from 'lucide-react';
import { Link } from '@/components/ui/app-link';
import { useRouter } from '@/lib/next-compat/navigation';
import { useMemo, useState } from 'react';
import { TranscriptPanel } from '@/components/transcript/transcript-panel';
import { NotePanel } from '@/components/notes/note-panel';
import { NoteLinks } from '@/components/notes/note-markdown';
import { NoteAroundPanel, useNoteAround } from '@/components/vault/note-around';
import { shareNote, useCapture } from '@/lib/api/use-captures';
import { buildCaptureContextMd } from '@/lib/captures/context-md';
import { cn, formatBytes, formatDuration } from '@/lib/utils';
import { AddToTicket } from '@/components/add-to-ticket';
import { AppAlert, AppPage, appButton } from '@/components/ui/app-page';
import { refreshLibrary } from '@/lib/api/use-library';
import { ItemFlagsPanel } from '@/components/agent-feedback/item-flags-panel';
import { ProjectPicker } from '@/components/meeting/project-picker';
import { setCaptureProject } from '@/lib/api/projects';
import { useProjects } from '@/lib/api/use-projects';
import { GENERAL } from '@/lib/projects';

export const Route = createFileRoute('/app/captures/$id')({
  component: CapturePage,
});

/** Following a link from one note to another starts the page over: nothing of the last note stays on it. */
function CapturePage() {
  const { id } = Route.useParams();
  return <CaptureDetailPage key={id} id={id} />;
}

function CaptureDetailPage({ id }: { id: string }) {
  const router = useRouter();
  const { data: loaded, loading, error, reload } = useCapture(id);
  // What the note's editor last saved, shown only over the copy that was on the page when it saved: once
  // the page has read the note again, what the server has now (an agent's addition, say) is what shows.
  const [noteEdit, setNoteEdit] = useState<{ over: typeof loaded; text: string; updatedAt: number | null } | null>(null);
  const data = loaded && noteEdit && noteEdit.over === loaded
    ? { ...loaded, transcript: noteEdit.text, updatedAt: noteEdit.updatedAt ?? loaded.updatedAt }
    : loaded;
  const isNote = data?.kind === 'note' && data.captureMode === 'note';
  const kept = useNoteAround(id, isNote, data?.updatedAt);
  const noteLinks = useMemo(() => new Map((kept.around?.links ?? []).flatMap((link) => (link.id ? [[link.title.toLowerCase(), link.id], [link.id.toLowerCase(), link.id]] : []) as [string, string][])), [kept.around]);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [copiedAgent, setCopiedAgent] = useState(false);
  // undefined: as loaded; otherwise what the picker last saved.
  const [sharing, setSharing] = useState<'busy' | 'failed' | null>(null);
  const mine = !data?.teammate;
  const canEdit = data?.canEdit !== false;
  const [projectOverride, setProjectOverride] = useState<string | null | undefined>(undefined);
  const projectId = projectOverride !== undefined ? projectOverride : data?.folderId ?? null;

  // Where the note is kept. One in a project that is no longer the reader's to see is in General.
  const { data: projects } = useProjects();
  const home = projects?.find((one) => one.id === projectId);

  async function handleCopyForAgent() {
    if (!data) return;
    const text =
      data.contextMd ??
      buildCaptureContextMd({
        title: data.title,
        capturedAt: data.createdAt,
        appName: data.appName,
        bundleId: data.bundleId,
        windowTitle: data.windowTitle,
        pageUrl: data.pageUrl,
        userNote: data.userNote,
        selectedText: data.selectedText,
        axText: data.axText,
        transcript: data.transcript,
      });
    try {
      await navigator.clipboard.writeText(text);
      setCopiedAgent(true);
      setTimeout(() => setCopiedAgent(false), 1800);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  }

  async function handleShare(shared: boolean) {
    setSharing('busy');
    const done = await shareNote(id, shared);
    setSharing(done ? null : 'failed');
    if (done) { setNoteEdit(null); reload(); }
  }

  async function handleDelete() {
    setDeleting(true);
    setDeleteError(null);
    try {
      const res = await fetch(`/api/captures/${id}`, { method: 'DELETE' });
      if (!res.ok) throw new Error(`Server returned ${res.status}`);
      refreshLibrary();
      await router.push(data?.kind === 'note' ? '/app/library?filter=note' : '/app/library?filter=screens');
    } catch (err) {
      setDeleting(false);
      setDeleteError(err instanceof Error ? err.message : 'delete failed');
    }
  }

  return (
    <AppPage width="reading" className="gap-4">
      <Link
        href={isNote ? `/app/projects/${encodeURIComponent(home?.id ?? GENERAL)}` : data?.kind === 'note' ? '/app/library?filter=note' : '/app/library?filter=screens'}
        className="inline-flex w-fit items-center gap-1 text-xs text-ev-ink-2 hover:text-ev-ink"
      >
        <ArrowLeft className="h-3.5 w-3.5" />
        {isNote ? (home?.name ?? 'General') : 'Library'}
      </Link>

      {error ? (
        <AppAlert>
          {error.message}
        </AppAlert>
      ) : loading || !data ? (
        <p className="text-sm text-ev-ink-2">Loading…</p>
      ) : (
        <>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div className="min-w-0">
              <h1 className="truncate text-lg font-semibold tracking-tight">{data.title}</h1>
              <p className="mt-0.5 text-xs text-ev-ink-2">
                {new Date(data.createdAt).toLocaleString()} · {formatBytes(data.bytes)}
                {data.durationSec ? ` · ${formatDuration(data.durationSec * 1000)}` : ''}
                {data.width && data.height ? ` · ${data.width}×${data.height}` : ''}
                {data.kind === 'note' && data.source === 'web' && data.appName ? ` · Saved by ${data.appName}` : ''}
                {data.teammate ? ` · ${data.teammate}’s note` : ''}
                {/* Saved before Eavesy recorded who saves a web note: you or an assistant, and it does not guess. */}
                {data.authorRecorded === false ? ' · Author not recorded' : ''}
                {/* A note can be added to later, by its assistant or by hand: say when it last changed. */}
                {data.kind === 'note' && data.updatedAt && data.updatedAt - data.createdAt > 60_000
                  ? ` · Updated ${new Date(data.updatedAt).toLocaleString()}`
                  : ''}
              </p>
              <p className="mt-2 flex flex-wrap items-center gap-2 text-xs text-ev-ink-2">
                {mine ? <ProjectPicker
                  meetingId={id}
                  projectId={projectId}
                  assign={setCaptureProject}
                  onSaved={(next) => {
                    setProjectOverride(next);
                    refreshLibrary();
                    // Filing moves the note's change time: the editor starts from the new one.
                    if (data.kind === 'note') { setNoteEdit(null); reload(); }
                  }}
                /> : null}
                {data.readers ? (
                  <span>{data.readers.shared ? `Everyone in ${data.readers.project} (${data.readers.people} people) can read this.` : `Only you can read this, not the others in ${data.readers.project}.`}</span>
                ) : null}
                {mine && data.readers && (data.readers.shared || data.readers.role !== 'view') ? (
                  <button type="button" className={appButton('ghost', 'sm')} disabled={sharing === 'busy'} onClick={() => void handleShare(!data.readers?.shared)}>
                    {data.readers.shared ? 'Make it private' : 'Share it with them'}
                  </button>
                ) : null}
                {sharing === 'failed' ? <span role="alert" className="text-ev-warn-ink">That could not be changed. Try again.</span> : null}
              </p>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              {mine ? <AddToTicket itemId={id} title={data.title} projectId={projectId} /> : null}
              {(data.captureMode === 'context_snapshot' || data.contextMd || data.transcript) ? (
                <button
                  type="button"
                  onClick={() => void handleCopyForAgent()}
                  className={appButton('secondary', 'sm')}
                >
                  {copiedAgent ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                  {copiedAgent ? 'Copied' : 'Copy for Agent'}
                </button>
              ) : null}
              {mine ? <><a
                href={data.url}
                download
                className={appButton('secondary', 'sm')}
              >
                <Download className="h-3.5 w-3.5" />
                Download
              </a>
              <button
                type="button"
                onClick={() => {
                  setConfirmingDelete(true);
                }}
                disabled={deleting}
                aria-label="Delete capture"
                className={cn(appButton('ghost', 'sm'), 'hover:text-ev-warn-ink')}
              >
                {deleting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
              </button></> : null}
            </div>
          </div>

          {confirmingDelete ? (
            <div role="alertdialog" aria-labelledby="delete-capture-title" className="flex flex-col gap-3 rounded-[var(--ev-r-ctl)] border border-ev-warn-ink bg-ev-warn-soft px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <h2 id="delete-capture-title" className="text-sm font-semibold text-ev-warn-ink">Delete this capture permanently?</h2>
                <p className="mt-0.5 text-xs text-ev-warn-ink/80">The media and its transcript cannot be recovered.</p>
              </div>
              <div className="flex gap-2">
                <button type="button" onClick={() => setConfirmingDelete(false)} disabled={deleting} className={appButton('ghost', 'sm')}>Cancel</button>
                <button type="button" onClick={() => void handleDelete()} disabled={deleting} className={appButton('danger', 'sm')}>
                  {deleting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null} Delete
                </button>
              </div>
            </div>
          ) : null}

          {deleteError ? <AppAlert>{deleteError}</AppAlert> : null}

          <ItemFlagsPanel itemId={id} />

          {(data.appName || data.windowTitle || data.pageUrl || data.userNote || data.selectedText || data.axText) ? (
            <div className="flex flex-col gap-3 rounded-[var(--ev-r-ctl)] border border-ev-line bg-ev-surface-2 p-3.5 text-sm">
              <div className="flex flex-wrap items-center gap-2 text-xs text-ev-ink-2">
                {data.appName ? (
                  <span className="inline-flex items-center gap-1 rounded bg-ev-surface-3 px-2 py-0.5 font-medium text-ev-ink">
                    <Monitor className="h-3 w-3" />
                    {data.appName}
                  </span>
                ) : null}
                {data.windowTitle ? <span className="truncate">{data.windowTitle}</span> : null}
                {data.pageUrl && /^https?:\/\//i.test(data.pageUrl) ? (
                  <a
                    href={data.pageUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 truncate text-ev-ink underline-offset-2 hover:underline"
                  >
                    {data.pageUrl}
                    <ExternalLink className="h-3 w-3 shrink-0" />
                  </a>
                ) : data.pageUrl ? (
                  <span className="truncate">{data.pageUrl}</span>
                ) : null}
              </div>

              {data.userNote ? (
                <div className="rounded bg-ev-surface px-3 py-2 text-xs text-ev-ink">
                  <div className="mb-1 font-medium text-ev-ink-2">Note</div>
                  <p className="whitespace-pre-wrap">{data.userNote}</p>
                </div>
              ) : null}

              {data.selectedText ? (
                <div>
                  <div className="mb-1 text-xs font-medium text-ev-ink-2">Selected text</div>
                  <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded bg-ev-surface p-2.5 font-mono text-xs text-ev-ink">
                    {data.selectedText}
                  </pre>
                </div>
              ) : null}

              {data.axText ? (
                <details className="text-xs">
                  <summary className="cursor-pointer font-medium text-ev-ink-2 hover:text-ev-ink">
                    Visible UI text ({data.axText.length.toLocaleString()} chars)
                  </summary>
                  <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap rounded bg-ev-surface p-2.5 font-mono text-xs text-ev-ink-2">
                    {data.axText}
                  </pre>
                </details>
              ) : null}
            </div>
          ) : null}

          {data.kind === 'image' ? (
            <div className="flex items-center justify-center overflow-hidden rounded-[var(--ev-r-media)] bg-black/90">
              <img src={data.url} alt={data.title} className="max-h-[70vh] w-auto rounded" />
            </div>
          ) : data.kind === 'note' ? null : (
            <div className="flex items-center justify-center overflow-hidden rounded-[var(--ev-r-media)] bg-black/90">
              <video src={data.url} controls autoPlay={false} className="max-h-[70vh] w-auto rounded" />
            </div>
          )}

          {data.kind === 'note' && data.captureMode !== 'context_snapshot' && data.transcript?.trim() ? (
            <NoteLinks.Provider value={noteLinks}><NotePanel
              id={id}
              text={data.transcript}
              readOnly={!canEdit}
              updatedAt={data.updatedAt ?? null}
              onSaved={(text, updatedAt) => {
                setNoteEdit({ over: loaded, text, updatedAt });
                refreshLibrary();
                // The size and change time on the page follow the saved text.
                reload();
              }}
              onReload={() => { setNoteEdit(null); reload(); }}
            /></NoteLinks.Provider>
          ) : <TranscriptPanel
            title={data.kind === 'image' ? 'Extracted text' : data.kind === 'note' ? (data.captureMode === 'context_snapshot' ? 'Context Markdown' : 'Note') : 'Transcript'}
            status={data.transcriptStatus}
            transcript={data.transcript}
            error={data.transcriptError}
          />}
          {isNote ? <NoteLinks.Provider value={noteLinks}><NoteAroundPanel id={id} updatedAt={data.updatedAt ?? null} canEdit={canEdit} mine={mine} {...kept} onRestored={() => { setNoteEdit(null); refreshLibrary(); reload(); }} /></NoteLinks.Provider> : null}
        </>
      )}
    </AppPage>
  );
}
