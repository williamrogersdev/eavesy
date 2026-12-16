import { test, expect } from 'bun:test';
import { freightQuery, rankFreight } from './freight';
import { freightCsv } from '../lib/freight';

const query = freightQuery({ city: ' Dallas ', state: 'tx' });
const example = { legal_name: 'Company A', classdef: 'PRIVATE PROPERTY', power_units: '45', dot_number: '456',
  crgo_paperprod: 'X', mcs150_date: new Date().toISOString().slice(0, 10).replaceAll('-', '') };

test('keeps locations in separate exact filters and bounds categories', () => {
  expect(query.url.searchParams.get('phy_city')).toBe('DALLAS');
  expect(query.url.searchParams.get('status_code')).toBe('A');
  expect(() => freightQuery({ city: 'Dallas', state: 'Texas' })).toThrow();
  expect(() => freightQuery({ city: 'Dallas', state: 'TX', category: 'constructor' })).toThrow();
  expect(freightQuery({ city: "O'Fallon", state: 'MO' }).url.searchParams.get('$where')).toBe(query.url.searchParams.get('$where'));
});

test('ranks current filings, deduplicates carriers, and excludes unrelated cargo', () => {
  const result = rankFreight(query, [
    { ...example, dot_number: '123', legal_name: 'Older', mcs150_date: '20160101', power_units: '500' },
    { ...example, dot_number: '789', legal_name: 'Other', crgo_paperprod: '' },
    { ...example, dot_number: '876', legal_name: 'For Hire', classdef: 'AUTHORIZED FOR HIRE' },
    example, { ...example, dot_number: '44', legal_name: 'Company A.', power_units: '2' },
  ]);
  expect(result.prospects.map((p) => p.dot)).toEqual(['456', '123']);
  expect(result.prospects[0].source).toContain('dot_number=456');
});

test('exports fifty rows with quoted text and no executable formula prefix', () => {
  const result = rankFreight(query, Array.from({ length: 60 }, (_, i) => ({
    ...example, dot_number: String(i), legal_name: '=X, "A"\n' + i,
  })));
  const csv = freightCsv(result);
  expect(csv).toContain("\"'=X, \"\"A\"\"");
  expect(csv.trim().split('\r\n')).toHaveLength(51);
});

test('discloses limited coverage and excludes the extra record used to detect it', () => {
  const more = { ...example, legal_name: 'Outside', dot_number: 999, power_units: '10000' };
  const result = rankFreight(query, [...Array(1000).fill(example), more]);
  expect(result.coverage).toContain('1,000 most recent');
  expect(result.prospects.map((p) => p.name)).toEqual(['Company A']);
  expect(rankFreight(query, [more]).prospects[0].dot).toBe('999');
});
