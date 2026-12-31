import type { KVNamespace } from '@cloudflare/workers-types';
import type { ReplyStateStore } from '@/lib/providers/reply-state';
import { getCloudflareContext } from '@/server/cloudflare-context';
import { openSecret, sealSecret } from '@/server/secret-box';

/** Long enough for a task whose confirmation card waits a while; a later step works without it. */
const TTL_SEC = 60 * 60;

/**
 * Keeps providers' reply state in KV for an hour, sealed, and readable only
 * under the account it was made for. Best effort: a miss costs the model some
 * of its reasoning, never the reply.
 */
export function replyStateStore(userId: string): ReplyStateStore {
  const kv = (): KVNamespace | undefined => (getCloudflareContext().env as unknown as { CACHE?: KVNamespace }).CACHE;
  const keyFor = (key: string) => `assistant-reply:${userId}:${key}`;
  return {
    async get(key) {
      try {
        const opened = await openSecret(await kv()?.get(keyFor(key)));
        return opened ? (JSON.parse(opened) as unknown) : null;
      } catch {
        return null;
      }
    },
    async put(key, value) {
      try {
        const sealed = await sealSecret(JSON.stringify(value));
        if (sealed) await kv()?.put(keyFor(key), sealed, { expirationTtl: TTL_SEC });
      } catch {
        /* best effort */
      }
    },
  };
}
