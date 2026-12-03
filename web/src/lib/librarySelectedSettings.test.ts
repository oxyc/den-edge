import { describe, expect, it } from 'vitest';
import { GRANTS_ROW } from './libraryAssistantAuthority';
import {
  selectedDevicesView,
  selectedRuntimeView,
  selectedSettingsView,
} from './librarySelectedSettings';
import type { SettingsRow, Stamp } from './wire';
import { contentIdentityKey, videoIdentityKey } from './addonContent';
import { ADDON_STATE_ROW } from './addonState';

const stamp = (): Stamp => [1, 0, 'device'];
const setting = (name: string, values: SettingsRow['values']): SettingsRow => ({
  kind: 'set',
  schema: 2,
  name,
  values,
});

describe('selected library settings', () => {
  it('projects settings, devices, and runtime from only their named rows', () => {
    const prefs = setting('prefs', {
      'den.preferredAudioLanguage': { value: { string: 'sv' }, at: stamp() },
      'den.maxSubtitlesPerLanguage': { value: { int: 5 }, at: stamp() },
    });
    expect(selectedSettingsView([prefs])).toMatchObject({
      kind: 'settings',
      preferences: { audioLanguage: 'sv', subtitlesPerLanguage: 5 },
      assistant: { read: false, write: false },
    });

    const devices = setting('devices', {
      'tv.name': { value: { string: 'Living Room' }, at: stamp() },
      'tv.kind': { value: { string: 'tv' }, at: stamp() },
    });
    expect(selectedDevicesView([devices])).toEqual({
      kind: 'devices',
      devices: [{ id: 'tv', name: 'Living Room', kind: 'tv' }],
    });

    expect(selectedRuntimeView([])).toEqual({
      kind: 'runtime',
      pluginManifestUrls: [],
      privateRemuxUrl: null,
    });
  });

  it('forces full policy for assistant state and hides household prefs in profile mode', () => {
    const prefs = setting('prefs', {
      'den.preferredAudioLanguage': { value: { string: 'sv' }, at: stamp() },
    });
    const grants = setting(GRANTS_ROW, {
      assistant: { value: { bool: true }, at: stamp() },
    });
    expect(selectedSettingsView([prefs, grants])).toBeNull();
    expect(selectedSettingsView([prefs], true)?.preferences.audioLanguage).toBeUndefined();
  });

  it('projects namespaced addon saved and progress identities without provider mapping', () => {
    const content = {
      namespace: 'addon:0123456789abcdef0123456789abcdef',
      type: 'course',
      id: 'lesson:uno/dos',
    };
    const video = { content, id: 'chapter:2' };
    const row = setting(ADDON_STATE_ROW, {
      [contentIdentityKey(content)]: {
        value: {
          string: JSON.stringify({
            kind: 'saved',
            content,
            saved: true,
            updatedAt: 100,
          }),
        },
        at: stamp(),
      },
      [videoIdentityKey(video)]: {
        value: {
          string: JSON.stringify({
            kind: 'progress',
            video,
            fraction: 0.4,
            seconds: 120,
            updatedAt: 101,
          }),
        },
        at: stamp(),
      },
    });
    expect(selectedSettingsView([row])?.addonState).toEqual({
      saved: {
        [contentIdentityKey(content)]: { content, saved: true, updatedAt: 100 },
      },
      progress: {
        [videoIdentityKey(video)]: { video, fraction: 0.4, seconds: 120, updatedAt: 101 },
      },
    });
  });
});
