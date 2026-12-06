import { parseByteRange } from '@/lib/http/byte-range';
import { safeMediaType } from '@/lib/http/media-type';
import { getAudio, headAudio } from '@/server/r2';

/**
 * One stored recording's audio, answering a `Range` request with just those
 * bytes (206), so a player can start, seek and stream without downloading the
 * whole file. The caller has already checked who may read `key`.
 */
export async function audioResponse(
  request: Request,
  key: string,
  opts: { cacheControl: string; fallbackType?: string | null },
): Promise<Response> {
  const head = await headAudio(key);
  if (!head) return Response.json({ error: 'not found' }, { status: 404 });
  const range = parseByteRange(request.headers.get('range'), head.size);
  const headers = new Headers();
  // A file stored without a usable type is named by its recording's format, so a player knows what it holds.
  const stored = head.httpMetadata?.contentType;
  const generic = !stored || stored.startsWith('application/octet-stream');
  headers.set('content-type', safeMediaType(generic ? (opts.fallbackType ?? stored) : stored));
  headers.set('x-content-type-options', 'nosniff');
  headers.set('accept-ranges', 'bytes');
  headers.set('cache-control', opts.cacheControl);
  if (range === 'unsatisfiable') {
    headers.set('content-range', `bytes */${head.size}`);
    return new Response(null, { status: 416, headers });
  }

  const obj = await getAudio(key, range ?? undefined);
  if (!obj || !('body' in obj)) return Response.json({ error: 'not found' }, { status: 404 });
  if (range) {
    headers.set('content-range', `bytes ${range.offset}-${range.offset + range.length - 1}/${head.size}`);
    headers.set('content-length', String(range.length));
    return new Response(obj.body as unknown as BodyInit, { status: 206, headers });
  }
  headers.set('content-length', String(head.size));
  return new Response(obj.body as unknown as BodyInit, { status: 200, headers });
}
