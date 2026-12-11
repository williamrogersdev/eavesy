import { createFileRoute } from '@tanstack/react-router';
import { LINUX_MANIFEST_KEY, linuxPackage, newestLinuxPackage } from '@/lib/linux-package-name';
import { getObject } from '@/server/r2';
import { serveR2Object } from '@/server/r2-ranged';

const TYPES = { deb: 'application/vnd.debian.binary-package', AppImage: 'application/vnd.appimage' };

const redirect = (location: string) => new Response(null, { status: 302, headers: { location, 'cache-control': 'public, max-age=300' } });

/** A released package by its file name, which never changes; `deb` and `appimage` lead to the newest one's. */
export const Route = createFileRoute('/api/downloads/linux/$file')({
  server: {
    handlers: {
      GET: async ({ request, params }) => {
        if (params.file === 'deb' || params.file === 'appimage') {
          const manifest = await getObject(LINUX_MANIFEST_KEY);
          const newest = manifest && newestLinuxPackage(params.file, await manifest.text());
          return redirect(newest ? `/api/downloads/linux/${newest}` : '/download/linux');
        }
        const wanted = linuxPackage(params.file);
        const response =
          wanted &&
          (await serveR2Object(
            request,
            wanted.key,
            new Headers({
              'content-disposition': `attachment; filename="${wanted.filename}"`,
              'cache-control': 'public, max-age=31536000, immutable',
            }),
            () => TYPES[wanted.kind],
          ));
        return response || new Response('Not found', { status: 404 });
      },
    },
  },
});
