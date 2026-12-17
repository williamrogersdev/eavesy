import type { Category } from './freight';

export type ResearchSource = { urls: string[] } | { city: string; state: string; category: Category };
export type ResearchProgress = {
  source: ResearchSource;
  completed: number;
  total: number;
  failed: number;
  rows: number;
};
export const officeApps = ['writer', 'calc', 'impress'] as const;
export type OfficeApp = typeof officeApps[number];
export const officeFiles = {
  writer: { label: 'Writer', extension: 'odt', mime: 'text', unit: 'Section' },
  calc: { label: 'Calc', extension: 'ods', mime: 'spreadsheet', unit: 'Row' },
  impress: { label: 'Impress', extension: 'odp', mime: 'presentation', unit: 'Slide' },
} as const;
export type OfficeWorkflow = {
  recoveryId?: string;
  steps: string[];
  completed: number;
  phase: 'pending' | 'running' | 'paused' | 'stopped' | 'complete' | 'interrupted';
};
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
  workflow?: OfficeWorkflow;
};
export type Control = { op: 'frame' | 'save' } | { op: 'click'; x: number; y: number } |
  { op: 'type'; text: string } | { op: 'key'; key: string };
export type OwnerCommand = Control | { op: 'continue'; recoveryId: string } | { op: 'run' | 'takeover' | 'recover' | 'research' | 'pause' | 'resume' | 'start' | 'sleep' | 'discard' | 'download' };
export const trayControls = ['pauseResearch', 'resumeResearch', 'finishResearch', 'pauseEdits', 'resumeEdits', 'stopEdits'] as const;
export type TrayControl = typeof trayControls[number];
export type ComputerRequest =
  | { op: 'tray'; connection: string; control?: { id: string; action: TrayControl } }
  | { op: 'plan'; source: ResearchSource; connection: string | null }
  | { op: 'propose'; app: OfficeApp; content: string; steps?: string[]; connection: string | null }
  | { op: 'current' | 'purge' }
  | { op: 'status' | 'withdraw'; id: string; connection: string }
  | ({ id: string } & OwnerCommand);

export function validDraft(app: unknown, content: unknown) {
  if ((app !== 'calc' && app !== 'writer' && app !== 'impress') || typeof content !== 'string' ||
      content.length > 60000 || new TextEncoder().encode(content).length > 60000 ||
      /[^\t\n\P{Cc}]/u.test(content) || /[\u202a-\u202e\u2066-\u2069]/u.test(content)) return false;
  if (app === 'writer') return true;
  if (app === 'impress') {
    const lines = content.split('\n');
    return lines.length <= 5 && !content.includes('\t') &&
      lines.every((text, i) => !!text.trim() && text.length <= (i ? 72 : 44));
  }
  const lines = content.split('\n');
  return lines.length <= 200 && lines.every(line => line.split('\t').length <= 24);
}
export const officeKeys = ['Return', 'Escape', 'Tab', 'BackSpace', 'Delete', 'Left', 'Right',
  'Up', 'Down', 'ctrl+z', 'ctrl+y', 'ctrl+b', 'ctrl+a'] as const;

export function validSteps(app: OfficeApp, content: string, steps: unknown): steps is string[] {
  if (!Array.isArray(steps) || !steps.length || steps.length > 24) return false;
  if (!steps.every((step: unknown) => typeof step === 'string' && !!step.trim() && validDraft(app, step))) return false;
  if (app === 'calc' && (content.split('\n').length + steps.length > 200 ||
      steps.some((row: string) => row.includes('\n')))) return false;
  return new TextEncoder().encode([content, ...(steps as string[])].join('\n')).length <= 60000;
}
