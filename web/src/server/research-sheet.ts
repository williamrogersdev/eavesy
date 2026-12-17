import type { BrowserRun } from '@cloudflare/workers-types';
import type { ResearchSource, ResearchProgress } from '../lib/cloud-computer';
import { publicPages, readPublicPage } from './browser-jobs';
import { freightQuery, readFreight } from './freight';

// Normalize at proposal time so the owner's review and the worker use the
// same addresses. Only these two public read operations can feed a desktop.
export function researchSource(args: Record<string, unknown>): ResearchSource {
  if (args.urls !== undefined) {
    if (args.city !== undefined || args.state !== undefined || args.category !== undefined) {
      throw new Error('Choose one research source.');
    }
    return { urls: publicPages(args.urls) };
  }
  const { city, state, category } = freightQuery(args);
  return { city, state, category };
}

const encoder = new TextEncoder();
function cell(text: string, limit = 680) {
  const clean = text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ').trim();
  const bytes = encoder.encode(clean);
  if (bytes.length <= limit) return clean;
  return new TextDecoder().decode(bytes.slice(0, limit - 3)).replace(/\uFFFD$/, '') + '…';
}

export function beginResearch(source: ResearchSource): ResearchProgress {
  return { source, completed: 0, failed: 0, rows: 0, total: 'urls' in source ? source.urls.length : 1 };
}

export function researchHeader(source: ResearchSource) {
  return 'urls' in source
    ? 'Source\tStatus\tChecked UTC\tPage excerpt'
    : 'Company\tCity\tState\tReported cargo\tPower units\tMCS-150 date\tUSDOT\tSource\tRetrieved UTC\tQualification';
}

// Return literal TSV cells. Each page fits in 1,200 bytes including the
// source, timestamp and outcome, even if the excerpt uses multibyte text.
export async function researchRows(progress: ResearchProgress, browser?: BrowserRun) {
  const { source, completed } = progress;
  if ('urls' in source) {
    if (!browser) throw new Error('Browser unavailable');
    const url = source.urls[completed];
    const result = await readPublicPage(browser, url);
    if (!result.text) throw new Error('Unreadable page');
    return [[url, 'Read', new Date().toISOString(), cell(result.text)].join('\t')];
  }
  const report = await readFreight(freightQuery(source));
  return report.prospects.map(p => [
    cell(p.name, 180), report.city, report.state, cell(p.cargo.join(', '), 160), String(p.powerUnits), p.filed, p.dot,
    p.source, report.retrieved, cell(report.caveat + ' ' + report.coverage, 190),
  ].join('\t'));
}

export function unreadable(progress: ResearchProgress) {
  const { source, completed } = progress;
  const now = new Date().toISOString();
  return 'urls' in source
    ? [source.urls[completed], 'Failed', now, ''].join('\t')
    : ['Registry unavailable', source.city, source.state, '', '', '', '', 'https://data.transportation.gov/', now,
      'Search failed. No purchasing evidence.'].join('\t');
}
