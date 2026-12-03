import {
  contentIdentityKey,
  validAddonIdentity,
  validVideoIdentity,
  videoIdentityKey,
  type ContentIdentity,
  type VideoIdentity,
} from './addonContent';
import type { SettingsView } from './libraryServiceProtocol';
import type { SettingsRow } from './wire';

export const ADDON_STATE_ROW = 'addon-state-v1';

export interface AddonSavedState {
  content: ContentIdentity;
  saved: boolean;
  updatedAt: number;
}

export interface AddonProgressState {
  video: VideoIdentity;
  fraction: number;
  seconds: number;
  updatedAt: number;
}

interface AddonStateDocument {
  version: 1;
  saved: Record<string, AddonSavedState>;
  progress: Record<string, AddonProgressState>;
}

const STORAGE = 'den.addon-state.v1';
const transient = new Map<string, AddonStateDocument>();
const empty = (): AddonStateDocument => ({ version: 1, saved: {}, progress: {} });

function validDocument(value: unknown): value is AddonStateDocument {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const document = value as Partial<AddonStateDocument>;
  if (document.version !== 1 || !document.saved || !document.progress) return false;
  return (
    Object.entries(document.saved).every(
      ([key, entry]) =>
        key === contentIdentityKey(entry.content) &&
        validAddonIdentity(entry.content) &&
        typeof entry.saved === 'boolean' &&
        Number.isSafeInteger(entry.updatedAt),
    ) &&
    Object.entries(document.progress).every(
      ([key, entry]) =>
        key === videoIdentityKey(entry.video) &&
        validVideoIdentity(entry.video) &&
        validAddonIdentity(entry.video.content) &&
        Number.isFinite(entry.fraction) &&
        entry.fraction >= 0 &&
        entry.fraction <= 1 &&
        Number.isFinite(entry.seconds) &&
        entry.seconds >= 0 &&
        Number.isSafeInteger(entry.updatedAt),
    )
  );
}

function readAll(): Record<string, AddonStateDocument> {
  try {
    const value = JSON.parse(globalThis.localStorage?.getItem(STORAGE) ?? '{}') as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return Object.fromEntries(
      Object.entries(value).filter((entry): entry is [string, AddonStateDocument] =>
        validDocument(entry[1]),
      ),
    );
  } catch {
    return {};
  }
}

function document(scope: string | null): AddonStateDocument {
  if (scope === null) return transient.get('visitor') ?? empty();
  return readAll()[scope] ?? empty();
}

function write(scope: string | null, next: AddonStateDocument): void {
  if (scope === null) {
    transient.set('visitor', next);
    return;
  }
  try {
    const all = readAll();
    all[scope] = next;
    globalThis.localStorage?.setItem(STORAGE, JSON.stringify(all));
  } catch {
    return;
  }
}

export const savedAddonContent = (scope: string | null, content: ContentIdentity): boolean =>
  document(scope).saved[contentIdentityKey(content)]?.saved ?? false;

export function setAddonContentSaved(
  scope: string | null,
  content: ContentIdentity,
  saved: boolean,
): void {
  const current = document(scope);
  write(scope, {
    ...current,
    saved: {
      ...current.saved,
      [contentIdentityKey(content)]: { content, saved, updatedAt: Date.now() },
    },
  });
}

export const addonVideoProgress = (
  scope: string | null,
  video: VideoIdentity,
): AddonProgressState | undefined => document(scope).progress[videoIdentityKey(video)];

export function setAddonVideoProgress(
  scope: string | null,
  video: VideoIdentity,
  fraction: number,
  seconds: number,
): void {
  const current = document(scope);
  write(scope, {
    ...current,
    progress: {
      ...current.progress,
      [videoIdentityKey(video)]: {
        video,
        fraction: Math.max(0, Math.min(1, fraction)),
        seconds: Math.max(0, seconds),
        updatedAt: Date.now(),
      },
    },
  });
}

export function syncedAddonState(
  row: SettingsRow | undefined,
): NonNullable<SettingsView['addonState']> {
  const state: NonNullable<SettingsView['addonState']> = { saved: {}, progress: {} };
  let saved = 0;
  let progress = 0;
  for (const [key, stamped] of Object.entries(row?.values ?? {})) {
    if (!stamped.value || !('string' in stamped.value)) continue;
    try {
      const value = JSON.parse(stamped.value.string) as Record<string, unknown>;
      if (
        value.kind === 'saved' &&
        validAddonIdentity(value.content) &&
        key === contentIdentityKey(value.content) &&
        typeof value.saved === 'boolean' &&
        Number.isSafeInteger(value.updatedAt)
      ) {
        if (saved >= 10_000) continue;
        state.saved[key] = {
          content: value.content,
          saved: value.saved,
          updatedAt: value.updatedAt as number,
        };
        saved += 1;
      } else if (
        value.kind === 'progress' &&
        validVideoIdentity(value.video) &&
        validAddonIdentity(value.video.content) &&
        key === videoIdentityKey(value.video) &&
        typeof value.fraction === 'number' &&
        value.fraction >= 0 &&
        value.fraction <= 1 &&
        typeof value.seconds === 'number' &&
        value.seconds >= 0 &&
        Number.isSafeInteger(value.updatedAt)
      ) {
        if (progress >= 10_000) continue;
        state.progress[key] = {
          video: value.video,
          fraction: value.fraction,
          seconds: value.seconds,
          updatedAt: value.updatedAt as number,
        };
        progress += 1;
      }
    } catch {
      continue;
    }
  }
  return state;
}
