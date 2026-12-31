import { aiRunner } from '@/lib/ai/workers-ai';
import type { SegmentTranscriber } from '@/lib/transcription/provider';
import { ElevenLabsSegmentTranscriber, scribeSender, withFallback } from '@/lib/transcription/provider/elevenlabs';
import { WorkersAiSegmentTranscriber } from '@/lib/transcription/provider/workers-ai';
import type { ProcessingEnv } from './shared';

/**
 * ElevenLabs Scribe, or null for Whisper alone. It takes both settings: a key
 * by itself sends nobody's audio to another company. Turn it on only once the
 * privacy page names ElevenLabs (docs/TRANSCRIPTION-MODELS.md).
 */
export function scribe(env: Pick<ProcessingEnv, 'TRANSCRIPTION_ENGINE' | 'ELEVENLABS_API_KEY'>): SegmentTranscriber | null {
  if (env.TRANSCRIPTION_ENGINE !== 'elevenlabs' || !env.ELEVENLABS_API_KEY) return null;
  return new ElevenLabsSegmentTranscriber(scribeSender(env.ELEVENLABS_API_KEY));
}

/** What writes a recorded segment's words: Whisper, or Scribe with Whisper behind it. */
export function segmentTranscriber(env: ProcessingEnv): SegmentTranscriber {
  const whisper = new WorkersAiSegmentTranscriber(aiRunner(env, 'transcription'));
  const primary = scribe(env);
  return primary ? withFallback(primary, whisper) : whisper;
}
