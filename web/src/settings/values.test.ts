import { describe, expect, it } from 'vitest';
import { genreEntries, MOVIE_GENRES, TV_GENRES } from './catalogs';
import {
  change,
  effectiveServicePicks,
  forgetDevice,
  hashPin,
  parsePublicKey,
  pinMatches,
  readDevices,
  readServers,
  readSyncedPrefs,
  readTrust,
  SEEN_EVERY,
  selfEntry,
  toggled,
} from './values';
import { GUEST_PICKS } from '../lib/services';
import { selectedDevicesView } from '../lib/librarySelectedSettings';
import { householdTvs, listeningTransportTv, playOnLabel } from '../lib/householdTvs';
import type { SettingsRow, Stamp } from '../lib/wire';

const at: Stamp = [1000, 0, 'tv01'];
const row = (values: SettingsRow['values']): SettingsRow => ({
  kind: 'set',
  schema: 2,
  name: 'prefs',
  values,
});

describe('synced prefs', () => {
  it("reads nothing as the TV's defaults", () => {
    expect(readSyncedPrefs(undefined)).toEqual({
      interfaceLanguage: 'en',
      excludedGenres: [],
      excludedLanguages: [],
      hideAnime: false,
      hideWatched: false,
      minReleaseYear: undefined,
      audioLanguage: undefined,
      subtitleLanguage: undefined,
      hasExplicitSubtitlePreference: false,
      shownSubtitleLanguages: [],
      subtitlesPerLanguage: 3,
      autoSkipSegments: false,
      autoplayTrailers: true,
      playbackSourcePolicy: 'remember',
      preferredPlaybackSource: undefined,
      ratingSources: ['imdb', 'tmdb', 'rottenTomatoes', 'metacritic'],
      shownWarnings: [],
      watchRegion: undefined,
      services: [],
      servicesConfigured: false,
      maturityCeiling: undefined,
    });
  });

  it('distinguishes guest service defaults from a deliberately saved empty selection', () => {
    const guest = readSyncedPrefs(undefined);
    expect(guest.servicesConfigured).toBe(false);
    expect(effectiveServicePicks(guest, GUEST_PICKS)).toEqual(GUEST_PICKS);
    const explicit = readSyncedPrefs(row({ 'den.myServicePicks': { value: { strings: [] }, at } }));
    expect(explicit.services).toEqual([]);
    expect(explicit.servicesConfigured).toBe(true);
    expect(effectiveServicePicks(explicit, GUEST_PICKS)).toEqual([]);
    expect(change.services(effectiveServicePicks(explicit, GUEST_PICKS))).toEqual({
      'den.myServicePicks': { strings: [] },
    });
  });

  it('remembers the selected source by default and preserves an explicit Best policy', () => {
    expect(
      readSyncedPrefs(
        row({
          'den.playbackSourcePolicy': { value: { string: 'remember' }, at },
          'den.preferredPlaybackSource': { value: { string: 'direct' }, at },
        }),
      ),
    ).toMatchObject({ playbackSourcePolicy: 'remember', preferredPlaybackSource: 'direct' });
    expect(
      readSyncedPrefs(
        row({
          'den.playbackSourcePolicy': { value: { string: 'invented' }, at },
          'den.preferredPlaybackSource': { value: { string: 'other' }, at },
        }),
      ),
    ).toMatchObject({ playbackSourcePolicy: 'remember', preferredPlaybackSource: undefined });
    expect(
      readSyncedPrefs(row({ 'den.playbackSourcePolicy': { value: { string: 'best' }, at } })),
    ).toMatchObject({ playbackSourcePolicy: 'best' });
    expect(change.playbackSourcePolicy('remember')).toEqual({
      'den.playbackSourcePolicy': { string: 'remember' },
    });
    expect(change.playbackSourcePolicy('best')).toEqual({
      'den.playbackSourcePolicy': { string: 'best' },
    });
    expect(change.preferredPlaybackSource('converted')).toEqual({
      'den.preferredPlaybackSource': { string: 'converted' },
    });
  });

  it('reads a delivery stored under its old provider names as the neutral delivery', () => {
    const stored = (value: string) =>
      readSyncedPrefs(row({ 'den.preferredPlaybackSource': { value: { string: value }, at } }))
        .preferredPlaybackSource;
    expect(stored('torbox')).toBe('direct');
    expect(stored('den-remux')).toBe('converted');
    expect(stored('converted')).toBe('converted');
  });

  it('reads what the TV wrote, an explicit empty rating list as every source off', () => {
    const prefs = readSyncedPrefs(
      row({
        'den.preferredAudioLanguage': { value: { string: 'fi' }, at },
        'den.maxSubtitlesPerLanguage': { value: { int: 0 }, at },
        'den.autoplayTrailers': { value: { bool: false }, at },
        'den.enabledRatingSources': { value: { strings: [] }, at },
        'den.watchRegion': { value: { string: 'SE' }, at },
        'den.minReleaseYear': { value: null, at },
      }),
    );
    expect(prefs).toMatchObject({
      audioLanguage: 'fi',
      subtitlesPerLanguage: 0,
      autoplayTrailers: false,
      ratingSources: [],
      watchRegion: 'SE',
      minReleaseYear: undefined,
    });
  });

  it('drops malformed remote profile values as a whole and bounds every local write', () => {
    expect(
      readSyncedPrefs(
        row({
          'den.maxSubtitlesPerLanguage': { value: { int: 101 }, at },
          'den.minReleaseYear': { value: { int: 1879 }, at },
          'den.preferredAudioLanguage': { value: { string: 'EN' }, at },
          'den.watchRegion': { value: { string: 'fi' }, at },
          'den.enabledRatingSources': { value: { strings: ['imdb', 'unknown'] }, at },
          'den.shownWarningCategories': { value: { strings: ['Spoiler', 'invented'] }, at },
          'den.myServicePicks': { value: { strings: ['8@FI', 'bad'] }, at },
        }),
      ),
    ).toMatchObject({
      subtitlesPerLanguage: 3,
      minReleaseYear: undefined,
      audioLanguage: undefined,
      watchRegion: undefined,
      ratingSources: ['imdb', 'tmdb', 'rottenTomatoes', 'metacritic'],
      shownWarnings: [],
      services: [],
      servicesConfigured: false,
    });
    expect(change.subtitlesPerLanguage(101)).toEqual({
      'den.maxSubtitlesPerLanguage': { int: 100 },
    });
    expect(change.minReleaseYear(2201)).toEqual({ 'den.minReleaseYear': null });
    expect(change.audioLanguage('EN')).toEqual({ 'den.preferredAudioLanguage': null });
    expect(change.ratingSources(['imdb', 'unknown'])).toEqual({
      'den.enabledRatingSources': { strings: ['imdb'] },
    });
    expect(change.shownWarnings(['Spoiler', 'invented'])).toEqual({
      'den.shownWarningCategories': { strings: ['Spoiler'] },
    });
  });

  it('writes as the TV does: sorted, de-duplicated, and a default cleared', () => {
    expect(change.excludedGenres([878, 27, 27])).toEqual({
      'den.excludedGenreIDs': { ints: [27, 878] },
    });
    expect(change.shownWarnings(['Spoiler', 'Abuse'])).toEqual({
      'den.shownWarningCategories': { strings: ['Abuse', 'Spoiler'] },
    });
    expect(
      change.services([
        { id: 8, country: 'US' },
        { id: 1899, country: 'FI' },
      ]),
    ).toEqual({
      'den.myServicePicks': { strings: ['1899@FI', '8@US'] },
    });
    // In one country by id as a number, as the TV's ServicePick.encode orders them.
    expect(
      change.services([
        { id: 119, country: 'FI' },
        { id: 8, country: 'FI' },
      ]),
    ).toEqual({ 'den.myServicePicks': { strings: ['8@FI', '119@FI'] } });
    expect(change.subtitlesPerLanguage(2.7)).toEqual({ 'den.maxSubtitlesPerLanguage': { int: 2 } });
    expect(change.minReleaseYear(Number.NaN)).toEqual({ 'den.minReleaseYear': null });
    expect(change.watchRegion(undefined)).toEqual({ 'den.watchRegion': null });
    expect(change.minReleaseYear(undefined)).toEqual({ 'den.minReleaseYear': null });
    expect(change.subtitlePreference({ mode: 'off' })).toEqual({
      'den.preferredSubtitleLanguage': null,
      'den.hasExplicitSubtitlePreference': { bool: true },
    });
    expect(toggled(['a', 'b'], 'a', false)).toEqual(['b']);
    expect(toggled(['b'], 'a', true)).toEqual(['b', 'a']);
  });

  it('keeps Automatic, explicit Off, language, and stale-Web Off distinct', () => {
    expect(readSyncedPrefs(row({}))).toMatchObject({
      subtitleLanguage: undefined,
      hasExplicitSubtitlePreference: false,
    });
    expect(
      readSyncedPrefs(
        row({
          'den.preferredSubtitleLanguage': { value: null, at },
          'den.hasExplicitSubtitlePreference': { value: { bool: true }, at },
        }),
      ),
    ).toMatchObject({ subtitleLanguage: undefined, hasExplicitSubtitlePreference: true });
    expect(
      readSyncedPrefs(
        row({
          'den.preferredSubtitleLanguage': { value: { string: 'sv' }, at },
          'den.hasExplicitSubtitlePreference': { value: { bool: true }, at },
        }),
      ),
    ).toMatchObject({ subtitleLanguage: 'sv', hasExplicitSubtitlePreference: true });
    expect(
      readSyncedPrefs(row({ 'den.preferredSubtitleLanguage': { value: null, at } })),
    ).toMatchObject({ subtitleLanguage: undefined, hasExplicitSubtitlePreference: true });
  });

  it('reads the parental limit, anything but pg13 or r as none', () => {
    const limit = (value: string) =>
      readSyncedPrefs(row({ 'den.maturityCeiling': { value: { string: value }, at } }))
        .maturityCeiling;
    expect([limit('pg13'), limit('r'), limit('none')]).toEqual(['pg13', 'r', undefined]);
    expect(change.maturityCeiling(undefined)).toEqual({ 'den.maturityCeiling': null });
  });

  it('offers the TVs with a play key, the one played on last first, and names them only when there are several', () => {
    const key = (c: string) => ({ value: { string: c.repeat(43) }, at });
    const { devices } = selectedDevicesView([
      {
        ...row({}),
        name: 'devices',
        values: {
          'aaaa000000000001.name': { value: { string: 'Living room' }, at },
          'aaaa000000000001.kind': { value: { string: 'tv' }, at },
          'aaaa000000000001.seen': { value: { int: 9000 }, at },
          'aaaa000000000001.play': key('a'),
          'bbbb000000000002.name': { value: { string: 'Bedroom' }, at },
          'bbbb000000000002.kind': { value: { string: 'tv' }, at },
          'bbbb000000000002.play': key('b'),
          'bbbb000000000002.control': { value: { int: 2 }, at },
          'bbbb000000000002.played': { value: { int: 100 }, at },
          // Too old to take household plays, a browser, and a key that isn't one.
          'cccc000000000003.name': { value: { string: 'Old TV' }, at },
          'cccc000000000003.kind': { value: { string: 'tv' }, at },
          'dddd000000000004.name': { value: { string: 'Mac' }, at },
          'dddd000000000004.play': key('d'),
          'eeee000000000005.name': { value: { string: 'Odd' }, at },
          'eeee000000000005.kind': { value: { string: 'tv' }, at },
          'eeee000000000005.play': { value: { string: 'short' }, at },
        },
      },
    ]);
    const tvs = householdTvs(devices);
    expect(tvs).toEqual([
      // Control 2 also reports how each play went (play-results-v1 §6).
      {
        id: 'bbbb000000000002',
        name: 'Bedroom',
        play: 'b'.repeat(43),
        controls: true,
        results: true,
      },
      {
        id: 'aaaa000000000001',
        name: 'Living room',
        play: 'a'.repeat(43),
        controls: false,
        results: false,
      },
    ]);
    expect(tvs.map((tv) => playOnLabel(tv, tvs))).toEqual([
      'Play on Bedroom',
      'Play on Living room',
    ]);
    expect(playOnLabel(tvs[0]!, [tvs[0]!], 'Resume')).toBe('Resume on TV');
    expect(householdTvs(undefined)).toEqual([]);
  });

  it('keeps the live writer when awake and otherwise chooses only one unambiguous listening TV', () => {
    const stale = { id: 'lg' };
    const apple = { id: 'apple' };
    const bedroom = { id: 'bedroom' };
    expect(
      listeningTransportTv([
        { tv: stale, listening: false },
        { tv: apple, listening: true },
      ]),
    ).toBe(apple);
    expect(
      listeningTransportTv([
        { tv: stale, listening: true },
        { tv: apple, listening: true },
      ]),
    ).toBe(stale);
    expect(
      listeningTransportTv([
        { tv: stale, listening: false },
        { tv: apple, listening: true },
        { tv: bedroom, listening: true },
      ]),
    ).toBeUndefined();
    expect(listeningTransportTv([{ tv: stale, listening: null }])).toBe(stale);
    expect(listeningTransportTv([{ tv: stale, listening: false }])).toBeUndefined();
  });

  it('lists the devices that name themselves, newest first, reading the v3 fields older entries carry', () => {
    const devices = row({
      'aaaa000000000001.name': { value: { string: 'Apple TV' }, at },
      'aaaa000000000001.kind': { value: { string: 'tv' }, at },
      'aaaa000000000001.seen': { value: { int: 5000 }, at },
      'bbbb000000000002.name': { value: { string: 'Mac' }, at },
      'bbbb000000000002.seen': { value: { int: 9000 }, at },
      'bbbb000000000002.format': { value: { int: 3 }, at },
      'bbbb000000000002.facade': { value: { strings: [] }, at },
      'bbbb000000000002.delivers': { value: { strings: [] }, at },
      'aaaa000000000001.pending': {
        value: { strings: ['https://addon.example/manifest.json'] },
        at,
      },
      // An incomplete old removal still has an entry and must remain visible to the v3 readiness gate.
      'cccc000000000003.name': { value: null, at },
      'cccc000000000003.kind': { value: { string: 'browser' }, at },
    });
    expect(readDevices(devices)).toEqual([
      {
        id: 'bbbb000000000002',
        name: 'Mac',
        kind: 'browser',
        seen: 9000,
        pending: [],
        format: 3,
        facade: [],
        delivers: [],
        waiting: {},
        connectedAt: {},
        handoff: {},
      },
      {
        id: 'aaaa000000000001',
        name: 'Apple TV',
        kind: 'tv',
        seen: 5000,
        pending: ['https://addon.example/manifest.json'],
        facade: [],
        delivers: [],
        waiting: {},
        connectedAt: {},
        handoff: {},
      },
      {
        id: 'cccc000000000003',
        name: 'Device cccc000000000003',
        kind: 'browser',
        pending: [],
        facade: [],
        delivers: [],
        waiting: {},
        connectedAt: {},
        handoff: {},
      },
    ]);
    expect(Object.keys(forgetDevice('aaaa000000000001'))).toHaveLength(16);
  });

  it('lists this browser in the v4 shape, and lists it only when stale', () => {
    const self = { id: 'bbbb000000000002', name: 'Mac', kind: 'browser' as const };
    const v4 = row({
      'bbbb000000000002.name': { value: { string: 'Mac' }, at },
      'bbbb000000000002.kind': { value: { string: 'browser' }, at },
      'bbbb000000000002.seen': { value: { int: 9000 }, at },
      'bbbb000000000002.format': { value: { int: 4 }, at },
    });
    expect(selfEntry(v4, self, 9000 + SEEN_EVERY - 1)).toBeNull();
    expect(selfEntry(v4, { ...self, name: 'MacBook' }, 9001)).toMatchObject({
      'bbbb000000000002.name': { string: 'MacBook' },
    });
    // Format 4, and none of the fields only the retired v2→v3 handoff read.
    expect(selfEntry(v4, self, 9000 + SEEN_EVERY)).toEqual({
      'bbbb000000000002.name': { string: 'Mac' },
      'bbbb000000000002.kind': { string: 'browser' },
      'bbbb000000000002.seen': { int: 9000 + SEEN_EVERY },
      'bbbb000000000002.format': { int: 4 },
    });
    expect(selfEntry(undefined, self, 9000)).toEqual({
      'bbbb000000000002.name': { string: 'Mac' },
      'bbbb000000000002.kind': { string: 'browser' },
      'bbbb000000000002.seen': { int: 9000 },
      'bbbb000000000002.format': { int: 4 },
    });
  });

  it('rewrites an entry this browser left in the v3 shape, clearing only the retired fields it holds', () => {
    const self = { id: 'bbbb000000000002', name: 'Mac', kind: 'browser' as const };
    const v3 = row({
      'bbbb000000000002.name': { value: { string: 'Mac' }, at },
      'bbbb000000000002.kind': { value: { string: 'browser' }, at },
      'bbbb000000000002.seen': { value: { int: 9000 }, at },
      'bbbb000000000002.format': { value: { int: 3 }, at },
      'bbbb000000000002.facade': { value: { strings: [] }, at },
      'bbbb000000000002.delivers': { value: { strings: [] }, at },
      // Already cleared: no second tombstone.
      'bbbb000000000002.waiting:trakt': { value: null, at },
    });
    expect(selfEntry(v3, self, 9001)).toEqual({
      'bbbb000000000002.name': { string: 'Mac' },
      'bbbb000000000002.kind': { string: 'browser' },
      'bbbb000000000002.seen': { int: 9001 },
      'bbbb000000000002.format': { int: 4 },
      'bbbb000000000002.facade': null,
      'bbbb000000000002.delivers': null,
    });
  });

  it("publishes a TV's command key and transport capability, and again whenever either changes", () => {
    const play = 'A'.repeat(43);
    const self = {
      id: 'aaaa000000000001',
      name: 'Bedroom TV',
      kind: 'tv' as const,
      play,
      control: 1,
    };
    const listed = (key?: string, control?: number) =>
      row({
        'aaaa000000000001.name': { value: { string: 'Bedroom TV' }, at },
        'aaaa000000000001.kind': { value: { string: 'tv' }, at },
        'aaaa000000000001.seen': { value: { int: 9000 }, at },
        'aaaa000000000001.format': { value: { int: 4 }, at },
        ...(key ? { 'aaaa000000000001.play': { value: { string: key }, at } } : {}),
        ...(control ? { 'aaaa000000000001.control': { value: { int: control }, at } } : {}),
      });
    expect(selfEntry(listed(), self, 9001)).toMatchObject({
      'aaaa000000000001.play': { string: play },
      'aaaa000000000001.control': { int: 1 },
      'aaaa000000000001.seen': { int: 9001 },
    });
    expect(selfEntry(listed('B'.repeat(43), 1), self, 9001)).toMatchObject({
      'aaaa000000000001.play': { string: play },
    });
    expect(selfEntry(listed(play, 1), self, 9001)).toBeNull();
    // A device that names no key leaves whatever is published alone.
    const { play: _, control: __, ...withoutKey } = self;
    expect(selfEntry(listed('B'.repeat(43), 2), withoutKey, 9001)).toBeNull();
  });

  it('reads servers and pinned signing keys, and takes a key only when it is one', () => {
    expect(
      readServers(
        row({
          jellyfin: { value: { string: 'https://jelly.local:8096' }, at },
          'jellyfin.user': { value: { string: 'u1' }, at },
          plex: { value: null, at },
        }),
      ),
    ).toEqual([{ kind: 'jellyfin', url: 'https://jelly.local:8096', user: 'u1' }]);
    const key = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
    expect([
      ...readTrust(
        row({
          'https://a.example/manifest.json': { value: { string: key }, at },
          'https://b.example/manifest.json': { value: null, at },
        }),
      ),
    ]).toEqual([['https://a.example/manifest.json', key]]);
    expect(parsePublicKey(`ed25519:${key}`)).toBe(key);
    expect(parsePublicKey(btoa('too short'))).toBeNull();
    expect(parsePublicKey('not base64!')).toBeNull();
  });

  it('keeps the PIN as a salted digest, and still takes a bare one from an older client', async () => {
    const stored = await hashPin('1234', new Uint8Array(16).fill(1));
    expect(stored).toMatch(/^sha256:AQEBAQEBAQEBAQEBAQEBAQ==:[A-Za-z0-9+/]{43}=$/);
    expect(stored).not.toContain('1234');
    expect(await pinMatches(stored, '1234')).toBe(true);
    expect(await pinMatches(stored, '4321')).toBe(false);
    // A fresh salt each time, so the same PIN twice doesn't read the same.
    expect(await hashPin('1234')).not.toBe(await hashPin('1234'));
    expect(await pinMatches('1234', '1234')).toBe(true);
    expect(await pinMatches('sha256:not base64!:x', '1234')).toBe(false);
  });

  it('lists genres A–Z with Anime beside Animation, in both lists', () => {
    const movie = genreEntries(MOVIE_GENRES).map((e) => e.name);
    expect(movie.slice(0, 4)).toEqual(['Action', 'Adventure', 'Animation', 'Anime']);
    expect(movie).toHaveLength(20);
    expect(genreEntries(TV_GENRES)).toHaveLength(17);
  });
});
