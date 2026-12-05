/**
 * Safe recursive-descent math evaluator for inline Spotlight calculations.
 * Never uses `eval` or `Function`. Supports arithmetic (+, -, *, /, ^, %),
 * parentheses, natural percentage phrases ("15% of 240", "240 + 15%"),
 * common functions (sqrt, abs, round, floor, ceil, sin, cos, tan, log, ln),
 * and constants (pi, e).
 */

export interface CalcResult {
  expression: string;
  value: number;
  formatted: string;
}

type Token =
  | { kind: 'num'; value: number }
  | { kind: 'id'; value: string }
  | { kind: 'op'; value: '+' | '-' | '*' | '/' | '^' | '%' }
  | { kind: 'lparen' }
  | { kind: 'rparen' }
  | { kind: 'comma' };

const CONSTANTS: Record<string, number> = {
  pi: Math.PI,
  e: Math.E,
};

const FUNCS: Record<string, (...args: number[]) => number> = {
  sqrt: (x) => Math.sqrt(x),
  abs: (x) => Math.abs(x),
  round: (x, dp) => {
    if (dp === undefined) return Math.round(x);
    const f = 10 ** Math.max(0, Math.min(10, Math.round(dp)));
    return Math.round(x * f) / f;
  },
  floor: (x) => Math.floor(x),
  ceil: (x) => Math.ceil(x),
  sin: (x) => Math.sin(x),
  cos: (x) => Math.cos(x),
  tan: (x) => Math.tan(x),
  log: (x) => Math.log10(x),
  ln: (x) => Math.log(x),
  min: (...a) => Math.min(...a),
  max: (...a) => Math.max(...a),
  pow: (a, b) => a ** b,
};

function preprocess(raw: string): string | null {
  let s = raw.trim();
  if (!s || s.length > 140) return null;

  // Allow optional leading "="
  if (s.startsWith('=')) s = s.slice(1).trim();
  if (!s) return null;

  // Natural percentage phrase: "15% of 240" -> "(15 / 100) * (240)"
  const pctOf = s.match(/^([\d.,]+)\s*%\s+of\s+(.+)$/i);
  if (pctOf) {
    s = `(${pctOf[1]} / 100) * (${pctOf[2]})`;
  }

  // Natural add/subtract percentage: "240 + 15%" -> "240 * (1 + 15/100)"
  const pctAddSub = s.match(/^(.+?)\s*([+-])\s*([\d.,]+)\s*%$/);
  if (pctAddSub) {
    s = `(${pctAddSub[1]}) * (1 ${pctAddSub[2]} (${pctAddSub[3]} / 100))`;
  }

  // Replace unicode operators
  s = s
    .replace(/[×·]/g, '*')
    .replace(/÷/g, '/')
    .replace(/[−–]/g, '-');

  // Require at least one operator or function call so plain numbers/words
  // like "2026" or "1password" do not trigger the calculator.
  const hasOp = /[+\-*/^%()]/.test(s);
  const hasFn = /\b(sqrt|abs|round|floor|ceil|sin|cos|tan|log|ln|min|max|pow)\s*\(/i.test(s);
  if (!hasOp && !hasFn) return null;

  return s;
}

function tokenize(input: string): Token[] | null {
  const tokens: Token[] = [];
  const parenStack: ('call' | 'group')[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (/\d/.test(ch) || (ch === '.' && i + 1 < input.length && /\d/.test(input[i + 1]))) {
      const inCall = parenStack[parenStack.length - 1] === 'call';
      let j = i;
      let seenDot = false;
      let rawNum = '';
      while (j < input.length) {
        const cur = input[j];
        if (/\d/.test(cur)) {
          rawNum += cur;
          j++;
        } else if (cur === '.' && !seenDot) {
          seenDot = true;
          rawNum += cur;
          j++;
        } else if (
          !inCall &&
          !seenDot &&
          cur === ',' &&
          j + 3 < input.length &&
          /^\d{3}(?!\d)/.test(input.slice(j + 1))
        ) {
          // Thousands separator outside function argument lists (e.g. "1,500 * 2")
          j++;
        } else {
          break;
        }
      }
      const num = Number(rawNum);
      if (!Number.isFinite(num)) return null;
      tokens.push({ kind: 'num', value: num });
      i = j;
      continue;
    }
    if (/[a-zA-Z]/.test(ch)) {
      let j = i;
      while (j < input.length && /[a-zA-Z]/.test(input[j])) j++;
      const word = input.slice(i, j).toLowerCase();
      if (word === 'x' && tokens.length > 0) {
        // Treat "4 x 5" as multiplication when preceded by a value
        const prev = tokens[tokens.length - 1];
        if (prev.kind === 'num' || prev.kind === 'rparen') {
          tokens.push({ kind: 'op', value: '*' });
          i = j;
          continue;
        }
      }
      tokens.push({ kind: 'id', value: word });
      i = j;
      continue;
    }
    if (ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '^' || ch === '%') {
      tokens.push({ kind: 'op', value: ch });
      i++;
      continue;
    }
    if (ch === '(') {
      const prev = tokens[tokens.length - 1];
      parenStack.push(prev?.kind === 'id' ? 'call' : 'group');
      tokens.push({ kind: 'lparen' });
      i++;
      continue;
    }
    if (ch === ')') {
      parenStack.pop();
      tokens.push({ kind: 'rparen' });
      i++;
      continue;
    }
    if (ch === ',') {
      tokens.push({ kind: 'comma' });
      i++;
      continue;
    }
    return null;
  }
  return tokens;
}

export function evaluateCalculation(raw: string): CalcResult | null {
  const expr = preprocess(raw);
  if (!expr) return null;
  const parsed = tokenize(expr);
  if (!parsed || parsed.length === 0) return null;
  const tokens: Token[] = parsed;

  let pos = 0;
  let didOperate = false;

  const peek = (): Token | undefined => tokens[pos];
  const consume = (): Token | undefined => tokens[pos++];

  function parseAddSub(): number {
    let left = parseMulDiv();
    while (true) {
      const t = peek();
      if (t?.kind === 'op' && (t.value === '+' || t.value === '-')) {
        consume();
        didOperate = true;
        const right = parseMulDiv();
        left = t.value === '+' ? left + right : left - right;
      } else {
        break;
      }
    }
    return left;
  }

  function parseMulDiv(): number {
    let left = parseUnary();
    while (true) {
      const t = peek();
      if (t?.kind === 'op' && (t.value === '*' || t.value === '/' || t.value === '%')) {
        consume();
        didOperate = true;
        const right = parseUnary();
        if (t.value === '*') left *= right;
        else if (t.value === '/') {
          if (right === 0) return Number.NaN;
          left /= right;
        } else {
          if (right === 0) return Number.NaN;
          left %= right;
        }
      } else {
        break;
      }
    }
    return left;
  }

  function parseUnary(): number {
    const t = peek();
    if (t?.kind === 'op' && (t.value === '+' || t.value === '-')) {
      consume();
      const val = parseUnary();
      return t.value === '-' ? -val : val;
    }
    return parsePow();
  }

  function parsePow(): number {
    let base = parsePrimary();
    const t = peek();
    if (t?.kind === 'op' && t.value === '^') {
      consume();
      didOperate = true;
      const exp = parseUnary();
      base = base ** exp;
    }
    return base;
  }

  function parsePrimary(): number {
    const t = peek();
    if (!t) return Number.NaN;

    if (t.kind === 'num') {
      consume();
      let val = t.value;
      // Postfix percent like "50%"
      const next = peek();
      if (next?.kind === 'op' && next.value === '%') {
        const after = tokens[pos + 1];
        if (!after || after.kind === 'rparen' || after.kind === 'op') {
          consume();
          didOperate = true;
          val /= 100;
        }
      }
      return val;
    }

    if (t.kind === 'id') {
      consume();
      if (peek()?.kind === 'lparen') {
        const fn = FUNCS[t.value];
        if (!fn) return Number.NaN;
        consume(); // '('
        const args: number[] = [];
        if (peek()?.kind !== 'rparen') {
          args.push(parseAddSub());
          while (peek()?.kind === 'comma') {
            consume();
            args.push(parseAddSub());
          }
        }
        if (consume()?.kind !== 'rparen') return Number.NaN;
        if (args.length === 0) return Number.NaN;
        didOperate = true;
        return fn(...args);
      }
      if (t.value in CONSTANTS) {
        didOperate = true;
        return CONSTANTS[t.value];
      }
      return Number.NaN;
    }

    if (t.kind === 'lparen') {
      consume();
      const val = parseAddSub();
      if (consume()?.kind !== 'rparen') return Number.NaN;
      return val;
    }

    return Number.NaN;
  }

  const value = parseAddSub();
  if (pos !== tokens.length || !didOperate || !Number.isFinite(value)) {
    return null;
  }

  return {
    expression: raw.trim(),
    value,
    formatted: formatCalcNumber(value),
  };
}

function formatCalcNumber(value: number): string {
  if (Object.is(value, -0)) value = 0;
  // Trim floating-point artifacts like 0.30000000000000004
  const cleaned = Number(value.toPrecision(12));
  if (Math.abs(cleaned) >= 1e12 || (cleaned !== 0 && Math.abs(cleaned) < 1e-6)) {
    return cleaned.toExponential(6).replace(/\.?0+e/, 'e');
  }
  return cleaned.toLocaleString(undefined, { maximumFractionDigits: 8 });
}
