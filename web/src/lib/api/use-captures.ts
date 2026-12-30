'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { isRecord } from '@/lib/json';
import { createResource } from './shared-resource';

export interface CaptureItem {
  id: string;
  kind: 'image' | 'video' | 'audio' | 'note';
  captureMode: 'screenshot' | 'webcam' | 'screen' | 'audio' | 'note' | 'context_snapshot';
  title: string;
  url: string;
  contentType: string;
  bytes: number;
  durationSec: number | null;
  width: number | null;
  height: number | null;
  transcript: string | null;
  transcriptStatus: 'none' | 'pending' | 'processing' | 'complete' | 'failed';
  transcriptError: string | null;
  appName?: string | null;
  /** False on a web note saved before Eavesy recorded whether the user or an assistant saved it. */
  authorRecorded?: boolean;
  /** Whose note it is, when a teammate shares it in a project. */
  teammate?: string;
  /** False for a teammate's note in a project the reader only views. */
  canEdit?: boolean;
  /** Set for a note in a project with other people: whether they read it, and what the reader may do there. */
  readers?: { project: string; shared: boolean; people: number; role: 'view' | 'work' | 'manage' };
  bundleId?: string | null;
  windowTitle?: string | null;
  pageUrl?: string | null;
  selectedText?: string | null;
  axText?: string | null;
  userNote?: string | null;
  contextMd?: string | null;
  /** The project it is filed under. */
  folderId?: string | null;
  /** When it last changed: what a note's editor starts from. */
  updatedAt?: number | null;
  /** Where it was made: 'web' also covers notes an assistant saved. */
  source?: string | null;
  /** A note's opening lines (list only). */
  excerpt?: string | null;
  createdAt: number;
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error('Request failed');
}

export const captureList = createResource('/api/captures', parseCaptureList);

export function useCaptures() {
  return captureList.use();
}

export function useCapture(id: string) {
  const [data, setData] = useState<CaptureItem | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [loading, setLoading] = useState(true);
  // Bumped to read the capture again without blanking the page.
  const [version, setVersion] = useState(0);
  const loadedId = useRef<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (loadedId.current !== id) setLoading(true);
    setError(null);
    fetch(`/api/captures/${id}`)
      .then(async (r) => {
        if (!r.ok) throw new Error(r.status === 404 ? 'Capture not found' : `Server returned ${r.status}`);
        const json: unknown = await r.json();
        return json;
      })
      .then((json) => {
        const capture = parseCaptureItem(json);
        if (!capture) throw new Error('Server returned an invalid capture');
        if (!cancelled) {
          loadedId.current = id;
          setData(capture);
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) setError(asError(error));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [id, version]);

  const reload = useCallback(() => setVersion((n) => n + 1), []);
  return { data, loading, error, reload };
}

export function parseCaptureList(value: unknown): CaptureItem[] {
  if (!isRecord(value) || !Array.isArray(value.items)) return [];
  return value.items.flatMap((item) => {
    const capture = parseCaptureItem(item);
    return capture ? [capture] : [];
  });
}

function parseCaptureItem(value: unknown): CaptureItem | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.id !== 'string' ||
    !isCaptureKind(value.kind) ||
    !isCaptureMode(value.captureMode) ||
    typeof value.title !== 'string' ||
    typeof value.url !== 'string' ||
    typeof value.contentType !== 'string' ||
    typeof value.bytes !== 'number' ||
    !isTranscriptStatus(value.transcriptStatus) ||
    typeof value.createdAt !== 'number'
  ) {
    return null;
  }
  return {
    id: value.id,
    kind: value.kind,
    captureMode: value.captureMode,
    title: value.title,
    url: value.url,
    contentType: value.contentType,
    bytes: value.bytes,
    durationSec: nullableNumber(value.durationSec),
    width: nullableNumber(value.width),
    height: nullableNumber(value.height),
    transcript: nullableString(value.transcript),
    transcriptStatus: value.transcriptStatus,
    transcriptError: nullableString(value.transcriptError),
    appName: nullableString(value.appName),
    ...(value.authorRecorded === false ? { authorRecorded: false } : {}),
    ...(typeof value.teammate === 'string' ? { teammate: value.teammate } : {}),
    ...(value.canEdit === false ? { canEdit: false } : {}),
    ...(isRecord(value.readers) && typeof value.readers.people === 'number' && (value.readers.role === 'view' || value.readers.role === 'work' || value.readers.role === 'manage')
      ? { readers: { project: nullableString(value.readers.project) ?? 'this project', shared: value.readers.shared === true, people: value.readers.people, role: value.readers.role } }
      : {}),
    bundleId: nullableString(value.bundleId),
    windowTitle: nullableString(value.windowTitle),
    pageUrl: nullableString(value.pageUrl),
    selectedText: nullableString(value.selectedText),
    axText: nullableString(value.axText),
    userNote: nullableString(value.userNote),
    contextMd: nullableString(value.contextMd),
    folderId: nullableString(value.folderId),
    source: nullableString(value.source),
    excerpt: nullableString(value.excerpt),
    createdAt: value.createdAt,
    updatedAt: nullableNumber(value.updatedAt),
  };
}

function isCaptureKind(value: unknown): value is CaptureItem['kind'] {
  return value === 'image' || value === 'video' || value === 'audio' || value === 'note';
}

function isCaptureMode(value: unknown): value is CaptureItem['captureMode'] {
  return (
    value === 'screenshot' ||
    value === 'webcam' ||
    value === 'screen' ||
    value === 'audio' ||
    value === 'note' ||
    value === 'context_snapshot'
  );
}

function isTranscriptStatus(value: unknown): value is CaptureItem['transcriptStatus'] {
  return value === 'none' || value === 'pending' || value === 'processing' || value === 'complete' || value === 'failed';
}

function nullableNumber(value: unknown): number | null {
  return typeof value === 'number' ? value : null;
}

function nullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

export type SaveNoteResult =
  | { ok: true; updatedAt: number | null }
  | { ok: false; reason: 'conflict' | 'too_large' | 'failed'; message: string };

export type CreateNoteResult = { ok: true; id: string; title: string } | { ok: false; message: string };

/** Saves a new note written in the web app, optionally under a project. */
export async function createNote(note: { text: string; title?: string; folderId?: string | null }): Promise<CreateNoteResult> {
  let res: Response;
  try {
    res = await fetch('/api/captures', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(note) });
  } catch {
    return { ok: false, message: 'Couldn’t reach Eavesy. Your note is still here.' };
  }
  if (res.status === 413) return { ok: false, message: 'That note is too long (over 1 MB).' };
  if (res.status === 429) return { ok: false, message: 'You’ve reached today’s limit for saving. Your note is still here.' };
  if (res.status === 404) return { ok: false, message: 'That project is no longer there. Pick another and save again.' };
  const json: unknown = await res.json().catch(() => null);
  if (!res.ok || !isRecord(json) || typeof json.id !== 'string') return { ok: false, message: `Couldn’t save (${res.status}). Your note is still here.` };
  return { ok: true, id: json.id, title: typeof json.title === 'string' ? json.title : 'Note' };
}

/** Lets the project's other people read a note, or stops it. */
export async function shareNote(id: string, shared: boolean): Promise<boolean> {
  const response = await fetch(`/api/captures/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ shared }),
  }).catch(() => null);
  return response?.ok ?? false;
}

/** Saves a note's text. A note changed elsewhere since `ifUpdatedAt` is not overwritten. */
export async function saveNoteText(id: string, text: string, ifUpdatedAt?: number | null): Promise<SaveNoteResult> {
  let res: Response;
  try {
    res = await fetch(`/api/captures/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, ...(typeof ifUpdatedAt === 'number' ? { ifUpdatedAt } : {}) }),
    });
  } catch {
    return { ok: false, reason: 'failed', message: 'Couldn’t reach Eavesy. Your changes are still here.' };
  }
  if (res.status === 409) {
    return { ok: false, reason: 'conflict', message: 'This note was changed somewhere else while you were editing.' };
  }
  if (res.status === 413) return { ok: false, reason: 'too_large', message: 'That note is too long (over 1 MB).' };
  if (!res.ok) return { ok: false, reason: 'failed', message: `Couldn’t save (${res.status}). Your changes are still here.` };
  const json: unknown = await res.json().catch(() => null);
  return { ok: true, updatedAt: isRecord(json) && typeof json.updatedAt === 'number' ? json.updatedAt : null };
}
