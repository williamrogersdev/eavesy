import { describe, expect, test } from 'bun:test';
import type { PermissionStatus, Permissions } from '@/lib/desktop/bridge';
import { answered, controlListName, isLimited, needsPermissionPoll, permissionRowState, permissionSpecs, samePermissions, setupPermissionsReady, setupSpeechRefused, usesFnKey } from './permission-checklist';

function perms(over: Partial<Permissions> = {}, status: Partial<Record<keyof NonNullable<Permissions['status']>, PermissionStatus>> = {}): Permissions {
  return {
    mic: false,
    screen: false,
    accessibility: false,
    speech: false,
    inputMonitoring: false,
    notifications: false,
    ...over,
    status: {
      mic: 'notDetermined',
      speech: 'notDetermined',
      screen: 'notGranted',
      accessibility: 'notGranted',
      inputMonitoring: 'notDetermined',
      notifications: 'notDetermined',
      ...status,
    },
  };
}

const row = (args: Partial<Parameters<typeof permissionRowState>[0]> & { kind: Parameters<typeof permissionRowState>[0]['kind'] }) =>
  permissionRowState({ permissions: perms(), relaunch: false, checking: false, asked: false, grantedAtStart: false, ...args });

describe('usesFnKey', () => {
  test('matches fn in any case, among several shortcuts', () => {
    expect(usesFnKey('⌘⇧Space', 'Fn')).toBe(true);
    expect(usesFnKey('fn')).toBe(true);
    expect(usesFnKey('⌘⇧D', '⌘⇧Space')).toBe(false);
  });
  test('fn held with a key is not the fn key on its own', () => {
    expect(usesFnKey('Fn+Space', 'fn Space')).toBe(false);
  });
});

describe('permissionSpecs', () => {
  test('Input Monitoring is not needed unless fn is a shortcut', () => {
    expect(permissionSpecs(false).find((s) => s.kind === 'inputMonitoring')?.need).toBe('not-needed');
    expect(permissionSpecs(true).find((s) => s.kind === 'inputMonitoring')?.need).toBe('recommended');
  });
  test('Speech Recognition is required only when setup says so (signed out)', () => {
    expect(permissionSpecs(false).find((s) => s.kind === 'speech')?.need).toBe('recommended');
    expect(permissionSpecs(false, true).find((s) => s.kind === 'speech')?.need).toBe('required');
  });
});

describe('setupPermissionsReady', () => {
  test('signed in, the microphone is enough', () => {
    expect(setupPermissionsReady(perms({ mic: true }), true)).toBe(true);
    expect(setupPermissionsReady(perms(), true)).toBe(false);
  });
  test('signed out, Speech Recognition is needed too, since nothing else can type the words', () => {
    expect(setupPermissionsReady(perms({ mic: true }), false)).toBe(false);
    expect(setupPermissionsReady(perms({ mic: true, speech: true }), false)).toBe(true);
  });
  test('nothing is ready before macOS has answered', () => {
    expect(setupPermissionsReady(null, true)).toBe(false);
  });
  test('signed out, a refused or restricted Speech Recognition still moves on, so nobody is stuck', () => {
    expect(setupPermissionsReady(perms({ mic: true }, { speech: 'denied' }), false)).toBe(true);
    expect(setupPermissionsReady(perms({ mic: true }, { speech: 'restricted' }), false)).toBe(true);
    expect(setupPermissionsReady(perms({}, { speech: 'denied' }), false)).toBe(false);
  });
});

describe('setupSpeechRefused', () => {
  test('only signed out, and only once macOS has said no', () => {
    expect(setupSpeechRefused(perms({}, { speech: 'denied' }), false)).toBe(true);
    expect(setupSpeechRefused(perms({}, { speech: 'denied' }), true)).toBe(false);
    expect(setupSpeechRefused(perms(), false)).toBe(false);
    expect(setupSpeechRefused(perms({ speech: true }, { speech: 'granted' }), false)).toBe(false);
  });
});

describe('answered', () => {
  test('denied and restricted count as answered; notDetermined does not', () => {
    expect(answered(perms({}, { speech: 'denied' }), 'speech')).toBe(true);
    expect(answered(perms({}, { notifications: 'restricted' }), 'notifications')).toBe(true);
    expect(answered(perms(), 'speech')).toBe(false);
  });
  test('Screen Recording and Accessibility never look answered from status alone', () => {
    expect(answered(perms(), 'screen')).toBe(false);
    expect(answered(perms(), 'accessibility')).toBe(false);
  });
  test('falls back to micAsked when there is no status', () => {
    expect(answered({ mic: false, screen: false, micAsked: true }, 'mic')).toBe(true);
    expect(answered({ mic: false, screen: false }, 'mic')).toBe(false);
  });
});

describe('permissionRowState', () => {
  test('a fresh row offers Allow', () => {
    expect(row({ kind: 'accessibility' })).toMatchObject({ disc: 'pending', inSettings: false, showRelaunch: false });
  });
  test('a denial switches to Open Settings', () => {
    expect(row({ kind: 'mic', permissions: perms({}, { mic: 'denied' }) })).toMatchObject({ disc: 'denied', inSettings: true });
  });
  test('asking once moves rows that cannot report a denial to Open Settings', () => {
    expect(row({ kind: 'screen', asked: true })).toMatchObject({ disc: 'pending', inSettings: true });
  });
  test('checking wins over every other disc', () => {
    expect(row({ kind: 'mic', checking: true, permissions: perms({ mic: true }) }).disc).toBe('checking');
  });
  test('Reopen shows only for relaunch kinds turned on in this panel', () => {
    const on = perms({ inputMonitoring: true }, { inputMonitoring: 'granted' });
    expect(row({ kind: 'inputMonitoring', relaunch: true, permissions: on, grantedAtStart: false }).showRelaunch).toBe(true);
    expect(row({ kind: 'inputMonitoring', relaunch: true, permissions: on, grantedAtStart: true }).showRelaunch).toBe(false);
    expect(row({ kind: 'mic', relaunch: false, permissions: perms({ mic: true }), grantedAtStart: false }).showRelaunch).toBe(false);
  });
  test('Reopen also shows after asking for a relaunch kind that is still off', () => {
    expect(row({ kind: 'screen', relaunch: true, asked: true }).showRelaunch).toBe(true);
  });
  test('without permissions yet, nothing is granted or denied', () => {
    expect(row({ kind: 'mic', permissions: null, grantedAtStart: undefined })).toMatchObject({ granted: undefined, disc: 'pending', inSettings: false });
  });
});

describe('samePermissions', () => {
  test('equal answers compare equal, including the status map', () => {
    expect(samePermissions(perms({ mic: true }), perms({ mic: true }))).toBe(true);
    expect(samePermissions(null, null)).toBe(true);
  });
  test('any changed answer or status differs', () => {
    expect(samePermissions(perms(), perms({ mic: true }))).toBe(false);
    expect(samePermissions(perms(), perms({}, { mic: 'denied' }))).toBe(false);
    expect(samePermissions(null, perms())).toBe(false);
  });
});

describe('needsPermissionPoll', () => {
  const all = { mic: true, screen: true, accessibility: true, speech: true, inputMonitoring: true, notifications: true };
  test('stops once every row that matters is on', () => {
    expect(needsPermissionPoll(perms(all), true)).toBe(false);
  });
  test('ignores Input Monitoring when fn is not a shortcut', () => {
    expect(needsPermissionPoll(perms({ ...all, inputMonitoring: false }), false)).toBe(false);
    expect(needsPermissionPoll(perms({ ...all, inputMonitoring: false }), true)).toBe(true);
  });
  test('keeps checking while a shown row is off, or before the first answer', () => {
    expect(needsPermissionPoll(perms({ ...all, screen: false }), false)).toBe(true);
    expect(needsPermissionPoll(null, false)).toBe(true);
  });
});

describe('typing and clicking in other apps', () => {
  const spec = (controlList?: string) => permissionSpecs(false, false, controlList).find((s) => s.kind === 'accessibility');
  test('is named as this macOS names it', () => {
    expect(controlListName(perms())).toBe('Accessibility');
    expect(controlListName(perms({ controlList: 'System & App Protection Override' }))).toBe('System & App Protection Override');
    expect(spec()?.settingsHint).toContain('Turn on Eavesy under Accessibility');
    // macOS 27.3 has no switch to turn on for a new app: a card lists the clicks.
    expect(spec('System & App Protection Override')?.settingsHint).toContain('card next to System Settings');
    expect(spec('System & App Protection Override')?.hint).toContain('five red warnings');
  });
  test('on for chosen apps only is not granted, and only System Settings can change it', () => {
    const limited = perms({}, { accessibility: 'limited' });
    expect(isLimited(limited, 'accessibility')).toBe(true);
    expect(row({ kind: 'accessibility', permissions: limited })).toMatchObject({ granted: false, inSettings: true });
    expect(needsPermissionPoll(limited, false)).toBe(true);
  });
});
