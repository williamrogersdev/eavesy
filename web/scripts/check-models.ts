/**
 * Compares Eavesy's models with OpenRouter's public list and prints the issue
 * to open, or nothing when they are current.
 *
 *   bun scripts/check-models.ts [saved-list.json]
 */
import { readFile } from 'node:fs/promises';
import { checkModels, MODELS_CHECKED_ON, modelsInUse, parseModelList, reportIssue } from '../src/lib/ai/model-freshness';

async function modelList(): Promise<unknown> {
  const saved = process.argv[2];
  if (saved) return JSON.parse(await readFile(saved, 'utf8'));
  const res = await fetch('https://openrouter.ai/api/v1/models', { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`OpenRouter's model list answered ${res.status}`);
  return res.json();
}

const listed = parseModelList(await modelList());
// A changed format would otherwise read as every model being gone.
if (listed.length < 50) throw new Error(`OpenRouter's model list has only ${listed.length} models`);
const issue = reportIssue(checkModels(listed, modelsInUse(), MODELS_CHECKED_ON), MODELS_CHECKED_ON);
if (issue) console.log(issue);
