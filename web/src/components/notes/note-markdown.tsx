import { createContext, Fragment, type ReactNode, useContext } from 'react';
import { Link } from '@/components/ui/app-link';
import { cn } from '@/lib/utils';

/**
 * A note read the way it was written: headings, lists, checkboxes, quotes and
 * code blocks are laid out, and everything else stays exactly as typed (line
 * breaks included). It never rewrites the text, so copying or editing gives
 * back the same characters. Rendered as elements, never as HTML.
 */

export type NoteBlock =
  | { type: 'heading'; level: 1 | 2 | 3; text: string }
  | { type: 'list'; ordered: boolean; items: { text: string; checked: boolean | null; marker: string }[] }
  | { type: 'quote'; text: string }
  | { type: 'code'; text: string }
  | { type: 'rule' }
  | { type: 'text'; text: string };

const HEADING = /^(#{1,3})\s+(.*)$/;
const BULLET = /^\s*[-*+]\s+(?:\[([ xX])\]\s+)?(.*)$/;
const NUMBERED = /^\s*(\d{1,3})[.)]\s+(.*)$/;
const FENCE = /^\s*```/;

export function noteBlocks(source: string): NoteBlock[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const blocks: NoteBlock[] = [];
  let text: string[] = [];
  const flush = () => {
    if (text.length) blocks.push({ type: 'text', text: text.join('\n') });
    text = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (FENCE.test(line)) {
      const end = lines.findIndex((other, j) => j > i && FENCE.test(other));
      // An unclosed fence is just text.
      if (end > i) {
        flush();
        blocks.push({ type: 'code', text: lines.slice(i + 1, end).join('\n') });
        i = end;
        continue;
      }
    }
    if (!line.trim()) { flush(); continue; }
    const heading = HEADING.exec(line);
    if (heading) {
      flush();
      blocks.push({ type: 'heading', level: heading[1].length as 1 | 2 | 3, text: heading[2].trim() });
      continue;
    }
    if (/^\s*(?:-{3,}|\*{3,})\s*$/.test(line)) { flush(); blocks.push({ type: 'rule' }); continue; }
    const bullet = BULLET.exec(line);
    const numbered = bullet ? null : NUMBERED.exec(line);
    if (bullet || numbered) {
      flush();
      const ordered = !!numbered;
      const last = blocks.at(-1);
      const list = last?.type === 'list' && last.ordered === ordered && lines[i - 1]?.trim()
        ? last
        : (blocks.push({ type: 'list', ordered, items: [] }), blocks.at(-1) as Extract<NoteBlock, { type: 'list' }>);
      list.items.push(bullet
        ? { text: bullet[2], checked: bullet[1] === undefined ? null : bullet[1] !== ' ', marker: '•' }
        : { text: numbered![2], checked: null, marker: `${numbered![1]}.` });
      continue;
    }
    if (/^\s*>\s?/.test(line)) {
      flush();
      const body = line.replace(/^\s*>\s?/, '');
      const last = blocks.at(-1);
      if (last?.type === 'quote' && lines[i - 1]?.trim()) last.text += `\n${body}`;
      else blocks.push({ type: 'quote', text: body });
      continue;
    }
    text.push(line);
  }
  flush();
  return blocks;
}

/** Where the [[titles]] in a note lead: the notes' ids by their titles in lower case, or by id. */
export const NoteLinks = createContext<ReadonlyMap<string, string>>(new Map());

/** A [[link]] to another note, or the words as typed while there is no such note. */
function NoteLink({ typed }: { typed: string }) {
  const [target, label] = typed.slice(2, -2).split('|', 2);
  const id = useContext(NoteLinks).get(target.split('#', 1)[0].trim().toLowerCase());
  return id ? <Link href={`/app/captures/${id}`} className="font-medium text-ev-coat hover:text-ev-coat-hover">{label?.trim() || target.trim()}</Link> : <>{typed}</>;
}

const INLINE = /(\[\[[^[\]\n]{1,300}\]\])|(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\*[^*\s][^*\n]*\*)|(\[[^\]\n]+\]\(https?:\/\/[^\s)]+\))|(https?:\/\/[^\s<>)]+)/g;

/** Bold, italic, inline code and links to http(s) addresses. Anything else is shown as typed. */
export function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let at = 0;
  for (const match of text.matchAll(INLINE)) {
    const [whole, note, code, bold, italic, link, bare] = match;
    const start = match.index ?? 0;
    if (start > at) out.push(text.slice(at, start));
    const key = `${start}`;
    if (note) out.push(<NoteLink key={key} typed={note} />);
    else if (code) out.push(<code key={key} className="rounded bg-ev-well px-1 py-0.5 font-mono text-[0.9em]">{code.slice(1, -1)}</code>);
    else if (bold) out.push(<strong key={key} className="font-semibold">{bold.slice(2, -2)}</strong>);
    else if (italic) out.push(<em key={key}>{italic.slice(1, -1)}</em>);
    else if (link) {
      const split = link.lastIndexOf('](');
      out.push(<a key={key} href={link.slice(split + 2, -1)} target="_blank" rel="noreferrer noopener" className="underline underline-offset-2 hover:text-ev-ink">{link.slice(1, split)}</a>);
    } else if (bare) {
      // A full stop or comma after an address belongs to the sentence.
      const url = bare.replace(/[.,;:!?]+$/, '');
      out.push(<a key={key} href={url} target="_blank" rel="noreferrer noopener" className="underline underline-offset-2 hover:text-ev-ink">{url}</a>);
      if (url.length < bare.length) out.push(bare.slice(url.length));
    }
    at = start + whole.length;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

const HEADINGS = { 1: 'text-xl font-semibold tracking-tight', 2: 'text-base font-semibold', 3: 'text-sm font-semibold' } as const;

export function NoteMarkdown({ text, className }: { text: string; className?: string }) {
  const blocks = noteBlocks(text);
  return (
    <div dir="auto" className={cn('flex flex-col gap-3 text-[15px] leading-7 text-ev-ink', className)}>
      {blocks.map((block, i) => {
        if (block.type === 'heading') {
          const Tag = (['h2', 'h3', 'h4'] as const)[block.level - 1];
          return <Tag key={i} className={cn(HEADINGS[block.level], i > 0 && 'mt-2')}>{inline(block.text)}</Tag>;
        }
        if (block.type === 'list') {
          const Tag = block.ordered ? 'ol' : 'ul';
          return (
            <Tag key={i} className="flex flex-col gap-1">
              {block.items.map((item, j) => (
                <li key={j} className="flex gap-2.5">
                  {item.checked === null
                    ? <span aria-hidden className="w-4 shrink-0 text-right text-ev-ink-2 tabular-nums">{item.marker}</span>
                    : <input type="checkbox" checked={item.checked} readOnly disabled aria-label={item.checked ? 'Done' : 'Not done'} className="mt-[7px] h-3.5 w-3.5 shrink-0 accent-[var(--ev-leaf)]" />}
                  <span className={cn('min-w-0 break-words', item.checked && 'text-ev-ink-2 line-through')}>{inline(item.text)}</span>
                </li>
              ))}
            </Tag>
          );
        }
        if (block.type === 'quote') {
          return <blockquote key={i} className="whitespace-pre-wrap border-l-2 border-ev-line pl-3 text-ev-ink-2">{inline(block.text)}</blockquote>;
        }
        if (block.type === 'code') {
          return <pre key={i} className="overflow-x-auto rounded-lg bg-ev-well px-3 py-2 font-mono text-[13px] leading-5">{block.text}</pre>;
        }
        if (block.type === 'rule') return <hr key={i} className="border-ev-line" />;
        return <p key={i} className="whitespace-pre-wrap break-words">{block.text.split('\n').map((line, j) => <Fragment key={j}>{j > 0 && '\n'}{inline(line)}</Fragment>)}</p>;
      })}
    </div>
  );
}
