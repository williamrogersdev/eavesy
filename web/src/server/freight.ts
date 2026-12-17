import type { D1Database } from '@cloudflare/workers-types';
import type { Category, FreightReport, Prospect } from '../lib/freight';
import { consumeRateLimit } from './rate-limit-store';

export class FreightError extends Error {}
const fields: Record<string, string> = {
  crgo_produce: 'Fresh produce', crgo_paperprod: 'Paper products', crgo_beverages: 'Beverages',
  crgo_coldfood: 'Refrigerated food', crgo_meat: 'Meat', crgo_bldgmat: 'Building materials',
  crgo_metalsheet: 'Metal sheets, coils or rolls', crgo_farmsupp: 'Farm supplies', crgo_grainfeed: 'Grain, feed or hay',
};
const groups: Record<Category, string[]> = {
  pallet: ['crgo_produce', 'crgo_paperprod', 'crgo_beverages', 'crgo_coldfood'],
  food: ['crgo_produce', 'crgo_beverages', 'crgo_coldfood', 'crgo_meat'],
  materials: ['crgo_bldgmat', 'crgo_metalsheet'],
  agriculture: ['crgo_farmsupp', 'crgo_grainfeed'],
};
const endpoint = 'https://data.transportation.gov/resource/az4n-8mr2.json';

export function freightQuery(input: Record<string, unknown>) {
  const city = typeof input.city === 'string' ? input.city.trim().toUpperCase() : '';
  const state = typeof input.state === 'string' ? input.state.trim().toUpperCase() : '';
  const category = input.category ?? 'pallet';
  if (!/^[A-Z][A-Z .'-]{0,59}$/.test(city) || !/^[A-Z]{2}$/.test(state) ||
      typeof category !== 'string' || !Object.hasOwn(groups, category)) {
    throw new FreightError('Enter a US city, two-letter state and cargo group.');
  }
  const columns = groups[category as Category];
  const url = new URL(endpoint);
  url.searchParams.set('$select', ['legal_name', 'dot_number', 'power_units', 'mcs150_date', 'classdef', ...columns].join(','));
  // Socrata simple filters keep the user-supplied location outside the query expression.
  url.searchParams.set('phy_city', city);
  url.searchParams.set('phy_state', state);
  url.searchParams.set('status_code', 'A');
  url.searchParams.set('$where', "classdef like '%PRIVATE PROPERTY%' AND (" + columns.map((key) => key + "='X'").join(' OR ') + ')');
  url.searchParams.set('$order', 'mcs150_date DESC NULL LAST,dot_number ASC');
  url.searchParams.set('$limit', '1001');
  return { url, city, state, category: category as Category, columns };
}

export function rankFreight(query: ReturnType<typeof freightQuery>, rows: unknown): FreightReport {
  if (!Array.isArray(rows)) throw new FreightError('The federal registry returned an unexpected response.');
  const prospects: Prospect[] = [];
  for (const raw of rows.slice(0, 1000) as unknown[]) {
    if (!raw || typeof raw !== 'object') continue;
    const row = raw as Record<string, unknown>;
    const name = typeof row.legal_name === 'string' ? row.legal_name.trim() : '';
    const dot = typeof row.dot_number === 'number' ? String(row.dot_number) : row.dot_number;
    const cargo = query.columns.filter((k) => row[k] === 'X').map((k) => fields[k]);
    const powerUnits = Number(row.power_units);
    if (!name || typeof dot !== 'string' || !/^\d{1,10}$/.test(dot) || !cargo.length ||
        !Number.isSafeInteger(powerUnits) || powerUnits < 1 ||
        typeof row.classdef !== 'string' || !row.classdef.split(';').map((s) => s.trim()).includes('PRIVATE PROPERTY')) continue;
    const date = typeof row.mcs150_date === 'string' && /^\d{8}$/.test(row.mcs150_date) ? row.mcs150_date : '';
    prospects.push({ name, dot, cargo, powerUnits,
      filed: date ? date.slice(0, 4) + '-' + date.slice(4, 6) + '-' + date.slice(6) : '',
      source: endpoint + '?dot_number=' + dot + '&$select=legal_name,dot_number,classdef,phy_city,phy_state,power_units,mcs150_date,' + query.columns.join(',') });
  }
  const today = new Date();
  const cutoff = new Date(Date.UTC(today.getUTCFullYear() - 3, today.getUTCMonth(), today.getUTCDate())).toISOString().slice(0, 10);
  const recent = (p: Prospect) => Number(p.filed >= cutoff && p.filed <= today.toISOString().slice(0, 10));
  prospects.sort((a, b) => recent(b) - recent(a) || b.powerUnits - a.powerUnits || b.filed.localeCompare(a.filed) || a.dot.localeCompare(b.dot));
  const names = new Set<string>();
  const ids = new Set<string>();
  const unique = prospects.filter((p) => {
    const key = p.name.toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!key || names.has(key) || ids.has(p.dot)) return false;
    names.add(key);
    ids.add(p.dot);
    return true;
  });
  return { city: query.city, state: query.state, category: query.category, retrieved: new Date().toISOString(),
    coverage: rows.length > 1000 ? 'Ranked only the 1,000 most recent matching registrations.' :
      'Reviewed ' + rows.length + ' matching registrations.',
    prospects: unique.slice(0, 50), caveat: 'FMCSA private property carrier. Purchasing activity unverified.' };
}

export async function findFreight(db: D1Database, owner: string, input: Record<string, unknown>) {
  const query = freightQuery(input);
  const rate = await consumeRateLimit(db, { key: 'freight:' + owner, limit: 20, windowSec: 3600, failMode: 'closed' });
  if (!rate.allowed) throw new FreightError('Search limit reached. Try again later.');
  return readFreight(query);
}

export async function readFreight(query: ReturnType<typeof freightQuery>) {
  try {
    // Only the public registry response is cacheable. The authenticated
    // endpoint and its account-specific limits still run for each request.
    const response = await fetch(query.url.href, {
      signal: AbortSignal.timeout(15000), redirect: 'manual',
      cf: { cacheEverything: true, cacheTtlByStatus: { '200': 900, '300-599': -1 } },
    });
    if (response.status === 429) throw new FreightError('The FMCSA registry is limiting requests. Try again later.');
    if (!response.ok) throw new Error();
    return rankFreight(query, await response.json());
  } catch (error) {
    if (error instanceof FreightError) throw error;
    throw new FreightError('The FMCSA registry is unavailable. Try again later.');
  }
}
