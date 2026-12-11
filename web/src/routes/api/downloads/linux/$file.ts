import { createFileRoute } from '@tanstack/react-router';
import { linuxPackage } from '@/lib/linux-package-name';
import { serveR2Object } from '@/server/r2-ranged';

const TYPES = { deb: 'application/vnd.debian.binary-package', AppImage: 'application/vnd.appimage' };

/** `deb` and `appimage` are the newest release; a versioned name is that release, and never changes. */
export const Route = createFileRoute('/api/downloads/linux/$file')({
  server: {
    handlers: {
      GET: async ({ request, params }) => {
        const wanted = linuxPackage(params.file);
        if (!wanted) return new Response('Not found', { status: 404 });
        const response = await serveR2Object(
          request,
          wanted.key,
          new Headers({
            'content-disposition': `attachment; filename="${wanted.filename}"`,
            'cache-control': wanted.versioned ? 'public, max-age=31536000, immutable' : 'public, max-age=300',
          }),
          () => TYPES[wanted.kind],
        );
        if (response) return response;
        return wanted.versioned ? new Response('Not found', { status: 404 }) : new Response(null, { status: 302, headers: { location: '/download/linux' } });
      },
    },
  },
});
