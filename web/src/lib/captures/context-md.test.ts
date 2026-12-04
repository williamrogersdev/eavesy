import { describe, expect, test } from 'bun:test';
import { buildCaptureContextMd, buildCaptureEmbeddingText } from './context-md';

describe('buildCaptureContextMd', () => {
  test('renders metadata, selection, UI text, and visual transcript', () => {
    const md = buildCaptureContextMd({
      title: 'Cursor — auth.ts',
      capturedAt: Date.UTC(2026, 5, 1, 12, 0, 0),
      appName: 'Cursor',
      bundleId: 'com.todesktop.230313mzl4w4u92',
      windowTitle: 'auth.ts — eavesy',
      pageUrl: 'https://github.com/org/repo/pull/42',
      userNote: 'Check why token refresh loops here',
      selectedText: 'if (!session) return redirect();',
      axText: 'Explorer\nauth.ts\nTerminal',
      transcript: 'Code editor showing auth.ts line 42.',
    });

    expect(md).toContain('# Cursor — auth.ts');
    expect(md).toContain('- **App**: `Cursor` (`com.todesktop.230313mzl4w4u92`)');
    expect(md).toContain('- **Window**: `auth.ts — eavesy`');
    expect(md).toContain('- **URL**: `https://github.com/org/repo/pull/42`');
    expect(md).toContain('## Note\n\nCheck why token refresh loops here');
    expect(md).toContain('## Selected Text\n\n```\nif (!session) return redirect();\n```');
    expect(md).toContain('## Visible UI Text\n\n```\nExplorer\nauth.ts\nTerminal\n```');
    expect(md).toContain('## Image Text / Description\n\n```\nCode editor showing auth.ts line 42.\n```');
  });

  test('omits empty sections cleanly', () => {
    const md = buildCaptureContextMd({ title: 'Terminal' });
    expect(md).toBe('# Terminal\n');
  });

  test('neutralizes embedded newlines and Markdown structure in metadata and uses longer fences', () => {
    const md = buildCaptureContextMd({
      title: '## Fake Heading\nInjected',
      appName: 'App',
      windowTitle: 'Win\n## Heading',
      pageUrl: 'https://example.com\n- **App**: Fake',
      selectedText: '```ts\nconst x = 1;\n```',
    });
    expect(md).toContain('# Fake Heading Injected');
    expect(md).toContain('- **Window**: `Win ## Heading`');
    expect(md).toContain('- **URL**: `https://example.com - **App**: Fake`');
    expect(md).toContain('````\n```ts\nconst x = 1;\n```\n````');
  });
});

describe('buildCaptureEmbeddingText', () => {
  test('joins non-empty fields in semantic order', () => {
    const text = buildCaptureEmbeddingText({
      title: 'Linear Issue ENG-12',
      appName: 'Arc',
      windowTitle: 'ENG-12',
      pageUrl: null,
      userNote: 'Blocking release',
      selectedText: '',
      axText: 'Status: In Progress',
      transcript: null,
    });
    expect(text).toBe('Linear Issue ENG-12\n\nArc\n\nENG-12\n\nBlocking release\n\nStatus: In Progress');
  });
});
