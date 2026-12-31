/**
 * Compares Eavesy's models with OpenRouter's and Cloudflare's public lists and
 * prints the issue to open, or nothing when they are current.
 *
 *   bun scripts/check-models.ts [saved-list.json saved-index.md saved-changelog.xml]
 */
import { readFile } from 'node:fs/promises';
import {
  checkModels, checkWorkersAi, MODELS_CHECKED_ON, modelsInUse, parseModelList, parseWorkersAiChangelog, parseWorkersAiIndex, reportIssue,
} from '../src/lib/ai/model-freshness';

async function load(url: string, saved: string | undefined): Promise<string> {
  if (saved) return readFile(saved, 'utf8');
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return res.text();
}

const [savedList, savedIndex, savedChangelog] = process.argv.slice(2);
const [list, indexPage, changelog] = await Promise.all([
  load('https://openrouter.ai/api/v1/models', savedList),
  load('https://developers.cloudflare.com/workers-ai/models/index.md', savedIndex),
  load('https://developers.cloudflare.com/changelog/rss/workers-ai.xml', savedChangelog),
]);
// A changed format would otherwise read as every model being gone, or as no news.
const listed = parseModelList(JSON.parse(list));
if (listed.length < 50) throw new Error(`OpenRouter's model list has only ${listed.length} models`);
const index = parseWorkersAiIndex(indexPage);
if (index.length < 20) throw new Error(`Cloudflare's model index has only ${index.length} models`);
const posts = parseWorkersAiChangelog(changelog);
if (posts.length < 5) throw new Error(`Cloudflare's changelog has only ${posts.length} posts about models`);
const issue = reportIssue(checkModels(listed, modelsInUse(), MODELS_CHECKED_ON), MODELS_CHECKED_ON, checkWorkersAi(index, posts, MODELS_CHECKED_ON));
if (issue) console.log(issue);
