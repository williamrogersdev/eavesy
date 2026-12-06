import { applyD1Migrations } from 'cloudflare:test';
import { beforeAll, expect, it } from 'vitest';
import { drizzle } from 'drizzle-orm/d1';
import { guardedImportWrite } from '../../src/server/processing/import-guard';
import type { ProcessingEnv } from '../../src/server/processing/shared';
import { summaries, transcriptSegments } from '../../src/db/schema';
import { insertMeeting, insertUser, testEnv } from './support';
beforeAll(async () => { await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS); });
it('guards transcript insert and conflict update against cancellation at write time', async () => {
  await insertUser('import-owner');
  await insertMeeting({ id:'import-meeting', userId:'import-owner', status:'processing' });
  await testEnv.DB.prepare("INSERT INTO recording_imports(meeting_id,user_id,fingerprint,segment_count,duration_ms,state,created_at) VALUES ('import-meeting','import-owner','f',1,1000,'processing',1)").run();
  const db=drizzle(testEnv.DB);
  const query=db.insert(transcriptSegments).values({id:'import-line',meetingId:'import-meeting',startMs:0,endMs:1000,text:'Original words'}).onConflictDoUpdate({target:transcriptSegments.id,set:{text:'Replacement words'}}).toSQL();
  const env={DB:testEnv.DB} as ProcessingEnv;
  await guardedImportWrite(env,query,'import-meeting').run();
  await testEnv.DB.prepare("UPDATE recording_imports SET state='cancelled' WHERE meeting_id='import-meeting'").run();
  await guardedImportWrite(env,query,'import-meeting').run();
  expect((await db.select().from(transcriptSegments))[0].text).toBe('Original words');
  await db.delete(transcriptSegments);
  await guardedImportWrite(env,query,'import-meeting').run();
  expect(await db.select().from(transcriptSegments)).toEqual([]);
});

it('guards the summary upsert shape and rejects SQL value expressions', async () => {
  const db=drizzle(testEnv.DB);
  const query=db.insert(summaries).values({id:'import-summary',meetingId:'import-meeting',tldr:'Original summary',generatedByModel:'test',generatedAt:1}).onConflictDoUpdate({target:summaries.meetingId,set:{tldr:'Replacement summary'}}).toSQL();
  const env={DB:testEnv.DB} as ProcessingEnv;
  await testEnv.DB.prepare("UPDATE recording_imports SET state='processing' WHERE meeting_id='import-meeting'").run();
  await guardedImportWrite(env,query,'import-meeting').run();
  await testEnv.DB.prepare("UPDATE recording_imports SET state='cancelled' WHERE meeting_id='import-meeting'").run();
  await guardedImportWrite(env,query,'import-meeting').run();
  expect((await db.select().from(summaries))[0].tldr).toBe('Original summary');
  expect(() => guardedImportWrite(env,{sql:'insert into summaries values (coalesce(?, ?))',params:['a','b']},'import-meeting')).toThrow('Unsupported');
});
