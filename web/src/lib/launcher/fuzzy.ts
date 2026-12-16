/**
 * Fuzzy matching and ranking for the search window. Mirrors `desktop/src-tauri/src/spotlight.rs`
 * so instant keystroke filtering matches the Rust/MCP search engine.
 */

export interface FuzzyHit {
  score: number;
  /** Matched character indices inside `title` (sorted ascending). */
  indices: number[];
}

export function fuzzyMatch(query: string, title: string, extra = ''): FuzzyHit | null {
  const q = query.trim().toLowerCase();
  if (!q) return { score: 0, indices: [] };

  const t = title.toLowerCase();

  if (t === q) {
    return { score: 1000, indices: Array.from({ length: t.length }, (_, i) => i) };
  }

  if (t.startsWith(q)) {
    const tightness = (q.length / Math.max(1, t.length)) * 60;
    return { score: 850 + tightness, indices: Array.from({ length: q.length }, (_, i) => i) };
  }

  // The same letters with different spacing ("chat gpt" -> "ChatGPT", "vscode" -> "VS Code").
  const squashedQuery = q.replace(/[^a-z0-9]+/g, '');
  const squashedTitle = t.replace(/[^a-z0-9]+/g, '');
  if (squashedQuery.length >= 3 && (squashedQuery !== q || squashedTitle !== t)) {
    if (squashedTitle === squashedQuery) return { score: 980, indices: lettersIn(t, squashedQuery.length) };
    if (squashedTitle.startsWith(squashedQuery)) {
      const tightness = (squashedQuery.length / Math.max(1, squashedTitle.length)) * 60;
      return { score: 830 + tightness, indices: lettersIn(t, squashedQuery.length) };
    }
  }

  // Word start positions for acronym & word-prefix matching
  const wordStarts: number[] = [];
  for (let i = 0; i < t.length; i++) {
    const isAlnum = /[a-z0-9]/.test(t[i]);
    const prevAlnum = i > 0 && /[a-z0-9]/.test(t[i - 1]);
    if (isAlnum && !prevAlnum) wordStarts.push(i);
  }

  // Acronym match ("gc" -> "Google Chrome", "bb" -> "Brave Browser")
  if (wordStarts.length > 1) {
    const initials = wordStarts.map((idx) => t[idx]).join('');
    if (initials === q) {
      return { score: 800, indices: wordStarts };
    }
    if (initials.startsWith(q)) {
      return { score: 760, indices: wordStarts.slice(0, q.length) };
    }
  }

  // Word-boundary prefix match ("chrome" -> "Google Chrome")
  for (let w = 0; w < wordStarts.length; w++) {
    const start = wordStarts[w];
    if (t.slice(start).startsWith(q)) {
      // A whole word ("screenshot" in "Take screenshot") beats the start of one ("screenshots").
      const end = start + q.length;
      const whole = end >= t.length || !/[a-z0-9]/.test(t[end]) ? 10 : 0;
      return {
        score: 730 - Math.min(60, w * 12) + whole,
        indices: Array.from({ length: q.length }, (_, i) => start + i),
      };
    }
  }

  // Contiguous substring in title
  const subIdx = t.indexOf(q);
  if (subIdx >= 0) {
    return {
      score: 560 - Math.min(80, subIdx * 3),
      indices: Array.from({ length: q.length }, (_, i) => subIdx + i),
    };
  }

  // Fuzzy subsequence match in title
  const sub = subsequenceMatch(q, t);
  if (sub) return sub;

  // Fallback to extra keywords / bundle ID / body
  const extraLower = extra.toLowerCase();
  if (extraLower && extraLower.includes(q)) {
    return { score: 180, indices: [] };
  }

  const tokens = q.split(/\s+/).filter(Boolean);
  if (tokens.length > 1) {
    const hay = extraLower ? `${t} ${extraLower}` : t;
    if (tokens.every((tok) => hay.includes(tok))) {
      return { score: 150, indices: [] };
    }
  }

  return null;
}

/** Where the first `count` letters and digits of `t` are. */
function lettersIn(t: string, count: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < t.length && out.length < count; i++) if (/[a-z0-9]/.test(t[i])) out.push(i);
  return out;
}

function subsequenceMatch(q: string, t: string): FuzzyHit | null {
  if (q.length > t.length || q.length === 0) return null;
  let qi = 0;
  let prev = -1;
  let consecutive = 0;
  let bonus = 0;
  const indices: number[] = [];

  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      indices.push(ti);
      const atWordStart = ti === 0 || !/[a-z0-9]/.test(t[ti - 1]);
      if (atWordStart) bonus += 24;
      if (prev >= 0) {
        if (ti === prev + 1) {
          consecutive++;
          bonus += 18 + Math.min(20, consecutive * 4);
        } else {
          consecutive = 0;
          bonus -= Math.min(30, (ti - prev - 1) * 3.5);
        }
      }
      prev = ti;
      qi++;
    }
  }
  if (qi < q.length) return null;
  const span = indices[indices.length - 1] - indices[0] + 1;
  const compactness = (q.length / Math.max(1, span)) * 80;
  return {
    score: Math.max(130, Math.min(510, 240 + bonus + compactness)),
    indices,
  };
}

/** Learned query-affinity bonus matching `spotlight.rs`. */
export function queryAffinityBonus(
  query: string,
  affinities?: Record<string, number>,
): number {
  const q = query.trim().toLowerCase();
  if (!q || !affinities) return 0;
  let bonus = 0;
  const exact = affinities[q];
  if (exact) bonus += Math.min(exact, 10) * 200;
  for (const [key, count] of Object.entries(affinities)) {
    if (key !== q && key.startsWith(q)) {
      bonus += Math.min(count, 10) * 45;
    }
  }
  return Math.min(bonus, 2200);
}

const FILE_EXTENSIONS = new Set([
  'pdf', 'txt', 'md', 'markdown', 'rtf', 'doc', 'docx', 'pages', 'xls', 'xlsx', 'csv',
  'numbers', 'ppt', 'pptx', 'key', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'heic',
  'avif', 'mp4', 'mov', 'mkv', 'webm', 'avi', 'mp3', 'm4a', 'wav', 'aac', 'flac', 'ogg',
  'zip', 'tar', 'gz', 'dmg', 'pkg', 'json', 'yaml', 'yml', 'toml', 'xml', 'sql', 'py',
  'rs', 'ts', 'tsx', 'js', 'jsx', 'css', 'html', 'swift', 'rb', 'go', 'sh', 'log', 'env',
  'lock', 'conf', 'ini', 'plist', 'app',
]);

/** Detects whether a query looks like a navigable URL (e.g. github.com/foo). */
export function parseQuickUrl(raw: string): string | null {
  const q = raw.trim();
  if (!q || /\s/.test(q)) return null;
  if (/^https?:\/\/[^\s/$.?#].[^\s]*$/i.test(q)) return q;
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+(\/[^\s]*)?$/i.test(q)) {
    const host = q.split('/')[0];
    const tld = host.split('.').pop()?.toLowerCase() ?? '';
    if (
      tld.length >= 2 &&
      tld.length <= 12 &&
      /^[a-z]+$/.test(tld) &&
      !FILE_EXTENSIONS.has(tld)
    ) {
      return `https://${q}`;
    }
  }
  return null;
}

/** Typed text that reads as a question or a sentence goes to Ask Eavesy first. */
export function looksLikeQuestion(q: string): boolean {
  return q.trim().endsWith('?') || q.split(/\s+/).filter(Boolean).length >= 4;
}
