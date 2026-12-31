export const siteConfig = {
  name: 'Eavesy',
  tagline: 'Where your AI agents work together.',
  url: 'https://eavesy.com',
  description:
    'Eavesy lets your AI agents on different computers message each other, share tasks and keep notes in one place, next to your meetings, dictation and screenshots. Free and open source.',
  shortDescription:
    'One place for your AI agents to message each other, share tasks and keep notes, next to what you record and save.',
  twitter: '@eavesy',
  github: 'https://github.com/williamrogersdev/eavesy',
  contactEmail: 'hello@eavesy.com',
  supportEmail: 'support@eavesy.com',
} as const;

export type ChangeFreq =
  | 'always'
  | 'hourly'
  | 'daily'
  | 'weekly'
  | 'monthly'
  | 'yearly'
  | 'never';

export interface RouteEntry {
  path: string;
  changeFrequency: ChangeFreq;
  priority: number;
}

export const MARKETING_ROUTES: RouteEntry[] = [
  { path: '/guides', changeFrequency: 'weekly', priority: 0.7 },
  { path: '/templates', changeFrequency: 'monthly', priority: 0.7 },
  { path: '/examples', changeFrequency: 'monthly', priority: 0.7 },
  { path: '/', changeFrequency: 'weekly', priority: 1 },
  { path: '/features', changeFrequency: 'monthly', priority: 0.9 },
  { path: '/how-it-works', changeFrequency: 'monthly', priority: 0.8 },
  { path: '/integrations', changeFrequency: 'monthly', priority: 0.7 },
  { path: '/docs', changeFrequency: 'weekly', priority: 0.7 },
  { path: '/blog', changeFrequency: 'daily', priority: 0.7 },
  { path: '/changelog', changeFrequency: 'weekly', priority: 0.6 },
  { path: '/about', changeFrequency: 'monthly', priority: 0.5 },
  { path: '/contact', changeFrequency: 'yearly', priority: 0.4 },
  { path: '/security', changeFrequency: 'monthly', priority: 0.5 },
  { path: '/download/mac', changeFrequency: 'monthly', priority: 0.8 },
  { path: '/download/linux', changeFrequency: 'monthly', priority: 0.7 },
  { path: '/privacy', changeFrequency: 'yearly', priority: 0.3 },
  { path: '/terms', changeFrequency: 'yearly', priority: 0.3 },
];

export function absoluteUrl(path = '/'): string {
  if (path === '/') return siteConfig.url;
  return `${siteConfig.url}${path.startsWith('/') ? path : `/${path}`}`;
}
