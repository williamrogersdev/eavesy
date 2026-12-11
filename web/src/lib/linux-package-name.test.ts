import { describe, expect, test } from 'bun:test';
import { linuxPackage, newestLinuxPackage } from './linux-package-name';

describe('linuxPackage', () => {
  test('one release, kept for good', () => {
    expect(linuxPackage('Eavesy_0.19.0_amd64.deb')).toEqual({ key: 'downloads/linux/Eavesy_0.19.0_amd64.deb', filename: 'Eavesy_0.19.0_amd64.deb', kind: 'deb' });
    expect(linuxPackage('Eavesy_0.19.0_amd64.AppImage')?.kind).toBe('AppImage');
  });

  test('rejects anything that could reach another R2 object', () => {
    for (const name of ['latest.json', 'deb', 'Eavesy_0.19.0_amd64.deb.sig', '../Eavesy_0.19.0_amd64.deb', 'Eavesy_0.19_amd64.deb', 'Eavesy_0.19.0_amd64.deb/x', '']) {
      expect(linuxPackage(name)).toBeNull();
    }
  });
});

describe('newestLinuxPackage', () => {
  test('both kinds come from the one release the manifest names', () => {
    const manifest = '{"version":"0.19.0"}';
    expect(newestLinuxPackage('deb', manifest)).toBe('Eavesy_0.19.0_amd64.deb');
    expect(newestLinuxPackage('appimage', manifest)).toBe('Eavesy_0.19.0_amd64.AppImage');
    expect(newestLinuxPackage('rpm', manifest)).toBeNull();
  });

  test('a manifest it cannot use names nothing', () => {
    for (const manifest of ['', '{}', 'null', '{"version":"../x"}', '{"version":19}']) expect(newestLinuxPackage('deb', manifest)).toBeNull();
  });
});
