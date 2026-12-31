import type Anthropic from '@anthropic-ai/sdk';
import { isRecord } from '@/lib/json';

export function systemText(system: Anthropic.MessageCreateParamsNonStreaming['system']): string {
  if (!system) return '';
  if (typeof system === 'string') return system;
  return system
    .map((block) => (block.type === 'text' ? block.text : ''))
    .filter(Boolean)
    .join('\n\n');
}

export function parseToolArgs(raw: unknown): Record<string, unknown> {
  if (isRecord(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** What to throw for a failed request: the provider's own message, without any key it repeats. */
export async function providerError(provider: string, res: Response, apiKey: string): Promise<Error> {
  const rawErr = (await res.text().catch(() => '')).slice(0, 4_000);
  let detail = rawErr.trim();
  try {
    const parsedErr: unknown = JSON.parse(rawErr);
    if (isRecord(parsedErr) && isRecord(parsedErr.error) && typeof parsedErr.error.message === 'string') {
      detail = parsedErr.error.message.trim();
    }
  } catch {
    // Fall back to trimmed raw text when error body is not JSON.
  }
  return new Error(`${provider} chat failed (${res.status})${safeDetail(detail, apiKey)}`);
}

/** A provider's own words on what went wrong, short and without any key, ready to follow a message. */
export function safeDetail(text: string, apiKey: string): string {
  const detail = (apiKey ? text.split(apiKey).join('[redacted]') : text)
    .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{8,})\b/g, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
  return detail ? `: ${detail}` : '';
}
