/**
 * The names and search words of Eavesy's own actions in the search window,
 * kept apart from their icons and handlers so tests can rank against them.
 * Capture actions use the same names as their shortcuts in Settings.
 */
export interface ActionText { title: string; subtitle: string; keywords: string }

export const EAVESY_ACTIONS = {
  'cmd:capture-history': {
    title: 'Capture history',
    subtitle: 'Everything you’ve recorded, written and captured',
    keywords: 'eavesy history captures recordings clips notes voice meetings screenshots',
  },
  'cmd:screenshot-history': {
    title: 'Your screenshots',
    subtitle: 'Browse, copy and paste recent screenshots',
    keywords: 'screenshots screenshot history images snaps pictures',
  },
  'cmd:downloads': {
    title: 'Your downloads',
    subtitle: 'Browse, paste and drag recent downloads',
    keywords: 'downloads download folder files recent drop attach',
  },
  'cmd:record-meeting': {
    title: 'Record meeting',
    subtitle: 'Both sides of a call: your mic and your Mac’s audio',
    keywords: 'record meeting call audio system mic eavesy',
  },
  'cmd:dictate': {
    title: 'Record voice note',
    subtitle: 'Talk, and Eavesy writes it down',
    keywords: 'voice note dictate mic speak transcribe record audio',
  },
  'cmd:screenshot': {
    title: 'Take screenshot',
    subtitle: 'Pick an area to save',
    keywords: 'screenshot screenshots capture screen image snap grab',
  },
  'cmd:record-screen': {
    title: 'Record screen',
    subtitle: 'Video of your screen, with sound and a transcript',
    keywords: 'record screen video recording demo capture',
  },
} as const satisfies Record<string, ActionText>;
