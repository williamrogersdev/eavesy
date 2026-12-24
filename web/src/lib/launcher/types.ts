export interface Recording {
  id: string;
  favorite?: boolean;
  pinned?: boolean;
  title: string;
  startedAt: number;
  durationSec: number;
  source: 'system' | 'mic' | 'both' | 'dictation' | 'upload' | 'screen' | 'screenshot' | 'context_snapshot' | 'note' | 'image';
  status: 'recording' | 'processing' | 'complete' | 'failed' | 'transcript_failed';
  summary?: string;
  transcript?: string;
  /** Metadata rows contain only a bounded transcript preview. */
  transcriptTruncated?: boolean;
  detailsLoaded?: boolean;
  revision?: number;
  hasAudio: boolean;
  hasVideo?: boolean;
  /** The other device it was recorded on, when it came from the cloud. */
  device?: string;
  /** The agent that saved it, for a note written over MCP. */
  savedBy?: string;
  /** A note edit the server refused for good: it is on this Mac only. */
  unsynced?: boolean;
}
