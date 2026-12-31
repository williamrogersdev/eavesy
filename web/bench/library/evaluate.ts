/** Offline contracts by default. --live explicitly sends only synthetic fixtures. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cases } from './fixtures';
import { answerLibrary, validateLibraryAnswer } from '../../src/lib/ai/library-answer';
import { LIBRARY_MODEL } from '../../src/lib/ai/workers-ai';
import type { WorkersAiRunner } from '../../src/lib/ai/embed';

/** Models that write the draft, side by side with --compare. The audit models can't draft. */
const COMPARE_MODELS = [LIBRARY_MODEL, '@cf/openai/gpt-oss-120b', '@cf/zai-org/glm-4.7-flash'];

const live = process.argv.includes('--live');
const output = join(import.meta.dir, 'out');
mkdirSync(output, { recursive: true, mode: 0o700 });
if (!live) {
  const source = cases[0].sources[0];
  const reply = { claims: [{ text: source.text, kind: 'decision', citations: [{ sourceId: source.id, quote: source.text }] }] };
  validateLibraryAnswer(reply, [source]);
  for (const invalid of [{ claims: [{ ...reply.claims[0], citations: [{ sourceId: 'other-user', quote: source.text }] }] }, { claims: [{ ...reply.claims[0], citations: [{ sourceId: source.id, quote: 'An invented source quote.' }] }] }]) {
    let rejected = false;
    try { validateLibraryAnswer(invalid, [source]); } catch { rejected = true; }
    if (!rejected) throw new Error('Evidence boundary failed');
  }
  const report = { mode: 'offline-contracts', casesAvailable: cases.length, evidenceBoundaryChecks: 3, passed: true, modelQualityMeasured: false };
  writeFileSync(join(output, 'offline.json'), JSON.stringify(report, null, 2), { mode: 0o600 });
  console.log(JSON.stringify(report));
} else {
  // Runs on your own Cloudflare account at Workers AI list prices: 10 short fixtures per model.
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!accountId || !token) throw new Error('Live evaluation needs CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN (Workers AI read)');
  const ai: WorkersAiRunner = {
    async run(model, input) {
      const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${model}`, {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(input), signal: AbortSignal.timeout(90_000),
      });
      if (!response.ok) throw new Error(`Workers AI request failed (${response.status})`);
      const envelope = await response.json() as { success?: boolean; result?: unknown };
      if (envelope.success !== true || envelope.result === undefined) throw new Error('Workers AI returned an invalid response');
      return envelope.result;
    },
  };
  const compare = process.argv.includes('--compare');
  const models = compare ? COMPARE_MODELS : [LIBRARY_MODEL];
  const results: unknown[] = [];
  for (const model of models) for (const c of cases) {
    const start = Date.now();
    try {
      const answer = await answerLibrary(ai, c.question, c.sources, model);
      const text = answer.claims.map(x => x.text).join(' ').toLowerCase();
      const passed = answer.abstained === c.expected.abstain
        && (!c.expected.includes || text.includes(c.expected.includes.toLowerCase()))
        && !(c.expected.excludes ?? []).some(term => text.includes(term.toLowerCase()));
      results.push({ model, id: c.id, passed, answer, latencyMs: Date.now() - start });
    } catch (e) { results.push({ model, id: c.id, passed: false, error: e instanceof Error ? e.message : 'Inference or evidence validation failed', latencyMs: Date.now() - start }); }
  }
  const path = join(output, `live-${Date.now()}.json`);
  writeFileSync(path, JSON.stringify({ mode: 'live-synthetic', automaticChecksOnly: true, requiresHumanQualityReview: true, results }, null, 2), { mode: 0o600 });
  console.log(JSON.stringify({ cases: results.length, output: path }));
}
