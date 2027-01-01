import { isRecord } from '@/lib/json';

export interface WhisperVariant {
  /** Workers AI input fields to replace; null leaves the field out. */
  input: Record<string, unknown>;
  /** Length of the pieces sent, when not the app's own. */
  pieceMs?: number;
}

/** `whisper?vad_filter=false&initial_prompt=null&piece=60`: values are JSON or plain text, `piece` is in seconds. */
export function whisperVariant(name: string): WhisperVariant {
  const input: Record<string, unknown> = {};
  let pieceMs: number | undefined;
  for (const [key, value] of new URLSearchParams(name.slice(name.indexOf('?') + 1))) {
    if (key === 'piece') {
      pieceMs = Number(value) * 1000;
      if (!(pieceMs >= 1000 && pieceMs <= 3_600_000)) throw new Error(`piece must be 1 to 3600 seconds: ${name}`);
      continue;
    }
    try {
      input[key] = JSON.parse(value);
    } catch {
      input[key] = value;
    }
  }
  return { input, ...(pieceMs ? { pieceMs } : {}) };
}

export function whisperInput(input: unknown, variant: WhisperVariant): Record<string, unknown> {
  return Object.fromEntries(Object.entries({ ...(isRecord(input) ? input : {}), ...variant.input }).filter(([, value]) => value !== null));
}
