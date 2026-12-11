/** Linux packages as published by desktop/scripts/publish-linux.sh. */
const VERSIONED = /^Eavesy_(\d+\.\d+\.\d+)_amd64\.(deb|AppImage)$/;

export type LinuxPackage = 'deb' | 'AppImage';

/** Where a requested file lives and how it is served, or null for anything else. */
export function linuxPackage(file: string): { key: string; filename: string; kind: LinuxPackage; versioned: boolean } | null {
  if (file === 'deb') return { key: 'downloads/linux/eavesy-latest.deb', filename: 'Eavesy.deb', kind: 'deb', versioned: false };
  if (file === 'appimage') return { key: 'downloads/linux/eavesy-latest.AppImage', filename: 'Eavesy.AppImage', kind: 'AppImage', versioned: false };
  const match = VERSIONED.exec(file);
  return match ? { key: `downloads/linux/${file}`, filename: file, kind: match[2] as LinuxPackage, versioned: true } : null;
}
