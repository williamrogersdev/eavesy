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
  return value.replace(/[\r\n\u2028\u2029]+/g, ' ').trim();
}

function sanitizeHeading(value: string): string {
  return oneLine(value).replace(/^([#>*+-]+|\d+\.)\s*/g, '').trim();
}

function inlineCode(value: string): string {
  const flat = oneLine(value);
  let longest = 0;
  const matches = flat.match(/`+/g);
  if (matches) {
    for (const run of matches) {
      if (run.length > longest) longest = run.length;
    }
  }
  const fence = '`'.repeat(longest + 1);
  const pad = flat.startsWith('`') || flat.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${flat}${pad}${fence}`;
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
  const title = sanitizeHeading(input.title) || 'Screen Context';
  const lines: string[] = [`# ${title}`];

  const meta: string[] = [];
  if (input.capturedAt) {
    meta.push(`- **Captured**: ${new Date(input.capturedAt).toISOString()}`);
  }
  if (input.appName) {
    const app = inlineCode(input.appName);
    const bundle = input.bundleId ? inlineCode(input.bundleId) : '';
    meta.push(bundle ? `- **App**: ${app} (${bundle})` : `- **App**: ${app}`);
  }
  if (input.windowTitle) {
    meta.push(`- **Window**: ${inlineCode(input.windowTitle)}`);
  }
  if (input.pageUrl) {
    meta.push(`- **URL**: ${inlineCode(input.pageUrl)}`);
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
