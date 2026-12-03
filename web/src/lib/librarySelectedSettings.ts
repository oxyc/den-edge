import { GRANTS_ROW, READ_ROW } from './libraryAssistantAuthority';
import { activeFollows, FOLLOWS_ROW, updateMarks, UPDATES_ROW } from './follows';
import {
  LIBRARY_SERVICE_WIRE_LIMITS,
  type DevicesView,
  type LibrarySelectionValue,
  type RatingSource,
  type RuntimeDiscoveryView,
  type SettingsView,
} from './libraryServiceProtocol';
import { acceptsAddonURL, readPlugins } from './prefs';
import { ADDRESSES, readPrivateAddresses } from './privateAddresses';
import { readDevices, readSyncedPrefs } from '../settings/values';
import type { SettingsRow } from './wire';
import {
  isProfileLanguage,
  isProfileSubtitleLimit,
  isProfileYear,
  PROFILE_GENRE_LIMIT,
  PROFILE_LANGUAGE_LIMIT,
  PROFILE_SERVICE_LIMIT,
  PROFILE_WARNING_CATEGORIES,
} from './profilePreferenceSchema';
import { ADDON_STATE_ROW, syncedAddonState } from './addonState';

const uniqueSorted = <T>(values: Iterable<T>, compare?: (a: T, b: T) => number): T[] =>
  [...new Set(values)].sort(compare);

const isRatingSource = (value: string): value is RatingSource =>
  value === 'imdb' || value === 'tmdb' || value === 'rottenTomatoes' || value === 'metacritic';

const rowsByName = (rows: readonly SettingsRow[]) =>
  new Map(rows.map((row) => [row.name, row] as const));

/** Null means assistant state exists and its policy must be opened by the full authority. */
export function selectedSettingsView(
  rows: readonly SettingsRow[],
  profileAware = false,
): SettingsView | null {
  const byName = rowsByName(rows);
  if (
    Object.keys(byName.get(GRANTS_ROW)?.values ?? {}).length ||
    Object.keys(byName.get(READ_ROW)?.values ?? {}).length
  )
    return null;
  const stored = readSyncedPrefs(profileAware ? undefined : byName.get('prefs'));
  const addonState = syncedAddonState(byName.get(ADDON_STATE_ROW));
  const services = [
    ...new Map(
      stored.services
        .filter(
          ({ id, country }) => Number.isSafeInteger(id) && id > 0 && /^[A-Z]{2}$/.test(country),
        )
        .map((service) => [`${service.id}@${service.country}`, service] as const),
    ).values(),
  ]
    .sort((a, b) => a.country.localeCompare(b.country) || a.id - b.id)
    .slice(0, PROFILE_SERVICE_LIMIT);
  return {
    kind: 'settings',
    preferences: {
      ...stored,
      excludedGenres: uniqueSorted(
        stored.excludedGenres.filter((id) => Number.isSafeInteger(id) && id > 0),
        (a, b) => a - b,
      ).slice(0, PROFILE_GENRE_LIMIT),
      excludedLanguages: uniqueSorted(stored.excludedLanguages.filter(isProfileLanguage)).slice(
        0,
        PROFILE_LANGUAGE_LIMIT,
      ),
      minReleaseYear: isProfileYear(stored.minReleaseYear) ? stored.minReleaseYear : undefined,
      audioLanguage: isProfileLanguage(stored.audioLanguage) ? stored.audioLanguage : undefined,
      subtitleLanguage: isProfileLanguage(stored.subtitleLanguage)
        ? stored.subtitleLanguage
        : undefined,
      shownSubtitleLanguages: uniqueSorted(
        stored.shownSubtitleLanguages.filter(isProfileLanguage),
      ).slice(0, PROFILE_LANGUAGE_LIMIT),
      subtitlesPerLanguage: isProfileSubtitleLimit(stored.subtitlesPerLanguage)
        ? stored.subtitlesPerLanguage
        : 3,
      ratingSources: [...new Set(stored.ratingSources.filter(isRatingSource))],
      shownWarnings: uniqueSorted(
        stored.shownWarnings.filter((warning) => PROFILE_WARNING_CATEGORIES.has(warning)),
      ).slice(0, PROFILE_WARNING_CATEGORIES.size),
      services,
    },
    assistant: { read: false, write: false },
    follows: Object.fromEntries(
      Object.entries(activeFollows(byName.get(FOLLOWS_ROW)?.values)).slice(
        0,
        LIBRARY_SERVICE_WIRE_LIMITS.follows,
      ),
    ),
    updates: Object.fromEntries(
      Object.entries(updateMarks(byName.get(UPDATES_ROW)?.values, Date.now())).slice(
        0,
        LIBRARY_SERVICE_WIRE_LIMITS.updates,
      ),
    ),
    ...(Object.keys(addonState.saved).length || Object.keys(addonState.progress).length
      ? { addonState }
      : {}),
  };
}

export function selectedDevicesView(rows: readonly SettingsRow[]): DevicesView {
  const devices = rowsByName(rows).get('devices');
  return {
    kind: 'devices',
    devices: readDevices(devices)
      .filter(({ id }) => id.length > 0 && id.length <= 128)
      .slice(0, 512)
      .map(({ id, name, kind, seen, format, play, control, played }) => ({
        id,
        name: name.slice(0, 256),
        kind,
        ...(seen !== undefined && Number.isSafeInteger(seen) && seen >= 0
          ? { lastSeenAt: seen }
          : {}),
        ...(format !== undefined && Number.isSafeInteger(format) && format >= 0
          ? { libraryFormat: format }
          : {}),
        ...(kind === 'tv' && play ? { playKey: play } : {}),
        ...(kind === 'tv' && control !== undefined ? { controlVersion: control } : {}),
        ...(kind === 'tv' && played !== undefined && Number.isSafeInteger(played) && played >= 0
          ? { playedAt: played }
          : {}),
      })),
  };
}

export function selectedRuntimeView(rows: readonly SettingsRow[]): RuntimeDiscoveryView {
  const byName = rowsByName(rows);
  return {
    kind: 'runtime',
    pluginManifestUrls: readPlugins(byName.get('plugins'))
      .filter((url) => url.length <= 4_096 && acceptsAddonURL(url))
      .slice(0, 10_000),
    privateRemuxUrl: readPrivateAddresses(byName.get(ADDRESSES)).remux ?? null,
  };
}

export type SelectedSettingsValue = Extract<
  LibrarySelectionValue,
  { kind: 'settings' | 'devices' | 'runtime' }
>;
