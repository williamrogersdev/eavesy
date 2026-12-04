export interface CaptureContextFields {
  title: string;
  capturedAt?: number;
  appName?: string | null;
  bundleId?: string | null;
  windowTitle?: string | null;
  pageUrl?: string | null;
  userNote?: string | null;
  selectedText?: string | null;
  axText?: string | null;
  transcript?: string | null;
}

function oneLine(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

function codeFenceFor(content: string): string {
  let longest = 2;
  const matches = content.match(/`+/g);
  if (matches) {
    for (const run of matches) {
      if (run.length > longest) longest = run.length;
    }
  }
  return '`'.repeat(longest + 1);
}

/** Build structured Markdown for AI agents from a screen context capture. */
export function buildCaptureContextMd(input: CaptureContextFields): string {
  const title = oneLine(input.title) || 'Screen Context';
  const lines: string[] = [`# ${title}`];

  const meta: string[] = [];
  if (input.capturedAt) {
    meta.push(`- **Captured**: ${new Date(input.capturedAt).toISOString()}`);
  }
  if (input.appName) {
    const app = oneLine(input.appName);
    const bundle = input.bundleId ? oneLine(input.bundleId) : '';
    meta.push(bundle ? `- **App**: ${app} (\`${bundle}\`)` : `- **App**: ${app}`);
  }
  if (input.windowTitle) {
    meta.push(`- **Window**: ${oneLine(input.windowTitle)}`);
  }
  if (input.pageUrl) {
    meta.push(`- **URL**: ${oneLine(input.pageUrl)}`);
  }
  if (meta.length > 0) {
    lines.push('', ...meta);
  }

  if (input.userNote?.trim()) {
    lines.push('', '## Note', '', input.userNote.trim());
  }
  if (input.selectedText?.trim()) {
    const sel = input.selectedText.trim();
    const fence = codeFenceFor(sel);
    lines.push('', '## Selected Text', '', fence, sel, fence);
  }
  if (input.axText?.trim()) {
    const ax = input.axText.trim();
    const fence = codeFenceFor(ax);
    lines.push('', '## Visible UI Text', '', fence, ax, fence);
  }
  if (input.transcript?.trim()) {
    const tr = input.transcript.trim();
    const fence = codeFenceFor(tr);
    lines.push('', '## Image Text / Description', '', fence, tr, fence);
  }

  return `${lines.join('\n')}\n`;
}

/** Flatten capture context fields into plain searchable text for embeddings. */
export function buildCaptureEmbeddingText(input: CaptureContextFields): string {
  const parts = [
    input.title,
    input.appName,
    input.windowTitle,
    input.pageUrl,
    input.userNote,
    input.selectedText,
    input.axText,
    input.transcript,
  ]
    .map((v) => v?.trim())
    .filter((v): v is string => Boolean(v));
  return parts.join('\n\n');
}
