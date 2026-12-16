import type { PageResult } from '@/server/browser-jobs';

export function browserCsv(results: PageResult[]) {
  const quote = (value: string) => '"' + value.replaceAll('"', '""') + '"';
  // Source URLs are canonical HTTPS addresses. Start free text with a fixed text label, even when the page
  // begins with a spreadsheet formula. Flatten line breaks for basic readers.
  return '\uFEFFSource,Status,Page text\r\n' + results.map((page) => [
    page.url, page.manual ? 'Owner note' : page.failed ? 'Failed' : page.truncated ? 'Excerpt' : 'Read',
    page.text ? 'Text: ' + page.text.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ') : '',
  ].map(quote).join(',')).join('\r\n') + '\r\n';
}
