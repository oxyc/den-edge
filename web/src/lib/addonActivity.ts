import {
  validAddonIdentity,
  type ContentIdentity,
  type ProjectionContext,
  type ReadAddon,
  type VideoIdentity,
} from './addonContent';
import type { ProfileIdentity } from './profileIdentity';
import { relayFetch } from './relayFetch';

export const ADDON_ACTIVITY_VERSION = 1;
export const ADDON_ACTIVITY_CLIENT_VERSION = 412;
export const ADDON_ACTIVITY_LIBRARY_WIRE = 6;
export const ACTIVITY_MAX_EVENTS = 256;
export const ACTIVITY_MAX_AGE_MS = 86_400_000;
export const ACTIVITY_RETRY_DELAYS_MS = [
  0, 60_000, 300_000, 1_800_000, 7_200_000, 43_200_000,
] as const;
export const ACTIVITY_PLAYING_INTERVAL_MS = 30_000;

const STORAGE_KEY = 'den.addon-activity.v1';
const AUTHORITY = /^addon:[0-9a-f]{32}$/;
const IMDB_ID = /^tt\d+$/;
const MAX_RECENT_IDS = 512;

export type ActivityScope = 'player' | 'library';
export type ActivityKind = 'play' | 'progress' | 'watched' | 'unwatched' | 'save' | 'remove';
export type ProgressState = 'playing' | 'paused' | 'stopped';

export interface ScopeConsent {
  enabled: boolean;
  generation: number;
  enabledAt: number;
}

export interface AddonActivityConsent {
  addon: string;
  player: ScopeConsent;
  library: ScopeConsent;
}

export interface ActivityLocator {
  type: string;
  contentId: string;
  videoId?: string;
}

export interface ActivityEvent {
  v: 1;
  eventId: string;
  profileId: string;
  addon: string;
  kind: ActivityKind;
  occurredAt: number;
  content: ContentIdentity;
  video?: VideoIdentity;
  locator: ActivityLocator;
  state?: ProgressState;
  positionMillis?: number;
  durationMillis?: number;
  consentGeneration: number;
  policyAllowed?: boolean;
}

export interface ActivityCapabilities {
  v: number;
  addonActivity: number;
  minimumClientVersion: number;
  minimumLibraryWire: number;
}

export interface ActivitySettingsResponse {
  v: number;
  profileId: string;
  settings: AddonActivityConsent[];
}

export interface ActivityMutateResponse {
  v: number;
  profileId: string;
  addon: string;
  player: ScopeConsent;
  library: ScopeConsent;
}

export type UploadOutcome =
  | { kind: 'accepted' }
  | { kind: 'settled'; reason: string }
  | { kind: 'retryable' }
  | { kind: 'offline' }
  | { kind: 'updateRequired' };

export class ActivityUpdateRequiredError extends Error {
  constructor(message = 'update_required') {
    super(message);
    this.name = 'ActivityUpdateRequiredError';
  }
}

export function activityScopeFor(kind: ActivityKind): ActivityScope {
  return kind === 'play' || kind === 'progress' ? 'player' : 'library';
}

export function consentFor(setting: AddonActivityConsent, scope: ActivityScope): ScopeConsent {
  return scope === 'player' ? setting.player : setting.library;
}

export function validAuthority(addon: string): boolean {
  return AUTHORITY.test(addon);
}

/** Whether `identity` is a persistent profile eligible for addon activity sharing (never Visitor/public). */
export function isPersistentActivityProfile(identity: ProfileIdentity): boolean {
  return identity.kind !== 'visitor' && identity.kind !== 'public' && identity.libraryKey !== null;
}

/** Hearth projection role for `ProjectionContext.role`. */
export function projectionRole(
  identity: ProfileIdentity,
  kid: boolean,
): NonNullable<ProjectionContext['role']> {
  if (identity.kind === 'visitor' || identity.kind === 'public') return 'visitor';
  return kid ? 'kid' : 'owner';
}

/** Which activity scopes (`player`, `library`) an addon manifest explicitly declares. */
export function declaredActivityScopes(addon: ReadAddon): { player: boolean; library: boolean } {
  let player = false;
  let library = false;
  for (const resource of addon.resources) {
    if (resource.name === 'player') player = true;
    if (resource.name === 'library') library = true;
  }
  return { player, library };
}

/** Whether `addon` declares `scope` matching `type` and `idPrefixes` against `locatorId`. */
export function supportsActivity(
  addon: ReadAddon,
  scope: ActivityScope,
  type: string,
  locatorId: string,
): boolean {
  if (!type || !locatorId) return false;
  for (const resource of addon.resources) {
    if (resource.name !== scope) continue;
    if (resource.types.length > 0 && !resource.types.includes(type)) continue;
    if (
      resource.idPrefixes.length > 0 &&
      !resource.idPrefixes.some((prefix) => locatorId.startsWith(prefix))
    )
      continue;
    return true;
  }
  return false;
}

export interface ResolvedActivityTarget {
  content: ContentIdentity;
  video?: VideoIdentity;
  locator: ActivityLocator;
}

/** Build a neutral target for a generic Stremio addon item/video (keeping opaque IDs unmodified). */
export function addonActivityTarget(
  content: ContentIdentity,
  video?: VideoIdentity,
): ResolvedActivityTarget | null {
  if (!validAddonIdentity(content)) return null;
  if (video) {
    if (
      video.content.namespace !== content.namespace ||
      video.content.type !== content.type ||
      video.content.id !== content.id ||
      !video.id
    )
      return null;
    return {
      content,
      video,
      locator: { type: content.type, contentId: content.id, videoId: video.id },
    };
  }
  return {
    content,
    locator: { type: content.type, contentId: content.id },
  };
}

/** Build a neutral target for a TMDB movie or TV series/episode using an unambiguous IMDb ID. */
export function tmdbActivityTarget(input: {
  mediaType: 'movie' | 'tv';
  tmdbId: number;
  imdbId: string | null | undefined;
  withVideo?: boolean;
  season?: number;
  episode?: number;
}): ResolvedActivityTarget | null {
  const { mediaType, tmdbId, imdbId, withVideo, season, episode } = input;
  if (!Number.isSafeInteger(tmdbId) || tmdbId <= 0) return null;
  if (!imdbId || !IMDB_ID.test(imdbId)) return null;
  const content: ContentIdentity = { namespace: 'tmdb', type: mediaType, id: String(tmdbId) };
  if (mediaType === 'movie') {
    if (withVideo) {
      return {
        content,
        video: { content, id: 'movie' },
        locator: { type: 'movie', contentId: imdbId, videoId: imdbId },
      };
    }
    return {
      content,
      locator: { type: 'movie', contentId: imdbId },
    };
  }
  if (season !== undefined && episode !== undefined) {
    if (!Number.isInteger(season) || season < 0 || !Number.isInteger(episode) || episode < 0)
      return null;
    return {
      content,
      video: { content, id: `episode:${season}:${episode}` },
      locator: { type: 'series', contentId: imdbId, videoId: `${imdbId}:${season}:${episode}` },
    };
  }
  return {
    content,
    locator: { type: 'series', contentId: imdbId },
  };
}

export interface ActivityTransport {
  listSettings(profileId: string, signal?: AbortSignal): Promise<ActivitySettingsResponse>;
  setConsent(
    profileId: string,
    addon: string,
    scope: ActivityScope,
    enabled: boolean,
    signal?: AbortSignal,
  ): Promise<ActivityMutateResponse>;
  upload(event: ActivityEvent, signal?: AbortSignal): Promise<UploadOutcome>;
}

/** Hearth HTTP client for `/den/:config/activity/{capabilities,settings,events}` via Edge overlay. */
export class HearthActivityClient implements ActivityTransport {
  constructor(
    readonly base: string,
    private readonly context: () => ProjectionContext,
    private readonly fetchImpl: typeof fetch = relayFetch,
  ) {}

  async capabilities(signal?: AbortSignal): Promise<ActivityCapabilities> {
    const ctx = this.context();
    const response = await this.fetchImpl(`${this.base}/capabilities`, {
      method: 'GET',
      headers: this.#headers(ctx.interfaceLocale, false),
      cache: 'no-store',
      signal: this.#signal(signal),
    });
    if (response.status === 426) throw new ActivityUpdateRequiredError();
    const body = (await response.json().catch(() => null)) as ActivityCapabilities | null;
    if (!response.ok || !body) throw new Error(`activity_capabilities_${response.status}`);
    return body;
  }

  async listSettings(profileId: string, signal?: AbortSignal): Promise<ActivitySettingsResponse> {
    return this.#post<ActivitySettingsResponse>('settings', { profileId }, signal);
  }

  async setConsent(
    profileId: string,
    addon: string,
    scope: ActivityScope,
    enabled: boolean,
    signal?: AbortSignal,
  ): Promise<ActivityMutateResponse> {
    return this.#post<ActivityMutateResponse>(
      'settings',
      { profileId, addon, scope, enabled },
      signal,
    );
  }

  async upload(event: ActivityEvent, signal?: AbortSignal): Promise<UploadOutcome> {
    const ctx = this.context();
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.base}/events`, {
        method: 'POST',
        headers: this.#headers(ctx.interfaceLocale, true),
        body: JSON.stringify({ projectionContext: ctx, request: event }),
        cache: 'no-store',
        signal: this.#signal(signal),
      });
    } catch {
      return { kind: 'retryable' };
    }
    if (response.status === 426) return { kind: 'updateRequired' };
    if (response.status === 408 || response.status === 429 || response.status >= 500)
      return { kind: 'retryable' };
    if (response.status >= 200 && response.status < 300) {
      const body = (await response.json().catch(() => null)) as {
        status?: string;
        reason?: string;
      } | null;
      if (body?.status === 'settled') return { kind: 'settled', reason: body.reason ?? 'settled' };
      return { kind: 'accepted' };
    }
    return { kind: 'settled', reason: `http_${response.status}` };
  }

  async #post<T>(
    operation: 'settings',
    request: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<T> {
    const ctx = this.context();
    const response = await this.fetchImpl(`${this.base}/${operation}`, {
      method: 'POST',
      headers: this.#headers(ctx.interfaceLocale, true),
      body: JSON.stringify({ projectionContext: ctx, request }),
      cache: 'no-store',
      signal: this.#signal(signal),
    });
    if (response.status === 426) throw new ActivityUpdateRequiredError();
    const body = (await response.json().catch(() => null)) as T | { error?: string } | null;
    if (!response.ok || !body) {
      const code = body && typeof body === 'object' && 'error' in body ? body.error : undefined;
      throw new Error(code || `activity_${operation}_${response.status}`);
    }
    return body as T;
  }

  #headers(locale: string, json: boolean): Record<string, string> {
    return {
      accept: 'application/json',
      ...(json ? { 'content-type': 'application/json' } : {}),
      'x-den-addon-activity': String(ADDON_ACTIVITY_VERSION),
      'x-den-client': 'web',
      'x-den-client-version': String(ADDON_ACTIVITY_CLIENT_VERSION),
      'x-den-library-wire': String(ADDON_ACTIVITY_LIBRARY_WIRE),
      'x-den-interface-locale': locale,
    };
  }

  #signal(signal?: AbortSignal): AbortSignal {
    const timeout = AbortSignal.timeout(15_000);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
  }
}

interface QueuedEvent {
  event: ActivityEvent;
  attempts: number;
  nextAttemptAt: number;
}

interface StoredState {
  consents: Record<string, Record<string, AddonActivityConsent>>;
  queues: Record<string, QueuedEvent[]>;
}

type StoragePort = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function defaultStorage(): StoragePort | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

function defaultOnline(): boolean {
  try {
    return globalThis.navigator?.onLine !== false;
  } catch {
    return true;
  }
}

function safeMillis(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.min(Math.round(value), Number.MAX_SAFE_INTEGER);
}

function queueKey(profileId: string, addon: string): string {
  return `${profileId}\0${addon}`;
}

export interface CaptureInput {
  eventId: string;
  profileId: string;
  kind: ActivityKind;
  occurredAt?: number;
  target: ResolvedActivityTarget;
  state?: ProgressState;
  positionMillis?: number;
  durationMillis?: number;
  policyAllowed?: boolean;
  /** Single-producer guard: only locally originated actions (`origin !== false`) may emit. */
  origin?: boolean;
}

/**
 * Client-side addon activity consent cache, event capture, and offline FIFO delivery queue (`activity-events-v1`).
 * Local playback and library writes never wait on or fail because of activity delivery.
 */
export class AddonActivityService {
  #consents = new Map<string, Map<string, AddonActivityConsent>>();
  #queues = new Map<string, QueuedEvent[]>();
  #addons: ReadAddon[] = [];
  #addonsLoaded = false;
  #transport: ActivityTransport | null = null;
  #activeProfileId: string | null | undefined = undefined;
  #draining = new Set<string>();
  #timers = new Map<string, ReturnType<typeof setTimeout>>();
  #recentEventIds: string[] = [];
  #recentSet = new Set<string>();
  #updateRequired = false;
  #listeners = new Set<() => void>();
  readonly #storage: StoragePort | undefined;
  readonly #now: () => number;
  readonly #isOnline: () => boolean;

  constructor(
    options: {
      storage?: StoragePort | undefined;
      now?: () => number;
      isOnline?: () => boolean;
      transport?: ActivityTransport | null;
    } = {},
  ) {
    this.#storage = 'storage' in options ? options.storage : defaultStorage();
    this.#now = options.now ?? Date.now;
    this.#isOnline = options.isOnline ?? defaultOnline;
    this.#transport = options.transport ?? null;
    this.#load();
  }

  get updateRequired(): boolean {
    return this.#updateRequired;
  }

  get addons(): readonly ReadAddon[] {
    return this.#addons;
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #notify(): void {
    for (const listener of this.#listeners) listener();
  }

  configure(
    transport: ActivityTransport | null,
    activeProfileId: string | null | undefined = this.#activeProfileId,
    addons?: readonly ReadAddon[],
  ): void {
    this.#transport = transport;
    this.#activeProfileId = activeProfileId;
    if (addons) {
      this.#addons = [...addons];
      this.#addonsLoaded = true;
    }
    this.#clearInactiveTimers();
    if (transport && !this.#updateRequired) this.drainAll();
  }

  /** Scope draining to one active persistent profile, or `null` (Visitor/public) to suspend all draining. */
  setActiveProfile(profileId: string | null): void {
    this.#activeProfileId = profileId;
    this.#clearInactiveTimers();
    if (profileId && this.#transport && !this.#updateRequired) {
      this.drainProfile(profileId);
    }
  }

  setAddons(addons: readonly ReadAddon[]): void {
    this.#addons = [...addons];
    this.#addonsLoaded = true;
    this.#notify();
  }

  consentsFor(profileId: string): AddonActivityConsent[] {
    const byAddon = this.#consents.get(profileId);
    if (!byAddon) return [];
    return [...byAddon.values()].sort((a, b) => a.addon.localeCompare(b.addon));
  }

  hasEnabledAddon(profileId: string, scope: ActivityScope): boolean {
    if (!profileId || profileId === 'visitor' || this.#updateRequired) return false;
    const byAddon = this.#consents.get(profileId);
    if (!byAddon) return false;
    for (const setting of byAddon.values()) {
      const scoped = consentFor(setting, scope);
      if (scoped.enabled && scoped.generation > 0) return true;
    }
    return false;
  }

  /** Replace cached consents for `profileId` from Hearth and prune ineligible queued events immediately. */
  applySettings(profileId: string, settings: readonly AddonActivityConsent[]): void {
    if (!profileId || profileId === 'visitor') return;
    const next = new Map<string, AddonActivityConsent>();
    for (const item of settings) {
      if (!validAuthority(item.addon)) continue;
      next.set(item.addon, {
        addon: item.addon,
        player: { ...item.player },
        library: { ...item.library },
      });
    }
    this.#consents.set(profileId, next);
    this.#pruneProfileQueues(profileId);
    this.#save();
    this.#notify();
    this.drainProfile(profileId);
  }

  /** Apply a single scope consent update returned by Hearth, preserving the other scope's generation and queue. */
  applyConsentUpdate(profileId: string, updated: AddonActivityConsent): void {
    if (!profileId || profileId === 'visitor' || !validAuthority(updated.addon)) return;
    let byAddon = this.#consents.get(profileId);
    if (!byAddon) {
      byAddon = new Map();
      this.#consents.set(profileId, byAddon);
    }
    byAddon.set(updated.addon, {
      addon: updated.addon,
      player: { ...updated.player },
      library: { ...updated.library },
    });
    this.#pruneQueue(queueKey(profileId, updated.addon));
    this.#save();
    this.#notify();
    this.#scheduleDrain(queueKey(profileId, updated.addon));
  }

  async refreshSettings(
    profileId: string,
    signal?: AbortSignal,
    transportOverride?: ActivityTransport,
  ): Promise<AddonActivityConsent[] | null> {
    const transport = transportOverride ?? this.#transport;
    if (!transport || !profileId || profileId === 'visitor' || this.#updateRequired) return null;
    try {
      const response = await transport.listSettings(profileId, signal);
      this.applySettings(profileId, response.settings);
      return this.consentsFor(profileId);
    } catch (error) {
      if (error instanceof ActivityUpdateRequiredError) {
        this.#latchUpdateRequired();
      }
      return null;
    }
  }

  async setConsent(
    profileId: string,
    addon: string,
    scope: ActivityScope,
    enabled: boolean,
    signal?: AbortSignal,
    transportOverride?: ActivityTransport,
  ): Promise<AddonActivityConsent> {
    const transport = transportOverride ?? this.#transport;
    if (!transport) throw new Error('activity_unavailable');
    if (this.#updateRequired) throw new ActivityUpdateRequiredError();
    try {
      const response = await transport.setConsent(profileId, addon, scope, enabled, signal);
      const updated: AddonActivityConsent = {
        addon: response.addon,
        player: response.player,
        library: response.library,
      };
      this.applyConsentUpdate(profileId, updated);
      return updated;
    } catch (error) {
      if (error instanceof ActivityUpdateRequiredError) this.#latchUpdateRequired();
      throw error;
    }
  }

  /** Capture one neutral action, fanning out to every eligible enabled addon for `profileId`. */
  capture(input: CaptureInput): ActivityEvent[] {
    if (this.#updateRequired) return [];
    if (input.origin === false) return [];
    if (!input.profileId || input.profileId === 'visitor') return [];
    if (input.policyAllowed === false) return [];
    if (!input.eventId) return [];

    const byAddon = this.#consents.get(input.profileId);
    if (!byAddon || byAddon.size === 0) return [];

    const scope = activityScopeFor(input.kind);
    const occurredAt = safeMillis(input.occurredAt ?? this.#now());
    const locatorId =
      scope === 'player' ? input.target.locator.videoId : input.target.locator.contentId;
    if (!locatorId) return [];

    // Validate kind-specific required/forbidden fields per activity-events-v1 §2.
    if (scope === 'player' && (!input.target.video || !input.target.locator.videoId)) return [];
    if (input.kind === 'progress' && !input.state) return [];
    if (
      (input.kind === 'save' || input.kind === 'remove') &&
      (input.target.video || input.target.locator.videoId)
    )
      return [];

    const targets = this.#eligibleAddons(
      input.profileId,
      scope,
      input.target.content,
      input.target.locator.type,
      locatorId,
      occurredAt,
    );
    const created: ActivityEvent[] = [];
    for (const { addon, generation } of targets) {
      const dedupKey = `${input.profileId}\0${addon}\0${input.eventId}`;
      if (this.#recentSet.has(dedupKey)) continue;

      const event: ActivityEvent = {
        v: 1,
        eventId: input.eventId,
        profileId: input.profileId,
        addon,
        kind: input.kind,
        occurredAt,
        content: input.target.content,
        ...(input.target.video ? { video: input.target.video } : {}),
        locator: input.target.locator,
        ...(input.kind === 'progress' && input.state ? { state: input.state } : {}),
        ...(scope === 'player'
          ? {
              positionMillis: safeMillis(input.positionMillis ?? 0),
              durationMillis: safeMillis(input.durationMillis ?? 0),
            }
          : {}),
        consentGeneration: generation,
        ...(input.policyAllowed === true ? { policyAllowed: true } : {}),
      };
      this.#rememberEventId(dedupKey);
      this.#enqueue(event);
      created.push(event);
    }
    return created;
  }

  /** Explicit Den completion: stopped progress event + video-specific watched event (never inferred by Hearth). */
  captureCompletion(input: {
    baseEventId: string;
    profileId: string;
    occurredAt?: number;
    target: ResolvedActivityTarget;
    positionMillis: number;
    durationMillis: number;
    policyAllowed?: boolean;
  }): ActivityEvent[] {
    const at = safeMillis(input.occurredAt ?? this.#now());
    const stopped = this.capture({
      eventId: `${input.baseEventId}:stop`,
      profileId: input.profileId,
      kind: 'progress',
      occurredAt: at,
      target: input.target,
      state: 'stopped',
      positionMillis: input.positionMillis,
      durationMillis: input.durationMillis,
      policyAllowed: input.policyAllowed,
    });
    const watched = this.capture({
      eventId: `${input.baseEventId}:watched`,
      profileId: input.profileId,
      kind: 'watched',
      occurredAt: at,
      target: input.target,
      policyAllowed: input.policyAllowed,
    });
    return [...stopped, ...watched];
  }

  /** Split a multi-video user action (e.g. Mark Season Seen) into stable ordered single-video events. */
  captureVideos(input: {
    mutationId: string;
    profileId: string;
    kind: 'watched' | 'unwatched';
    occurredAt?: number;
    targets: readonly ResolvedActivityTarget[];
    policyAllowed?: boolean;
  }): ActivityEvent[] {
    const at = safeMillis(input.occurredAt ?? this.#now());
    const created: ActivityEvent[] = [];
    for (let index = 0; index < input.targets.length; index++) {
      const target = input.targets[index]!;
      created.push(
        ...this.capture({
          eventId: `${input.mutationId}:${index}:${input.kind}`,
          profileId: input.profileId,
          kind: input.kind,
          occurredAt: at,
          target,
          policyAllowed: input.policyAllowed,
        }),
      );
    }
    return created;
  }

  /** Manually enqueue a pre-built event (useful for conformance tests against spec vectors). */
  enqueueForTest(event: ActivityEvent, origin = true): boolean {
    if (!origin || this.#updateRequired) return false;
    if (!this.#isEligible(event)) return false;
    const dedupKey = `${event.profileId}\0${event.addon}\0${event.eventId}`;
    if (this.#recentSet.has(dedupKey)) return false;
    this.#rememberEventId(dedupKey);
    this.#enqueue(event);
    return true;
  }

  pendingCount(profileId?: string, addon?: string): number {
    if (profileId && addon) return this.#queues.get(queueKey(profileId, addon))?.length ?? 0;
    let total = 0;
    for (const [key, list] of this.#queues) {
      if (profileId && !key.startsWith(`${profileId}\0`)) continue;
      total += list.length;
    }
    return total;
  }

  connectivityRestored(): void {
    if (!this.#updateRequired && this.#isOnline()) this.drainAll();
  }

  drainProfile(profileId: string): void {
    for (const key of this.#queues.keys()) {
      if (key.startsWith(`${profileId}\0`)) this.#scheduleDrain(key);
    }
  }

  drainAll(): void {
    for (const key of this.#queues.keys()) this.#scheduleDrain(key);
  }

  /** Drain one queue sequentially until empty, offline, updateRequired, or waiting on retry delay. */
  async drainQueue(profileId: string, addon: string): Promise<void> {
    await this.#drain(queueKey(profileId, addon));
  }

  purgeProfile(profileId: string): void {
    this.#consents.delete(profileId);
    for (const key of [...this.#queues.keys()]) {
      if (!key.startsWith(`${profileId}\0`)) continue;
      this.#clearTimer(key);
      this.#queues.delete(key);
    }
    this.#save();
    this.#notify();
  }

  purgeProfiles(liveProfileIds: Iterable<string>): void {
    const live = new Set(liveProfileIds);
    let changed = false;
    for (const profileId of [...this.#consents.keys()]) {
      if (!live.has(profileId)) {
        this.#consents.delete(profileId);
        changed = true;
      }
    }
    for (const key of [...this.#queues.keys()]) {
      const profileId = key.split('\0', 1)[0] ?? '';
      if (!live.has(profileId)) {
        this.#clearTimer(key);
        this.#queues.delete(key);
        changed = true;
      }
    }
    if (changed) {
      this.#save();
      this.#notify();
    }
  }

  purgeAll(): void {
    for (const key of [...this.#timers.keys()]) this.#clearTimer(key);
    this.#consents.clear();
    this.#queues.clear();
    this.#recentEventIds = [];
    this.#recentSet.clear();
    try {
      this.#storage?.removeItem(STORAGE_KEY);
    } catch {
      // Ignore storage errors.
    }
    this.#notify();
  }

  close(): void {
    for (const key of [...this.#timers.keys()]) this.#clearTimer(key);
  }

  #eligibleAddons(
    profileId: string,
    scope: ActivityScope,
    content: ContentIdentity,
    locatorType: string,
    locatorId: string,
    occurredAt: number,
  ): Array<{ addon: string; generation: number }> {
    const byAddon = this.#consents.get(profileId);
    if (!byAddon) return [];

    // Generic addon content targets ONLY its owning addon; TMDB targets every enabled addon whose manifest matches.
    const ownerOnly = validAuthority(content.namespace) ? content.namespace : null;
    const out: Array<{ addon: string; generation: number }> = [];
    for (const setting of byAddon.values()) {
      if (ownerOnly && setting.addon !== ownerOnly) continue;
      const scoped = consentFor(setting, scope);
      if (!scoped.enabled || scoped.generation <= 0 || occurredAt < scoped.enabledAt) continue;
      const manifest = this.#addons.find((candidate) => candidate.authority === setting.addon);
      if (manifest && !supportsActivity(manifest, scope, locatorType, locatorId)) continue;
      // When addons list has been loaded, require the addon to still be installed and declare matching capability.
      if (this.#addonsLoaded && !manifest) continue;
      out.push({ addon: setting.addon, generation: scoped.generation });
    }
    out.sort((a, b) => a.addon.localeCompare(b.addon));
    return out;
  }

  #isEligible(event: ActivityEvent): boolean {
    if (!event.profileId || event.profileId === 'visitor') return false;
    if (event.policyAllowed === false) return false;
    if (!validAuthority(event.addon)) return false;
    if (this.#now() - event.occurredAt > ACTIVITY_MAX_AGE_MS) return false;
    const setting = this.#consents.get(event.profileId)?.get(event.addon);
    if (!setting) return false;
    const scoped = consentFor(setting, activityScopeFor(event.kind));
    return (
      scoped.enabled &&
      scoped.generation > 0 &&
      event.consentGeneration === scoped.generation &&
      event.occurredAt >= scoped.enabledAt
    );
  }

  #enqueue(event: ActivityEvent): void {
    const key = queueKey(event.profileId, event.addon);
    let queue = this.#queues.get(key);
    if (!queue) {
      queue = [];
      this.#queues.set(key, queue);
    }
    if (queue.length >= ACTIVITY_MAX_EVENTS) {
      // Drop the oldest non-running event on overflow (`dropped:buffer_full`).
      const dropIndex = this.#draining.has(key) && queue.length > 1 ? 1 : 0;
      queue.splice(dropIndex, 1);
    }
    queue.push({ event, attempts: 0, nextAttemptAt: this.#now() });
    this.#save();
    this.#scheduleDrain(key);
  }

  #pruneProfileQueues(profileId: string): void {
    for (const key of [...this.#queues.keys()]) {
      if (key.startsWith(`${profileId}\0`)) this.#pruneQueue(key);
    }
  }

  #pruneQueue(key: string): void {
    const queue = this.#queues.get(key);
    if (!queue) return;
    const kept = queue.filter((item) => this.#isEligible(item.event));
    if (kept.length === 0) {
      this.#clearTimer(key);
      this.#queues.delete(key);
    } else if (kept.length !== queue.length) {
      this.#queues.set(key, kept);
    }
  }

  #canDrainKey(key: string): boolean {
    if (this.#activeProfileId === null) return false;
    if (this.#activeProfileId !== undefined && !key.startsWith(`${this.#activeProfileId}\0`))
      return false;
    return true;
  }

  #clearInactiveTimers(): void {
    for (const key of [...this.#timers.keys()]) {
      if (!this.#canDrainKey(key)) this.#clearTimer(key);
    }
  }

  #scheduleDrain(key: string): void {
    if (
      this.#updateRequired ||
      !this.#transport ||
      this.#draining.has(key) ||
      !this.#canDrainKey(key)
    )
      return;
    const queue = this.#queues.get(key);
    if (!queue || queue.length === 0) return;
    if (!this.#isOnline()) return;
    const delay = Math.max(0, queue[0]!.nextAttemptAt - this.#now());
    this.#clearTimer(key);
    if (delay === 0) {
      void this.#drain(key);
    } else {
      const timer = setTimeout(() => {
        this.#timers.delete(key);
        void this.#drain(key);
      }, delay);
      this.#timers.set(key, timer);
    }
  }

  async #drain(key: string): Promise<void> {
    if (
      this.#draining.has(key) ||
      this.#updateRequired ||
      !this.#transport ||
      !this.#canDrainKey(key)
    )
      return;
    this.#draining.add(key);
    this.#clearTimer(key);
    try {
      while (!this.#updateRequired && this.#transport && this.#canDrainKey(key)) {
        const queue = this.#queues.get(key);
        if (!queue || queue.length === 0) {
          this.#queues.delete(key);
          this.#save();
          return;
        }
        const head = queue[0]!;
        if (!this.#isEligible(head.event)) {
          queue.shift();
          this.#save();
          continue;
        }
        if (!this.#isOnline()) return;
        const now = this.#now();
        if (head.nextAttemptAt > now) {
          const wait = head.nextAttemptAt - now;
          const timer = setTimeout(() => {
            this.#timers.delete(key);
            void this.#drain(key);
          }, wait);
          this.#timers.set(key, timer);
          return;
        }
        const outcome = await this.#transport.upload(head.event);
        const currentQueue = this.#queues.get(key);
        if (!currentQueue || currentQueue[0] !== head) {
          this.#save();
          continue;
        }
        if (outcome.kind === 'updateRequired') {
          this.#latchUpdateRequired();
          return;
        }
        if (outcome.kind === 'offline') {
          // Offline detection does not consume an attempt.
          return;
        }
        if (outcome.kind === 'accepted' || outcome.kind === 'settled') {
          currentQueue.shift();
          if (currentQueue.length === 0) this.#queues.delete(key);
          this.#save();
          continue;
        }
        // Retryable failure: consume attempt and apply spec backoff up to 6 attempts / 24h expiry.
        head.attempts += 1;
        if (head.attempts >= ACTIVITY_RETRY_DELAYS_MS.length) {
          currentQueue.shift();
          if (currentQueue.length === 0) this.#queues.delete(key);
          this.#save();
          continue;
        }
        const nextDelay = ACTIVITY_RETRY_DELAYS_MS[head.attempts]!;
        const nextAt = this.#now() + nextDelay;
        if (nextAt - head.event.occurredAt > ACTIVITY_MAX_AGE_MS) {
          currentQueue.shift();
          if (currentQueue.length === 0) this.#queues.delete(key);
          this.#save();
          continue;
        }
        head.nextAttemptAt = nextAt;
        this.#save();
        if (nextDelay > 0) {
          const timer = setTimeout(() => {
            this.#timers.delete(key);
            void this.#drain(key);
          }, nextDelay);
          this.#timers.set(key, timer);
          return;
        }
      }
    } finally {
      this.#draining.delete(key);
    }
  }

  #latchUpdateRequired(): void {
    if (this.#updateRequired) return;
    this.#updateRequired = true;
    for (const key of [...this.#timers.keys()]) this.#clearTimer(key);
    this.#notify();
  }

  #clearTimer(key: string): void {
    const existing = this.#timers.get(key);
    if (existing !== undefined) {
      clearTimeout(existing);
      this.#timers.delete(key);
    }
  }

  #rememberEventId(dedupKey: string): void {
    this.#recentSet.add(dedupKey);
    this.#recentEventIds.push(dedupKey);
    while (this.#recentEventIds.length > MAX_RECENT_IDS) {
      const oldest = this.#recentEventIds.shift();
      if (oldest) this.#recentSet.delete(oldest);
    }
  }

  #load(): void {
    if (!this.#storage) return;
    try {
      const raw = this.#storage.getItem(STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Partial<StoredState> | null;
      if (!parsed || typeof parsed !== 'object') return;
      if (parsed.consents && typeof parsed.consents === 'object') {
        for (const [profileId, map] of Object.entries(parsed.consents)) {
          if (!profileId || profileId === 'visitor' || !map || typeof map !== 'object') continue;
          const byAddon = new Map<string, AddonActivityConsent>();
          for (const [addon, consent] of Object.entries(map)) {
            if (!validAuthority(addon) || !consent || typeof consent !== 'object') continue;
            if (!consent.player || !consent.library) continue;
            byAddon.set(addon, {
              addon,
              player: {
                enabled: !!consent.player.enabled,
                generation: Number(consent.player.generation) || 0,
                enabledAt: Number(consent.player.enabledAt) || 0,
              },
              library: {
                enabled: !!consent.library.enabled,
                generation: Number(consent.library.generation) || 0,
                enabledAt: Number(consent.library.enabledAt) || 0,
              },
            });
          }
          if (byAddon.size > 0) this.#consents.set(profileId, byAddon);
        }
      }
      if (parsed.queues && typeof parsed.queues === 'object') {
        const now = this.#now();
        for (const [key, items] of Object.entries(parsed.queues)) {
          if (!Array.isArray(items)) continue;
          const valid = items
            .filter(
              (item): item is QueuedEvent =>
                !!item &&
                typeof item === 'object' &&
                !!item.event &&
                typeof item.event.eventId === 'string' &&
                this.#isEligible(item.event) &&
                now - item.event.occurredAt <= ACTIVITY_MAX_AGE_MS,
            )
            .slice(-ACTIVITY_MAX_EVENTS);
          if (valid.length > 0) this.#queues.set(key, valid);
        }
      }
    } catch {
      // Malformed storage never blocks startup.
    }
  }

  #save(): void {
    if (!this.#storage) return;
    try {
      const consents: Record<string, Record<string, AddonActivityConsent>> = {};
      for (const [profileId, byAddon] of this.#consents) {
        if (byAddon.size > 0) consents[profileId] = Object.fromEntries(byAddon);
      }
      const queues: Record<string, QueuedEvent[]> = {};
      for (const [key, items] of this.#queues) {
        if (items.length > 0) queues[key] = items;
      }
      this.#storage.setItem(STORAGE_KEY, JSON.stringify({ consents, queues }));
    } catch {
      // Quota or private-mode failures never disrupt playback or library writes.
    }
  }
}

export function makeActivityId(): string {
  try {
    if (typeof crypto?.randomUUID === 'function') return crypto.randomUUID();
  } catch {
    // Fallback below.
  }
  return `act-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Owns one active playback viewing session's addon activity sequence (`play` -> `progress` -> `completion`/`end`).
 * Pinned to the profile active at start so a profile switch ends ownership without leaking to the next profile.
 */
export class AddonPlaybackActivitySession {
  readonly sessionId: string;
  #sequence = 0;
  #started = false;
  #ended = false;
  #completed = false;
  #lastPlayingAt: number | null = null;
  readonly #now: () => number;

  constructor(
    private readonly service: AddonActivityService,
    readonly profileId: string,
    readonly target: ResolvedActivityTarget,
    options: {
      sessionId?: string;
      policyAllowed?: () => boolean;
      now?: () => number;
    } = {},
  ) {
    this.sessionId = options.sessionId ?? makeActivityId();
    this.#policyAllowed = options.policyAllowed ?? (() => true);
    this.#now = options.now ?? Date.now;
  }

  readonly #policyAllowed: () => boolean;

  emitPlay(positionSeconds: number, durationSeconds: number): void {
    if (this.#ended || !this.#policyAllowed()) return;
    const at = this.#now();
    this.#sequence += 1;
    const kind: ActivityKind = this.#started ? 'progress' : 'play';
    this.#started = true;
    this.#lastPlayingAt = at;
    this.service.capture({
      eventId: `${this.sessionId}:${this.#sequence}:${kind === 'play' ? 'play' : 'progress:playing'}`,
      profileId: this.profileId,
      kind,
      occurredAt: at,
      target: this.target,
      ...(kind === 'progress' ? { state: 'playing' as const } : {}),
      positionMillis: safeMillis(positionSeconds * 1000),
      durationMillis: safeMillis(durationSeconds * 1000),
      policyAllowed: true,
    });
  }

  emitProgress(
    state: ProgressState,
    positionSeconds: number,
    durationSeconds: number,
    force = false,
  ): void {
    if (this.#ended || !this.#policyAllowed()) return;
    if (!this.#started) {
      if (state === 'playing') {
        this.emitPlay(positionSeconds, durationSeconds);
      }
      return;
    }
    const at = this.#now();
    if (
      state === 'playing' &&
      !force &&
      this.#lastPlayingAt !== null &&
      at - this.#lastPlayingAt < ACTIVITY_PLAYING_INTERVAL_MS
    ) {
      return;
    }
    this.#sequence += 1;
    this.#lastPlayingAt = state === 'playing' ? at : null;
    this.service.capture({
      eventId: `${this.sessionId}:${this.#sequence}:progress:${state}`,
      profileId: this.profileId,
      kind: 'progress',
      occurredAt: at,
      target: this.target,
      state,
      positionMillis: safeMillis(positionSeconds * 1000),
      durationMillis: safeMillis(durationSeconds * 1000),
      policyAllowed: true,
    });
  }

  emitCompletion(positionSeconds: number, durationSeconds: number): void {
    if (this.#ended || this.#completed || !this.#policyAllowed()) return;
    this.#completed = true;
    this.#ended = true;
    this.#started = true;
    this.#sequence += 1;
    this.service.captureCompletion({
      baseEventId: `${this.sessionId}:${this.#sequence}`,
      profileId: this.profileId,
      occurredAt: this.#now(),
      target: this.target,
      positionMillis: safeMillis(positionSeconds * 1000),
      durationMillis: safeMillis(durationSeconds * 1000),
      policyAllowed: true,
    });
  }

  end(positionSeconds: number, durationSeconds: number): void {
    if (this.#ended) return;
    this.#ended = true;
    if (!this.#started || !this.#policyAllowed()) return;
    this.#sequence += 1;
    this.service.capture({
      eventId: `${this.sessionId}:${this.#sequence}:progress:stopped`,
      profileId: this.profileId,
      kind: 'progress',
      occurredAt: this.#now(),
      target: this.target,
      state: 'stopped',
      positionMillis: safeMillis(positionSeconds * 1000),
      durationMillis: safeMillis(durationSeconds * 1000),
      policyAllowed: true,
    });
  }
}
