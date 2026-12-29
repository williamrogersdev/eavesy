import type { D1Database } from '@cloudflare/workers-types';
import { sha256Hex } from '../lib/sha256';
import { candidates, safeFact, sectionFor, type Card, type Dashboard } from '../lib/memory-vault';

const day = 86400000;
const visible = `(capture is null or exists(select 1 from captures c where c.id=v.capture and c.user_id=v.user_id and c.deleted_at is null))
and (meeting is null or exists(select 1 from meetings m where m.id=v.meeting and m.user_id=v.user_id and m.deleted_at is null))`;
const fields = 'id,section,topic,body,state,source,capture,meeting,created,updated';

export async function dashboard(db: D1Database, user: string, page = 0): Promise<Dashboard> {
  const [cards, notes, review] = await Promise.all([
    db
      .prepare(
        `select ${fields} from memory_cards v where user_id=? and state!='dismissed' and ${visible} order by updated desc,id desc limit 51 offset ?`,
      )
      .bind(user, page * 50)
      .all<Card>(),
    db
      .prepare(
        `select c.id,c.id capture,null meeting,c.title topic,substr(c.transcript,1,600) body,coalesce(c.app_name,'Agent') source,
    case when a.category='preference' then 'About me' when a.category='handoff' then 'Daily memory' else 'Projects' end section,
    'note' state,c.created_at created,c.updated_at updated from captures c join agent_memories a on c.id=a.capture_id
    where c.user_id=? and c.deleted_at is null and c.transcript is not null order by c.updated_at desc,c.id desc limit 51 offset ?`,
      )
      .bind(user, page * 50)
      .all<Card>(),
    db
      .prepare('select enabled,reviewed,due from memory_reviews where user_id=?')
      .bind(user)
      .first<NonNullable<Dashboard['review']>>(),
  ]);
  return {
    cards: cards.results.slice(0, 50),
    notes: notes.results.slice(0, 50),
    review,
    more: cards.results.length > 50 || notes.results.length > 50,
  };
}

export async function recallVault(db: D1Database, user: string, query: string) {
  const words = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu))]
    .filter(
      (w) =>
        !['the', 'what', 'did', 'we', 'our', 'about', 'how', 'is', 'and', 'for', 'my', 'do', 'you'].includes(
          w,
        ),
    )
    .slice(0, 6);
  if (!words.length) return [];
  const score = words.map(() => "(instr(lower(topic||' '||body),?)>0)").join('+');
  return (
    await db
      .prepare(
        `select id,topic,body text,source,updated,section,(${score}) score from memory_cards v
 where user_id=? and state='shared' and ${visible} and score>=? order by score desc,updated desc limit 4`,
      )
      .bind(...words, user, Math.ceil(words.length / 2))
      .all<{ id: string; topic: string; text: string; source: string; updated: number; section: string }>()
  ).results;
}

type Source = { topic: string; source: string; capture?: string; meeting?: string };
export function fingerprint(body: string) {
  return sha256Hex(
    body
      .normalize('NFKC')
      .trim()
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .replace(/[.!]+$/, ''),
  );
}
export async function propose(db: D1Database, user: string, src: Source, lines: string[], now = Date.now()) {
  const facts = [...new Set(lines)]
    .filter((x) => x.length >= 2 && x.length <= 600 && safeFact(x))
    .slice(0, 12);
  if (!facts.length || !safeFact(src.topic)) return 0;
  const statements = await Promise.all(
    facts.map(async (body) =>
      db
        .prepare(
          `insert into memory_cards
 (id,user_id,fingerprint,section,topic,body,state,source,capture,meeting,created,updated)
 values(?,?,?,?,?,?,'proposed',?,?,?,?,?) on conflict(user_id,fingerprint) do nothing`,
        )
        .bind(
          crypto.randomUUID(),
          user,
          await fingerprint(body),
          sectionFor(body),
          src.topic.slice(0, 100),
          body,
          src.source,
          src.capture ?? null,
          src.meeting ?? null,
          now,
          now,
        ),
    ),
  );
  return (await db.batch(statements)).reduce((n, r) => n + r.meta.changes, 0);
}

export async function configure(db: D1Database, user: string, enabled: boolean, now = Date.now()) {
  await db
    .prepare(
      `insert into memory_reviews(user_id,enabled,cursor,after_id,due) values(?,?,?,'',?)
 on conflict(user_id) do update set enabled=excluded.enabled,due=excluded.due`,
    )
    .bind(user, +enabled, now - day * 7, now)
    .run();
}

type RecordSource = {
  id: string;
  title: string;
  body: string;
  changed: number;
  kind: string;
  decisions: string;
};
export async function reviewSources(db: D1Database, user: string, now = Date.now()) {
  const pref = await db
    .prepare('select cursor,after_id from memory_reviews where user_id=?')
    .bind(user)
    .first<{ cursor: number; after_id: string }>();
  const cursor = pref?.cursor ?? now - day * 7;
  const after = pref?.after_id ?? '';
  const rows = await db
    .prepare(
      `select * from (
 select id,title,substr(transcript,1,16000) body,updated_at changed,'capture' kind,'[]' decisions
 from captures where user_id=? and deleted_at is null and kind in ('note','audio','video') and transcript is not null
 and not exists(select 1 from agent_memories where capture_id=captures.id)
 union all
 select m.id,m.title,substr(coalesce(m.transcript_override_md,m.agent_transcript_md,
 (select group_concat(text,char(10)) from (select text from transcript_segments where meeting_id=m.id order by start_ms limit 300))),1,16000),
 max(m.updated_at,coalesce(s.generated_at,0),coalesce(s.user_edited_at,0)),'meeting',s.decisions_json
 from meetings m left join summaries s on s.meeting_id=m.id where m.user_id=? and m.deleted_at is null and m.status='complete'
 ) where (changed,id)>(?,?) and changed<? order by changed,id limit 10`,
    )
    .bind(user, user, cursor, after, now)
    .all<RecordSource>();
  let added = 0;
  for (const row of rows.results) {
    const facts: string[] = [];
    try {
      const decisions: unknown = JSON.parse(row.decisions || '[]');
      if (Array.isArray(decisions))
        for (const d of decisions as unknown[])
          if (d && typeof d === 'object' && 'text' in d && typeof d.text === 'string')
            facts.push(d.text.trim());
    } catch {
      /* Older summaries can still be reviewed through the transcript. */
    }
    added += await propose(
      db,
      user,
      { topic: row.title, source: row.kind === 'meeting' ? 'Meeting' : 'Library', [row.kind]: row.id },
      [...facts, ...candidates(row.body ?? '')],
      now,
    );
  }
  const last = rows.results.at(-1);
  const more = rows.results.length === 10;
  const due = more ? now + 60000 : Math.floor(now / day) * day + day + 2 * 3600000;
  await db
    .prepare(
      `insert into memory_reviews(user_id,enabled,cursor,after_id,due,reviewed) values(?,0,?,?,?,?)
 on conflict(user_id) do update set cursor=excluded.cursor,after_id=excluded.after_id,due=excluded.due,reviewed=excluded.reviewed
 where cursor=? and after_id=?`,
    )
    .bind(user, more ? last!.changed : now, more ? last!.id : '', due, now, cursor, after)
    .run();
  return { added, more };
}

export async function runArchivist(db: D1Database, now = Date.now()) {
  const due = await db
    .prepare('select user_id from memory_reviews where enabled=1 and due<=? order by due limit 3')
    .bind(now)
    .all<{ user_id: string }>();
  await Promise.all(
    due.results.map(async ({ user_id }) => {
      try {
        await reviewSources(db, user_id, now);
      } catch (error) {
        await db
          .prepare('update memory_reviews set due=? where user_id=? and due<=?')
          .bind(now + 3600000, user_id, now)
          .run();
        throw error;
      }
    }),
  );
}
