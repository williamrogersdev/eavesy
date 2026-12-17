import type { Category } from './freight';

export type ResearchSource = { urls: string[] } | { city: string; state: string; category: Category };
export type ResearchProgress = {
  source: ResearchSource;
  completed: number;
  total: number;
  failed: number;
  rows: number;
};
export type OfficeApp = 'writer' | 'calc';
export type ComputerState = 'review' | 'researching' | 'paused' | 'starting' | 'ready' | 'sleeping' | 'failed';
export type ComputerView = {
  id: string;
  app: OfficeApp;
  content: string;
  agent: boolean;
  state: ComputerState;
  until: number;
  expires: number;
  saved: number;
  recoverUntil?: number;
  research?: ResearchProgress;
};
export type Control = { op: 'frame' | 'save' } | { op: 'click'; x: number; y: number } |
  { op: 'type'; text: string } | { op: 'key'; key: string };
export type OwnerCommand = Control | { op: 'recover' | 'research' | 'pause' | 'resume' | 'start' | 'sleep' | 'discard' | 'download' };
export type ComputerRequest =
  | { op: 'plan'; source: ResearchSource; connection: string | null }
  | { op: 'propose'; app: OfficeApp; content: string; connection: string | null }
  | { op: 'current' | 'purge' }
  | { op: 'status' | 'withdraw'; id: string; connection: string }
  | ({ id: string } & OwnerCommand);

export function validDraft(app: unknown, content: unknown) {
  if ((app !== 'calc' && app !== 'writer') || typeof content !== 'string' ||
      content.length > 60000 || new TextEncoder().encode(content).length > 60000 ||
      /[^\t\n\P{Cc}]/u.test(content) || /[\u202a-\u202e\u2066-\u2069]/u.test(content)) return false;
  if (app === 'writer') return true;
  const lines = content.split('\n');
  return lines.length <= 200 && lines.every(line => line.split('\t').length <= 24);
}
export const officeKeys = ['Return', 'Escape', 'Tab', 'BackSpace', 'Delete', 'Left', 'Right',
  'Up', 'Down', 'ctrl+z', 'ctrl+y', 'ctrl+b', 'ctrl+a'] as const;
