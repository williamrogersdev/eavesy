import { expect, test } from 'bun:test';
import { isLinuxDesktop } from './visitor-platform';

test('a Linux computer, not a phone or a Mac', () => {
  expect(isLinuxDesktop('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/140 Safari/537.36')).toBe(true);
  expect(isLinuxDesktop('Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0')).toBe(true);
  expect(isLinuxDesktop('Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Mobile')).toBe(false);
  expect(isLinuxDesktop('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15')).toBe(false);
});
