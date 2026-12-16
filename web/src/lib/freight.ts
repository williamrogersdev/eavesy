export const categories = {
  pallet: 'Packaged goods and produce',
  food: 'Food and beverages',
  materials: 'Building materials and metals',
  agriculture: 'Farm supplies and feed',
};
export type Category = keyof typeof categories;
export interface Prospect {
  name: string;
  dot: string;
  cargo: string[];
  powerUnits: number;
  filed: string;
  source: string;
}
export interface FreightReport {
  city: string;
  state: string;
  category: Category;
  retrieved: string;
  coverage: string;
  prospects: Prospect[];
  caveat: string;
}

export function freightCsv(report: FreightReport) {
  const cell = (raw: string) => {
    const text = raw.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ').trim();
    return '"' + (/^[=+@\-＝＋＠－]/u.test(text) ? "'" : '') + text.replaceAll('"', '""') + '"';
  };
  return '\uFEFF' + [
    ['Company', 'City', 'State', 'Reported cargo', 'Power units', 'MCS-150 date', 'USDOT', 'Source', 'Retrieved UTC', 'Qualification'],
    ...report.prospects.map((p) => [p.name, report.city, report.state, p.cargo.join(', '), String(p.powerUnits),
      p.filed, p.dot, p.source, report.retrieved, report.caveat + ' ' + report.coverage]),
  ].map((row) => row.map(cell).join(',')).join('\r\n') + '\r\n';
}
