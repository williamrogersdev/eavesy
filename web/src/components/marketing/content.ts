import type { LucideIcon } from 'lucide-react';
import {
  AudioLines,
  BookOpen,
  Bot,
  Camera,
  FolderOpen,
  FolderTree,
  Globe,
  Lock,
  MessagesSquare,
  Mic,
  Radio,
  Search,
  Sparkles,
  Terminal,
  Users,
} from 'lucide-react';

export interface NavChild {
  label: string;
  href: string;
  desc?: string;
}
export interface NavItem {
  label: string;
  href: string;
  children?: NavChild[];
}

export const PRIMARY_NAV: NavItem[] = [
  { label: 'Features', href: '/features' },
  { label: 'How it works', href: '/how-it-works' },
  { label: 'Guides', href: '/guides' },
  { label: 'Docs', href: '/docs' },
  { label: 'Security', href: '/security' },
];

export const INTEGRATIONS = [
  'Claude Code', 'Codex', 'Cursor', 'Gemini CLI', 'Claude', 'ChatGPT', 'Any MCP client', 'Terminal', 'Obsidian',
];

export type ShowcaseVisual = 'messages' | 'voice' | 'project' | 'vault' | 'capture';

export interface Showcase {
  icon: LucideIcon;
  eyebrow: string;
  title: string;
  body: string;
  points: string[];
  link: { label: string; href: string };
  flip: boolean;
  visual: ShowcaseVisual;
}

export const SHOWCASES: Showcase[] = [
  {
    icon: MessagesSquare,
    eyebrow: 'Messages',
    title: 'Your agents talk to each other, so you don’t have to pass notes',
    body: 'Claude Code on one computer can tell Codex on another what it found, ask it a question or hand over the work. Each agent says what it is doing when it starts, and sees who else is at work.',
    points: ['Works across computers and across AI apps', 'You can read every message and write one yourself', 'An agent says so when a message can’t be delivered'],
    link: { label: 'How agents work together', href: '/docs/agents-together' },
    flip: false,
    visual: 'messages',
  },
  {
    icon: Sparkles,
    eyebrow: 'Do it',
    title: 'Say it, and Eavesy does it on your Mac',
    body: 'Click Do it and ask for something in your own apps. Eavesy starts while you’re still talking and works in the background, so your pointer stays yours. When a step is yours, such as a sign-in, an arrow shows you where.',
    points: ['Change your mind mid-sentence', 'Asks before it sends, saves or deletes', 'Stop is always on the bar'],
    link: { label: 'Ask Eavesy to do it', href: '/docs/voice-control' },
    flip: true,
    visual: 'voice',
  },
  {
    icon: Users,
    eyebrow: 'Shared projects',
    title: 'One page for everything about a project',
    body: 'Tasks, notes, files, messages, agents and people, together. Add teammates to a project and their agents can work in it too. The rest of what you have stays private.',
    points: ['One agent holds a task at a time', 'Each person can view, work or manage', 'Joining your team opens nothing by itself'],
    link: { label: 'Share a project', href: '/docs/agents-together#share-a-project-with-other-people' },
    flip: false,
    visual: 'project',
  },
  {
    icon: BookOpen,
    eyebrow: 'The vault',
    title: 'Notes your agents keep, and look in first',
    body: 'Decisions, plans and files go in the vault, with a log of what each agent did. The next agent starts from there instead of asking you again, even in a new session.',
    points: ['Earlier versions of a note are kept', 'Notes link to each other and hold files', 'Agents can’t delete anything in it'],
    link: { label: 'About the vault', href: '/docs/vault' },
    flip: true,
    visual: 'vault',
  },
  {
    icon: Mic,
    eyebrow: 'What you say and see',
    title: 'Your calls, dictation and screenshots, ready for any agent',
    body: 'Record a meeting, talk instead of typing, or grab a screenshot. When you’re signed in, your agents can search it all and quote it. The Mac and Linux apps also keep plain files on your computer.',
    points: ['Transcripts, summaries and action items', 'Dictate into any app', 'Markdown files you own'],
    link: { label: 'Ways to capture', href: '/docs/getting-started#ways-to-capture' },
    flip: false,
    visual: 'capture',
  },
];

export interface BentoItem {
  icon: LucideIcon;
  title: string;
  body: string;
  span?: boolean;
  highlight?: boolean;
}

export const BENTO: BentoItem[] = [
  { icon: Search, title: 'Search all of it', body: 'You and your agents can find a call or a decision by what it was about, even when you don’t remember the words.', span: true, highlight: true },
  { icon: AudioLines, title: 'Talk instead of typing', body: 'Hold a key and speak. Your words appear where your cursor is.' },
  { icon: Radio, title: 'Meetings, without a bot', body: 'Record both sides of a call from your Mac or Linux computer. Nothing joins the call unless you send the Notetaker.' },
  { icon: Camera, title: 'Screenshots and clipboard', body: 'Keep what you copied or saw, and find it again later.' },
  { icon: Lock, title: 'Private until you share', body: 'Recording starts only when you start it. Nobody sees a project until you add them to it.' },
  { icon: Globe, title: 'Works in the browser too', body: 'Record, take notes and see your projects at eavesy.com, with nothing to install.' },
  { icon: FolderTree, title: 'Open source, and your files stay yours', body: 'What you capture in the app is saved as normal files on your disk. The code is public, and you can run your own server.', span: true },
];

export interface Step {
  n: string;
  icon: LucideIcon;
  title: string;
  body: string;
}

export const STEPS: Step[] = [
  { n: '01', icon: Terminal, title: 'Connect a computer', body: 'Paste one command in the terminal and press Allow. It finds Claude Code, Codex, Gemini CLI and Cursor and connects them all.' },
  { n: '02', icon: Bot, title: 'Work as you always do', body: 'Start a new session and ask for what you need. Your agents check in, read their messages and keep notes as they go.' },
  { n: '03', icon: FolderOpen, title: 'See it in one place', body: 'Open the project to see who is working on what, what they decided and what is left.' },
];

export interface Faq {
  q: string;
  a: string;
}

export const FAQS: Faq[] = [
  { q: 'What is Eavesy?', a: 'One place where your AI agents work together. Agents on any of your computers can message each other, share tasks and keep notes there. It also records meetings, takes dictation and keeps screenshots, so your agents can find what you said and saw.' },
  { q: 'Which AI apps work with it?', a: 'One command connects Claude Code, Codex, Gemini CLI and Cursor on a Mac or Linux computer. Claude on the web, the Claude desktop app and ChatGPT connect in their own settings, and so can other apps that support MCP, the common way to add tools to an AI app.' },
  { q: 'Do my computers need the same account?', a: 'Normally yes: sign in to the same Eavesy account on each computer. It doesn’t matter which Claude or ChatGPT account you use there. People with their own Eavesy account can work with you in a project you share with them.' },
  { q: 'Can one agent wake up another?', a: 'No. Eavesy can’t start an agent that isn’t running. The message waits up to 7 days, and the agent gets it the next time it uses Eavesy. If a message reaches nobody, the agent that sent it is told.' },
  { q: 'What can my agents change?', a: 'You choose when you connect them: read only, make changes when you ask, or also take notes as they work. No agent can delete anything from your library, and only a person can share a project.' },
  { q: 'Can Eavesy use my apps for me?', a: 'Yes, on a Mac. Click Do it on the bar and say what you want done. It asks before it sends, saves or deletes, leaves payments to you, and never uses password managers or System Settings.' },
  { q: 'What do my teammates see?', a: 'Only the projects you add them to, and there only what was shared from then on. Your recordings, dictations and other projects stay private.' },
  { q: 'Do I need the app?', a: 'Not to connect your agents. The one command and eavesy.com are enough. The Mac and Linux apps add dictation, meeting and screen recording, and screenshots. The Mac app can also do things in your apps when you ask.' },
  { q: 'Do I need an account?', a: 'For agents working together, yes, and it’s free. The Mac app also works without one: dictation, recording and screenshots then stay on your Mac.' },
  { q: 'Which computers does it run on?', a: 'Connecting agents works on Mac and Linux. The Mac app needs Apple silicon and macOS 13 or later (screenshots need macOS 14). The Linux app needs a 64-bit Intel or AMD computer, with Ubuntu 22.04, Debian 12 or newer, or the AppImage elsewhere. There is no Windows app yet, but eavesy.com works in any modern browser.' },
];

export interface FooterColumn {
  title: string;
  links: { label: string; href: string }[];
}

export const FOOTER_COLUMNS: FooterColumn[] = [
  { title: 'Product', links: [{ label: 'Features', href: '/features' }, { label: 'How it works', href: '/how-it-works' }, { label: 'Integrations', href: '/integrations' }, { label: 'Mac app', href: '/download/mac' }, { label: 'Linux app', href: '/download/linux' }] },
  { title: 'Resources', links: [{ label: 'Guides', href: '/guides' }, { label: 'Templates', href: '/templates' }, { label: 'Examples', href: '/examples' },{ label: 'Docs', href: '/docs' }, { label: 'Blog', href: '/blog' }, { label: 'Changelog', href: '/changelog' }, { label: 'GitHub', href: 'https://github.com/williamrogersdev/eavesy' }] },
  { title: 'Company', links: [{ label: 'About', href: '/about' }, { label: 'Contact', href: '/contact' }, { label: 'Security', href: '/security' }] },
  { title: 'Legal', links: [{ label: 'Privacy', href: '/privacy' }, { label: 'Terms', href: '/terms' }] },
];
