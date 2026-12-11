import { describe, expect, test } from 'bun:test';
import { linuxPackage } from './linux-package-name';

describe('linuxPackage', () => {
  test('the newest of each kind', () => {
    expect(linuxPackage('deb')?.key).toBe('downloads/linux/eavesy-latest.deb');
    expect(linuxPackage('appimage')?.filename).toBe('Eavesy.AppImage');
  });

  test('one release, kept for good', () => {
    expect(linuxPackage('Eavesy_0.19.0_amd64.deb')).toEqual({ key: 'downloads/linux/Eavesy_0.19.0_amd64.deb', filename: 'Eavesy_0.19.0_amd64.deb', kind: 'deb', versioned: true });
    expect(linuxPackage('Eavesy_0.19.0_amd64.AppImage')?.kind).toBe('AppImage');
  });

  test('rejects anything that could reach another R2 object', () => {
    for (const name of ['latest.json', 'Eavesy_0.19.0_amd64.deb.sig', '../Eavesy_0.19.0_amd64.deb', 'Eavesy_0.19_amd64.deb', 'Eavesy_0.19.0_amd64.deb/x', 'eavesy-latest.deb', '']) {
      expect(linuxPackage(name)).toBeNull();
    }
  });
});
