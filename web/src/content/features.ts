import type { LucideIcon } from 'lucide-react';
import {
  BookOpen,
  Brain,
  ClipboardPaste,
  FileText,
  FolderTree,
  Lock,
  MessagesSquare,
  Mic,
  MonitorCheck,
  Radio,
  Search,
  Sparkles,
  Users,
} from 'lucide-react';

export interface FeatureHighlight {
  title: string;
  body: string;
}

export interface FeaturePage {
  slug: string;
  icon: LucideIcon;
  eyebrow: string;
  name: string;
  title: string;
  description: string;
  intro: string;
  highlights: FeatureHighlight[];
  faqs?: { q: string; a: string }[];
  related?: string[];
  availability?: 'coming-soon';
}

export const FEATURE_PAGES: FeaturePage[] = [
  {
    slug: 'agents-together', icon: MessagesSquare, eyebrow: 'Agents together', name: 'Agents that talk to each other',
    title: 'Let your AI agents talk to each other',
    description: 'Agents on different computers and in different AI apps see who is working on what, message each other and hand over tasks.',
    intro: 'You no longer have to carry news from one agent to the next. An agent checks in when it starts work: it learns who else is at work, gets its messages and sees the open tasks. When it finds something another agent needs, it can say so itself. You can read all of it, and join in.',
    highlights: [
      { title: 'Across computers and apps', body: 'Claude Code on a Mac can write to Codex on a Linux laptop, as long as both are connected to Eavesy.' },
      { title: 'Tasks with one owner', body: 'An agent claims a task before it starts, so two don’t do the same work. It logs what it finds and can hand the task back.' },
      { title: 'Work that survives a reset', body: 'Say “carry on with the billing work” in a new session. The agent finds the task with its decisions, limits and next steps.' },
      { title: 'No silent failures', body: 'If a message reaches nobody, the agent that sent it is told, so it can tell you which computer isn’t connected.' },
    ],
    faqs: [
      { q: 'Can a message start an agent that isn’t running?', a: 'No. The message waits up to 7 days, and the agent gets it the next time it uses Eavesy.' },
      { q: 'Do agents do this without being asked?', a: 'Connecting a computer adds instructions that tell Claude Code, Codex and Gemini CLI to check in and message each other. Claude Code and Codex are also given waiting messages when a session starts and before each prompt.' },
    ],
    related: ['connect-a-computer', 'shared-projects', 'vault'],
  },
  {
    slug: 'voice-control', icon: Sparkles, eyebrow: 'Do it', name: 'Ask Eavesy to do it',
    title: 'Say what you want done, and it happens in your Mac apps',
    description: 'Talk to Eavesy and it works in your own apps in the background. It asks before anything that matters and points to the steps that are yours.',
    intro: 'Click Do it on the bar, or press ⌥⇧Space, and say what you want. Eavesy starts while you’re still talking and tells you what it is doing. Your pointer and the app you’re in stay where they are for nearly every step.',
    highlights: [
      { title: 'Change your mind as you go', body: 'What you say next changes what it does next. Say “stop”, or press Stop on the bar.' },
      { title: 'You approve what counts', body: 'It asks before it sends, saves, deletes or shares. Paying always stays with you.' },
      { title: 'An arrow for your part', body: 'For a sign-in or a code from your phone, it draws an arrow at the exact spot and carries on when you’re done.' },
      { title: 'Keys moved without showing them', body: 'It can put an API key from one page into another. You say yes each time, and no agent sees the value.' },
    ],
    faqs: [
      { q: 'What can’t it use?', a: 'Password managers, System Settings, code editors, terminal windows and other agents’ apps are never available to it.' },
      { q: 'Does it work on Linux?', a: 'No, only in the Mac app.' },
    ],
    related: ['agents-together', 'dictation', 'privacy'],
  },
  {
    slug: 'shared-projects', icon: Users, eyebrow: 'Shared projects', name: 'Shared projects',
    title: 'One page for a project, for you, your team and your agents',
    description: 'A project keeps its tasks, notes, files, messages, agents, people and log on one page. You choose who sees it and what they may do.',
    intro: 'Open a project to see what is going on in it. Add someone from your team and their agents can work there with yours. Everything outside the project stays private.',
    highlights: [
      { title: 'View, work or manage', body: 'Choose what each person may do in each project. Being in your team, or running it, opens no project by itself.' },
      { title: 'Shared from then on', body: 'What you filed before you added the first person stays private until you share it.' },
      { title: 'A place for the rest', body: 'What belongs to no project goes in General, and you or an agent can move it to a project later.' },
      { title: 'Only people share', body: 'You, or someone who manages the project, add people on the website. An agent can’t.' },
    ],
    faqs: [
      { q: 'What happens when someone leaves a project?', a: 'The notes they shared stay in the project. Their private ones go with them.' },
    ],
    related: ['agents-together', 'vault', 'privacy'],
  },
  {
    slug: 'vault', icon: BookOpen, eyebrow: 'The vault', name: 'The vault',
    title: 'Notes your agents write, and read before they ask you',
    description: 'A shared place for your agents’ notes and files, with a log of what each one did. The next agent starts from there.',
    intro: 'Agents forget when a session ends. In the vault they keep decisions, plans and results by project, so another agent, or the same one next week, can pick up from them. You read and edit the same notes on the web.',
    highlights: [
      { title: 'Kept as they go', body: 'Allow it once when you connect an agent, and it takes notes and logs its work without being told each time.' },
      { title: 'Nothing is written over for good', body: 'When a note is rewritten, the text before it is kept. You can read it or bring it back.' },
      { title: 'Files and links', body: 'Notes can hold files up to 25 MB each and link to one another.' },
      { title: 'You stay in charge', body: 'Agents can’t delete notes or files, or rewrite a note you wrote. The log shows who changed what, and when.' },
    ],
    related: ['agents-together', 'shared-projects', 'semantic-search'],
  },
  {
    slug: 'connect-a-computer', icon: MonitorCheck, eyebrow: 'One command', name: 'Connect a computer',
    title: 'Connect every agent on a computer with one command',
    description: 'Paste one line in the terminal of a Mac or Linux computer and press Allow. Claude Code, Codex, Gemini CLI and Cursor are connected together.',
    intro: 'Run curl -fsSL https://eavesy.com/connect.sh | sh in the terminal. It lists the agents it found, opens a page where you name the computer and choose what they may do, and sets them up. Start a new session in each agent and they are ready.',
    highlights: [
      { title: 'See what’s connected', body: 'The Agents page lists your computers, the agents on each and when they last used Eavesy.' },
      { title: 'Works over SSH', body: 'If no page opens, use the link on your phone or another computer.' },
      { title: 'A key for each agent', body: 'Every agent gets its own. A key stops working after 90 days without use.' },
      { title: 'Easy to undo', body: 'Disconnect a computer on the Agents page, or run the command with --remove to take the changes out too.' },
    ],
    faqs: [
      { q: 'Do I need the Eavesy app?', a: 'No. You need a free Eavesy account and a terminal. The app adds dictation, recording and screenshots.' },
      { q: 'What about Claude on the web and ChatGPT?', a: 'Add Eavesy in their own settings. That one connection works on every computer where you use that app.' },
    ],
    related: ['agents-together', 'vault', 'shared-projects'],
  },
  {
    slug: 'walkthroughs', icon: Radio, eyebrow: 'Screen and voice', name: 'Walkthroughs',
    title: 'Record a walkthrough your AI can investigate',
    description: 'Capture screen video and narration on your Mac. Review the transcript, add visual evidence, and hand the context to your AI assistant.',
    intro: 'Use Video mode to show a bug, design, or product flow while explaining what you see. Eavesy saves the recording locally and processes signed-in audio into a transcript and brief. Share the text and the visual evidence your agent needs.',
    highlights: [
      { title: 'Screen, microphone, and computer audio', body: 'Video mode captures the walkthrough after you grant the required macOS permissions.' },
      { title: 'Keep the source files', body: 'The recording stays in a normal folder with available transcript, brief, and metadata files.' },
      { title: 'Choose the evidence to share', body: 'Add screenshots or a supported video attachment when your task needs visual inspection. A transcript alone does not describe every visible detail.' },
      { title: 'Clear processing boundaries', body: 'On-device captions can provide preliminary words. Sign in for the cloud transcript and brief. Version 0.5.4 does not automatically extract a visual frame timeline.' },
    ],
    related: ['bot-free-capture', 'transcription', 'files-you-own'],
  },
  {
    slug: 'quick-capture',
    icon: ClipboardPaste,
    eyebrow: 'Drop things in',
    name: 'Quick capture',
    title: 'Drop text, images, and screenshots into your context library',
    description:
      'In the Mac app, press ⌘V to save clipboard text or an image, or take a screenshot. Each one is stored as a Markdown or image file you can copy into any AI agent.',
    intro:
      'Not everything your AI needs is a recording. Open the Eavesy launcher with ⌘⇧Space and press ⌘V: text on your clipboard is saved as a Markdown note and an image is saved as a PNG, both in your capture history. Take a screenshot from the same window, or drop a file in. Everything lands in a normal folder on your disk, next to your recordings. When you are signed in, notes, screenshots and images also sync to your other Macs; signed out, they stay on this one.',
    highlights: [
      { title: 'Clipboard text and images', body: 'Press ⌘V in the launcher to save whatever you copied last, a message, an order, a snippet of code, or an image, as a capture.' },
      { title: 'Screenshots', body: 'Take a screenshot of your display from the launcher (macOS 14 or later). Eavesy’s own window is left out of the image.' },
      { title: 'Plain files', body: 'Text is stored as note.md and images as PNG files in a folder you can open, grep, or point an agent at.' },
      { title: 'Drop in files', body: 'Drop images, Markdown or text files, audio, or video onto the launcher to keep a copy with the rest of your context.' },
    ],
    faqs: [
      { q: 'Can I drop in a message or an order?', a: 'Copy it and press ⌘V in the Eavesy launcher. It is saved as a Markdown note. Capturing directly from other apps is not available yet.' },
    ],
    related: ['files-you-own', 'dictation', 'live-summary'],
  },
  {
    slug: 'bot-free-capture',
    icon: Radio,
    eyebrow: 'Eyes and ears',
    name: 'Talk, meetings and video',
    title: 'Record your voice, your calls, or your screen from your Mac',
    description:
      'Talk records your mic. Meeting records your mic and the audio your Mac plays. Video records your screen, its audio, and your mic. Record from your Mac with no meeting link, or send the Notetaker to a call you can’t capture locally.',
    intro:
      'Eavesy records from your Mac by default, and can send a visible Notetaker to a call you can’t capture locally. Pick the mode that fits: Talk for dictation and voice memos, Meeting for both sides of a call or a conversation in the room, and Video for walkthroughs and bug reports. You choose when it starts and stay in control of consent and sharing.',
    highlights: [
      { title: 'Three modes', body: 'Talk uses your mic only. Meeting adds the audio your Mac plays, without recording the screen. Video records your screen, its audio, and your mic.' },
      { title: 'From your Mac, or with a Notetaker', body: 'Recording from your Mac adds nothing to the participant list. For a call you can’t record from your Mac, you can send a visible Eavesy Notetaker instead. Either way, you handle consent according to your organization and local requirements.' },
      { title: 'Works in person too', body: 'No meeting link required. Record a hallway conversation, a workshop, or a 1:1 over coffee the same way you record a Zoom call.' },
      { title: 'Shortcuts to start', body: 'Press ⌘⇧D to talk from anywhere, or ⌘⇧Space to open the launcher and start a meeting or video.' },
    ],
    faqs: [
      { q: 'Does anyone on the call know I’m recording?', a: 'Recording from your Mac does not add a participant to the call. The optional Notetaker joins under the visible name “Eavesy Notetaker” and says in the chat that it is transcribing. Tell participants when required and follow the consent laws in your jurisdiction and your organization’s policy.' },
      { q: 'Does it work for in-person meetings?', a: 'Yes. Meeting mode records your Mac’s microphone directly, so no meeting link is needed. It works in the room just as well as on a call.' },
    ],
    related: ['live-summary', 'transcription', 'privacy'],
  },
  {
    slug: 'live-summary',
    icon: Brain,
    eyebrow: 'AI-ready brief',
    name: 'AI-ready brief',
    title: 'A brief your AI agent can actually use',
    description:
      'Stop recording and get a clean Markdown brief — TL;DR, key decisions, the steps you took, and the full transcript. Copy it into Claude, Cursor, or ChatGPT in one click.',
    intro:
      'Long Mac recordings are processed in recoverable rolling segments, and the completed session is finalized after you stop: a polished title, a TL;DR, the decisions and steps, all sitting on top of the complete transcript. It’s structured as Markdown so you can paste it straight into an AI agent — no reformatting, no re-explaining what it missed.',
    highlights: [
      { title: 'Built to paste into agents', body: 'Clean Markdown with clear sections — copy the whole brief into Claude, Cursor, or ChatGPT as structured context.' },
      { title: 'Decisions & steps', body: 'Commitments, next steps, and the actions you took are pulled out and grouped for review against the original transcript.' },
      { title: 'Shape every brief', body: 'Edit the Markdown directly, re-run a session with built-in coding, research, customer, and meeting formats, or create your own reusable template.' },
      { title: 'The full transcript, always', body: 'The brief stays attached to the complete, copyable transcript, so you retain the source material.' },
    ],
    faqs: [
      { q: 'Can I change how the brief is structured?', a: 'Yes. Edit a completed brief directly, regenerate it with a built-in format, or create a reusable custom template in Settings.' },
    ],
    related: ['transcription', 'templates', 'bot-free-capture'],
  },
  {
    slug: 'transcription',
    icon: FileText,
    eyebrow: 'Accurate transcription',
    name: 'Transcription',
    title: 'Live captions on your Mac, full transcripts in the cloud',
    description:
      'On-device live captions while you record, then a Whisper transcript in the cloud that replaces them. English by default, with other languages and automatic detection in Settings.',
    intro:
      'The Mac app writes live captions on your Mac as you speak, with no account needed. When you sign in, audio uploads in segments and Whisper produces a full transcript that replaces the captions. Meetings are labelled You and Them by track. Add custom words so names and jargon come out right.',
    highlights: [
      { title: 'Recoverable rolling segments', body: 'Long recordings upload in segments while you record, limiting how much a crash or network interruption can affect.' },
      { title: 'Your language, your words', body: 'English by default. Pick another language or automatic detection, and add up to 100 custom words, under Settings → Transcription.' },
      { title: 'Portable output', body: 'Copy or export the transcript as Markdown; Mac sessions also keep the source files in a normal folder.' },
      { title: 'Always included', body: 'You always get the complete transcript, never just a summary.' },
    ],
    related: ['live-summary', 'semantic-search', 'files-you-own'],
  },
  {
    slug: 'semantic-search',
    icon: Search,
    eyebrow: 'Search everything',
    name: 'Semantic search',
    title: 'Find context in your completed recordings',
    description:
      'Semantic search across all your meetings. Find the moment a decision was made, even when you don’t remember the exact words used.',
    intro:
      'Your meetings become a searchable knowledge base. Eavesy indexes every transcript so you can ask for a topic in plain language and jump straight to the moment it came up — across completed, available account recordings. Retrieval and answer context can have limits; inspect source passages before relying on a result.',
    highlights: [
      { title: 'Meaning, not just keywords', body: 'Semantic search finds the right moment even when the words you search for aren’t the words that were said.' },
      { title: 'Across every meeting', body: 'Search can span completed recordings in your account. Processing state, indexing, and retrieval limits affect what is available.' },
      { title: 'Open the matching session', body: 'Results show a relevant excerpt and link back to the recording where that context was found.' },
    ],
    related: ['transcription', 'live-summary', 'files-you-own'],
  },
  {
    slug: 'templates',
    icon: Sparkles,
    eyebrow: 'Custom templates',
    name: 'Custom templates',
    title: 'Shape each brief for the work ahead',
    description:
      'Choose a built-in format or define reusable instructions, then regenerate a completed recording without changing its source transcript.',
    intro:
      'A standup, a sales call, and a coding session need different output. Eavesy includes focused formats for meetings, coding, research, and customer conversations, plus reusable custom instructions you manage in Settings.',
    highlights: [
      { title: 'Built for each session type', body: 'Built-in formats cover meetings, research, customer conversations, and coding-agent handoffs.' },
      { title: 'Re-run without losing the source', body: 'Regeneration replaces the generated brief while preserving the source transcript.' },
      { title: 'Consistent output', body: 'Reusable custom instructions keep repeated session types easier to compare and scan.' },
    ],
    related: ['live-summary', 'transcription', 'semantic-search'],
  },
  {
    slug: 'files-you-own',
    icon: FolderTree,
    eyebrow: 'You own the files',
    name: 'Files you own',
    title: 'Every session is a folder on your disk',
    description:
      'Markdown, JSON, and audio written to a real folder you control. Point an agent at it, open it in Obsidian, grep it from the terminal. Your context is never locked in.',
    intro:
      'With the Mac app, each session is saved as a real folder on your disk: a Markdown brief, the full transcript, the audio, and JSON metadata. It’s your context in open formats — portable, greppable, feed-it-to-any-agent, and yours to keep even if you stop using Eavesy.',
    highlights: [
      { title: 'Open formats', body: 'Markdown + JSON + audio, structured in a predictable folder layout you can read with any tool.' },
      { title: 'Local source files + private processing', body: 'Files live on your Mac. When you sign in, a private cloud copy of your recordings powers transcription, search, sync, and recovery.' },
      { title: 'Fits your workflow', body: 'Drop the folder into an Obsidian vault, back it up with Dropbox, or pipe it through your own scripts.' },
      { title: 'Portable by design', body: 'Download an individual meeting bundle from its detail page; Mac sessions also remain as normal local files.' },
    ],
    related: ['privacy', 'transcription', 'semantic-search'],
  },
  {
    slug: 'privacy',
    icon: Lock,
    eyebrow: 'Private by default',
    name: 'Privacy',
    title: 'Private by default, with clear provider boundaries',
    description:
      'Local source files, encrypted cloud processing, documented provider policies, and clear export and deletion controls.',
    intro:
      'Your conversations are sensitive. The Mac app keeps normal source files on your disk, the cloud copy is protected in transit and at rest, and Eavesy documents which providers process each artifact.',
    highlights: [
      { title: 'Cloudflare and Anthropic do not train on your content by default', body: 'Cloudflare Workers AI and Anthropic’s commercial API state that customer content is not used for model training unless the customer explicitly opts in.' },
      { title: 'Encrypted in transit and at rest', body: 'TLS protects data in transit; Cloudflare-managed encryption protects object storage and database data at rest.' },
      { title: 'Capture is explicit', body: 'Recording begins only after you start it and grant the required microphone or screen permissions.' },
      { title: 'Clear deletion controls', body: 'Delete recordings or your account from the app. Cloud removal completes through the documented deletion process; local folders remain under your control.' },
    ],
    related: ['files-you-own', 'bot-free-capture'],
  },
  {
    slug: 'dictation',
    icon: Mic,
    eyebrow: 'Dictation',
    name: 'Eavesy Voice',
    title: 'Dictate a message or show your agent what to change',
    description:
      'Hold ⌘⇧D to dictate on your Mac. Format a coding prompt, review a screenshot or bring in a decision from a previous recording.',
    intro:
      'Tap ⌘⇧D to start and again to stop, or hold it to talk. Eavesy turns your words into text on your Mac and pastes it into the app you’re using. When you’re signed in, the audio also gets a cloud transcript, and that copy is lightly cleaned up with filler removed and punctuation added.',
    highlights: [
      { title: 'On-device first', body: 'Use supported macOS speech recognition without an account. Signed-in transcription and sync settings still apply.' },
      { title: 'Review before sharing', body: 'Show & Tell pairs your words with a window. Recall suggests local excerpts. Choose which references your agent gets.' },
      { title: 'Tap or hold', body: 'Tap to toggle, or hold for push-to-talk. Set Talk to fn if you like.' },
    ],
    related: ['transcription', 'semantic-search'],
  },
];

export function getFeature(slug: string): FeaturePage | undefined {
  return FEATURE_PAGES.find((f) => f.slug === slug);
}

export const FEATURE_SLUGS = FEATURE_PAGES.map((f) => f.slug);
