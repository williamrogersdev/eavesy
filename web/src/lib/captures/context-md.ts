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

/** Build structured Markdown for AI agents from a screen context capture. */
export function buildCaptureContextMd(input: CaptureContextFields): string {
  const lines: string[] = [`# ${input.title.trim() || 'Screen Context'}`];

  const meta: string[] = [];
  if (input.capturedAt) {
    meta.push(`- **Captured**: ${new Date(input.capturedAt).toISOString()}`);
  }
  if (input.appName) {
    meta.push(
      input.bundleId
        ? `- **App**: ${input.appName} (\`${input.bundleId}\`)`
        : `- **App**: ${input.appName}`,
    );
  }
  if (input.windowTitle) {
    meta.push(`- **Window**: ${input.windowTitle}`);
  }
  if (input.pageUrl) {
    meta.push(`- **URL**: ${input.pageUrl}`);
  }
  if (meta.length > 0) {
    lines.push('', ...meta);
  }

  if (input.userNote?.trim()) {
    lines.push('', '## Note', '', input.userNote.trim());
  }
  if (input.selectedText?.trim()) {
    lines.push('', '## Selected Text', '', '```', input.selectedText.trim(), '```');
  }
  if (input.axText?.trim()) {
    lines.push('', '## Visible UI Text', '', input.axText.trim());
  }
  if (input.transcript?.trim()) {
    lines.push('', '## Image Text / Description', '', input.transcript.trim());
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
