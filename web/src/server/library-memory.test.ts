import { describe, expect, test } from 'bun:test';
import { drizzle } from 'drizzle-orm/d1';
import * as schema from '@/db/schema';
import { createFakeEnv } from '@/server/testing/fake-env';
import { librarySources, librarySearch, askLibrary, NARROWED_WARNING } from './library-memory';
import { validateLibraryAnswer } from '@/lib/ai/library-answer';
function setup() {
  const t = createFakeEnv();
  t.sqlite.run("INSERT INTO users(id,created_at,updated_at) VALUES ('u1',1,1),('u2',1,1)");
  for (const [id, user, deleted] of [['m1','u1',null],['m2','u2',null],['m3','u1',1]] as const) {
    t.sqlite.run('INSERT INTO meetings(id,user_id,title,started_at,source,status,created_at,updated_at,deleted_at) VALUES (?,?,?,1,\'import\',\'complete\',1,1,?)', [id,user,id,deleted]);
    t.sqlite.run('INSERT INTO transcript_segments(id,meeting_id,start_ms,end_ms,text) VALUES (?,?,1000,2000,?)', [`s${id}`,id,'We agreed to launch on Friday.']);
  }
  return { ...t, db: drizzle(t.env.DB,{schema}) };
}
const reply = { claims: [{ text: 'Launch on Friday.', kind: 'decision', citations: [{ sourceId: 'sm1', quote: 'launch on Friday' }] }] };
describe('library evidence boundaries', () => {
  test('retrieval excludes other owners and deleted sources', async () => {
    const t = setup(); const sources = await librarySources(t.db, 'u1', 'launch');
    expect(sources.map(s => s.meetingId)).toEqual(['m1']);
    expect(validateLibraryAnswer(reply, sources).claims[0].citations[0].href).toContain('?t=1');
    expect(() => validateLibraryAnswer({ claims: [{ ...reply.claims[0], citations: [{ sourceId:'sm2',quote:'launch on Friday' }] }] }, sources)).toThrow();
    expect(() => validateLibraryAnswer({ claims: [{ ...reply.claims[0], citations: [{ sourceId:'sm1',quote:'Invented quote' }] }] }, sources)).toThrow();
  });
  test('cancelled import partial rows are retained for resume but never answer evidence', async () => {
    const t = setup();
    t.sqlite.run("UPDATE meetings SET status='failed',status_error='Import cancelled' WHERE id='m1'");
    expect(await librarySources(t.db, 'u1', 'launch')).toEqual([]);
    let calls = 0;
    const answer = await askLibrary(t.db, 'u1', 'launch', { ai: { async run() { calls++; throw new Error('unexpected'); } } });
    expect(answer.abstained).toBe(true);
    expect(calls).toBe(0);
    expect(t.sqlite.query("SELECT count(*) n FROM transcript_segments WHERE meeting_id='m1'").get()).toEqual({n:1});
  });
  test('deletion or editing during inference invalidates the answer', async () => {
    for (const update of ["UPDATE meetings SET deleted_at=1 WHERE id='m1'", "UPDATE transcript_segments SET text='A changed decision' WHERE id='sm1'"]) {
      const t = setup();
      const result = await askLibrary(t.db, 'u1', 'launch', { ai: { async run() { t.sqlite.exec(update); return { response: JSON.stringify({claims:[{text:"Launch on Friday.",kind:"decision",sourceIds:["sm1"]}],unanswered:[]}) }; } } });
      expect(result.abstained).toBe(true); expect(result.claims).toEqual([]);
    }
  });
  test('a question that only names a time is a listing, with no model call', async () => {
    const t = setup(); let calls = 0;
    const ai = { async run() { calls++; return { data: [new Array(1024).fill(0.1)] }; } };
    const vectorize = { async query() { calls++; return { matches: [], count: 0 }; } };
    // The fixture's recordings are from 1970: none last week, and nothing asked of the model.
    expect(await librarySources(t.db, 'u1', 'what did I talk about last week', { ai, vectorize })).toEqual([]);
    expect(calls).toBe(0);
    // In range: how the recording begins.
    const sources = await librarySources(t.db, 'u1', 'what did I say on 1970-01-01', { ai, vectorize });
    expect(sources.map(s => s.meetingId)).toEqual(['m1']);
    expect(calls).toBe(0);
    // With something to look for, the model is asked.
    await librarySources(t.db, 'u1', 'launch on 1970-01-01', { ai, vectorize });
    expect(calls).toBe(2);
  });
  test('a part of a word the index does not know is looked for in the newest recordings only', async () => {
    const t = setup();
    // "laun" is no word in the index; the line scan still finds it.
    expect((await librarySources(t.db, 'u1', 'laun')).map(s => s.meetingId)).toEqual(['m1']);
    for (let i = 0; i < 300; i++) {
      t.sqlite.run("INSERT INTO meetings(id,user_id,title,started_at,source,status,created_at,updated_at) VALUES (?,'u1','later',?,'desktop','complete',1,1)", [`n${i}`, 10 + i]);
    }
    t.sqlite.run("INSERT INTO transcript_segments(id,meeting_id,start_ms,end_ms,text) VALUES ('sn0','n0',0,1,'A relaunch is planned.')");
    // 301 recordings: the oldest, m1, is past the bound, and the result says it was narrowed.
    const sources = await librarySources(t.db, 'u1', 'laun');
    expect(sources.map(s => s.meetingId)).toEqual(['n0']);
    expect(sources[0].contextTruncated).toBe(true);
    // Nothing in the newest 300 is said as such, not as "the library does not have it".
    t.sqlite.run("DELETE FROM transcript_segments WHERE id='sn0'");
    expect(await librarySearch(t.db, 'u1', 'laun')).toEqual({ sources: [], narrowed: true });
    let calls = 0;
    const answer = await askLibrary(t.db, 'u1', 'laun', { ai: { async run() { calls++; throw new Error('unexpected'); } } });
    expect(answer).toMatchObject({ abstained: true, warnings: [NARROWED_WARNING] });
    expect(calls).toBe(0);
  });
  test('no matching sources abstains without inference', async () => {
    const t = setup(); let calls = 0;
    const result = await askLibrary(t.db, 'u1', 'nonexistent', { ai: { async run() { calls++; throw new Error('unexpected'); } } });
    expect(result.abstained).toBe(true); expect(calls).toBe(0);
  });
});

describe('retrieval regression cases', () => {
  test('explicit title returns the full named recording, with no semantic cross-source fallback', async () => {
    const t = setup();
    t.sqlite.run("UPDATE meetings SET title='Older launch notes' WHERE id='m1'");
    for (let i=0;i<40;i++) t.sqlite.run('INSERT INTO transcript_segments(id,meeting_id,start_ms,end_ms,text) VALUES (?, ?, ?, ?, ?)', [`old${i}`,'m1',i*2000+3000,i*2000+4000,`Additional detail number ${i}.`]);
    const ai = { async run() { throw new Error('Title retrieval must not invoke AI'); } };
    const sources = await librarySources(t.db,'u1','In the recording titled "Older launch notes", what was agreed?',{ ai });
    expect(sources).toHaveLength(41);
    expect(new Set(sources.map(s=>s.meetingId))).toEqual(new Set(['m1']));
    expect(await librarySources(t.db,'u1','In the recording titled "m2", what was agreed?',{ ai })).toEqual([]);
    expect(await librarySources(t.db,'u1','In the recording titled "m3", what was agreed?',{ ai })).toEqual([]);
    expect(await librarySources(t.db,'u1','In the recording titled "Unknown", what was agreed?',{ ai })).toEqual([]);
  });
  test('older relevant evidence is ranked before the SQL candidate limit', async () => {
    const t = setup();
    t.sqlite.run("INSERT INTO meetings(id,user_id,title,started_at,source,status,created_at,updated_at) VALUES ('recent','u1','Recent',999,'desktop','complete',1,1)");
    for (let i=0;i<550;i++) t.sqlite.run('INSERT INTO transcript_segments(id,meeting_id,start_ms,end_ms,text) VALUES (?, ?, ?, ?, ?)', [`new${i}`,'recent',i*2000,i*2000+1000,'Discuss launch.']);
    const sources = await librarySources(t.db,'u1','launch Friday');
    expect(sources.some(s=>s.id==='sm1')).toBe(true);
  });
});

test('Unicode title and lexical matching use consistent case folding', async () => {
  const t = setup();
  t.sqlite.run("UPDATE meetings SET title='ÉTÉ МОСКВА' WHERE id='m1'");
  t.sqlite.run("UPDATE transcript_segments SET text='ÉLÉPHANT МОСКВА' WHERE id='sm1'");
  expect((await librarySources(t.db,'u1','éléphant москва')).map(s=>s.meetingId)).toEqual(['m1']);
  expect((await librarySources(t.db,'u1','In the recording titled " été москва ", what was discussed?')).map(s=>s.meetingId)).toEqual(['m1']);
});
test('later details in long titled recordings rank ahead of the context budget', async () => {
  const t = setup();
  for(let i=0;i<300;i++) t.sqlite.run('INSERT INTO transcript_segments(id,meeting_id,start_ms,end_ms,text) VALUES (?, ?, ?, ?, ?)', [`long${i}`,'m1',i*2000+3000,i*2000+4000,'Unrelated discussion. '.repeat(60)]);
  t.sqlite.run("INSERT INTO transcript_segments(id,meeting_id,start_ms,end_ms,text) VALUES ('last','m1',999000,1000000,'Bring three green apples to the kitchen table.')");
  const question = 'In the recording titled "m1", how many green apples?';
  expect((await librarySources(t.db,'u1',question)).some(s=>s.id==='last')).toBe(true);
  const answer = await askLibrary(t.db,'u1',question,{ai:{async run(){return {response:{claims:[],unanswered:[]}};}}});
  expect(answer.warnings?.[0]).toContain('Additional details may exist');
});

test('case folding avoids expanding German SS and handles dotted capital I', async () => {
  const t = setup();
  t.sqlite.run("UPDATE transcript_segments SET text='MASSE İstanbul' WHERE id='sm1'");
  expect(await librarySources(t.db,'u1','maße')).toEqual([]);
  expect((await librarySources(t.db,'u1','İstanbul')).map(s=>s.meetingId)).toEqual(['m1']);
  expect((await librarySources(t.db,'u1','istanbul')).map(s=>s.meetingId)).toEqual(['m1']);
});

test('non-ASCII query letters cannot rewrite ASCII I or S into false matches', async () => {
  const t = setup();
  t.sqlite.run("UPDATE transcript_segments SET text='INVOICE SUN' WHERE id='sm1'");
  expect(await librarySources(t.db,'u1','ınvoice')).toEqual([]);
  expect(await librarySources(t.db,'u1','ſun')).toEqual([]);
});

test('normal top-K selection deliberately discloses unsearched matching evidence', async () => {
  const t = setup();
  for(let i=0;i<60;i++) t.sqlite.run('INSERT INTO transcript_segments(id,meeting_id,start_ms,end_ms,text) VALUES (?, ?, ?, ?, ?)', [`many${i}`,'m1',i*2000+3000,i*2000+4000,'Discuss launch.']);
  const sources = await librarySources(t.db,'u1','launch');
  expect(sources).toHaveLength(48);
  expect(sources[0].contextTruncated).toBe(true);
});

test('ranked queries stay under D1 binding limits with 30 semantic matches and 16 Unicode terms', async () => {
  const t = setup(); let mostBindings=0;
  const limited = new Proxy(t.env.DB, {get(target, property) {
    if(property==='prepare') return (query:string) => {
      const statement=target.prepare(query);
      return new Proxy(statement,{get(stmt,key){
        if(key==='bind') return (...params:unknown[]) => {
          mostBindings=Math.max(mostBindings,params.length);
          if(params.length>100) throw new Error('D1 bound parameter limit exceeded');
          return stmt.bind(...params);
        };
        return Reflect.get(stmt,key);
      }});
    };
    return Reflect.get(target,property);
  }});
  const db=drizzle(limited,{schema});
  const sources=await librarySources(db,'u1','éléphant москва istanbul pricing invoices shipping timing syncing clipping highlighting filling missing refining writing inviting linking',{
    ai:{async run(){return {data:[Array(1024).fill(0)]};}},
    vectorize:{async query(){return {count:30,matches:Array.from({length:30},(_,i)=>({id:`v${i}`,score:1,metadata:{sourceType:'meeting',sourceId:i===0?'m1':`other${i}`}}))};}},
  });
  expect(sources.some(s=>s.meetingId==='m1')).toBe(true);
  expect(mostBindings).toBeLessThanOrEqual(100);
});

test('an explicit title containing a non-I combining dot remains reachable', async () => {
  const t=setup();
  t.sqlite.run("UPDATE meetings SET title=? WHERE id='m1'",['O\u0307mega notes']);
  expect((await librarySources(t.db,'u1','In the recording titled "O\u0307mega notes", what was agreed?')).map(s=>s.meetingId)).toEqual(['m1']);
});

test('search by meaning filters the index on the user alone, and keeps only recordings', async () => {
  const filters: unknown[] = [];
  const { db } = setup();
  await librarySources(db, 'u1', 'pricing', {
    ai: { async run() { return { data: [Array(1024).fill(0)] }; } },
    vectorize: {
      async query(_vector, options) {
        filters.push(options?.filter);
        return { count: 1, matches: [{ id: 'd', score: 1, metadata: { sourceType: 'dictation', sourceId: 'dict1' } }] };
      },
    },
  });
  // `userId` is the only indexed metadata; any other key makes Vectorize refuse the query.
  expect(filters).toEqual([{ userId: 'u1' }]);
});

test('falls back to the words when search by meaning fails, and fails when there are none', async () => {
  const { db } = setup();
  const broken = { ai: { async run() { return { data: [Array(1024).fill(0)] }; } }, vectorize: { async query(): Promise<never> { throw new Error('index down'); } } };
  expect((await librarySources(db, 'u1', 'launch Friday', broken)).map((source) => source.meetingId)).toEqual(['m1']);
  await expect(librarySources(db, 'u1', 'what about that', broken)).rejects.toThrow('index down');
});

test('the question is embedded on embedAi when one is given', async () => {
  const { db } = setup();
  const used: string[] = [];
  const runner = (name: string) => ({ async run() { used.push(name); return { data: [Array(1024).fill(0)] }; } });
  await librarySources(db, 'u1', 'launch Friday', { ai: runner('answers'), embedAi: runner('embed'), vectorize: { async query() { return { count: 0, matches: [] }; } } });
  expect(used).toEqual(['embed']);
});
