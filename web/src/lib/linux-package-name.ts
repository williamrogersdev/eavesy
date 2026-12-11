/** Linux packages as published by desktop/scripts/publish-linux.sh. */
const VERSIONED = /^Eavesy_(\d+\.\d+\.\d+)_amd64\.(deb|AppImage)$/;
const VERSION = /^\d+\.\d+\.\d+$/;

/** Written last when publishing: a release is out once this names it. */
export const LINUX_MANIFEST_KEY = 'downloads/linux/latest.json';

export type LinuxPackage = 'deb' | 'AppImage';

/** A released package, by its file name. Null for anything else. */
export function linuxPackage(file: string): { key: string; filename: string; kind: LinuxPackage } | null {
  const match = VERSIONED.exec(file);
  return match ? { key: `downloads/linux/${file}`, filename: file, kind: match[2] as LinuxPackage } : null;
}

/** The file that `deb` or `appimage` stands for, going by the text of the manifest. */
export function newestLinuxPackage(kind: string, manifest: string): string | null {
  const extension = kind === 'deb' ? 'deb' : kind === 'appimage' ? 'AppImage' : null;
  if (!extension) return null;
  try {
    const { version } = JSON.parse(manifest) as { version?: unknown };
    return typeof version === 'string' && VERSION.test(version) ? `Eavesy_${version}_amd64.${extension}` : null;
  } catch {
    return null;
  }
}
