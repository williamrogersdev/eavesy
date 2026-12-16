import { expect, test } from 'bun:test';
import { browserCsv } from './browser-export';

test('exports quoted page excerpts and preserves failed sources', () => {
  const csv = browserCsv([
    { url: 'https://example.org/', text: '=SUM(1,2)\r\n\u2028\u2029"quote"', truncated: true },
    { url: 'https://example.org/info', failed: true },
  ]);
  expect(csv.split('\r\n')).toEqual([
    '\uFEFFSource,Status,Page text',
    '"https://example.org/","Excerpt","Text: =SUM(1,2) ""quote"""',
    '"https://example.org/info","Failed",""', '',
  ]);
});
