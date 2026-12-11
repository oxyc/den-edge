import type { ContentReader } from './contentAuthority';
import type { LibraryLog } from './log';
import { readPlugins } from './prefs';
import { relayFetch } from './relayFetch';
import { fetchRoutes, type Routes } from './routes';
import { DEN, DEN_IDS, findAddon, SCOUT, type Addon } from './scout';
import type { SourceAnswer } from './sourceAnswer';
import { syncPolicy } from './syncCore';
import { fetchSourceList, type TitleSource } from './titleSources';

type SourceReply = Awaited<ReturnType<typeof fetchSourceList>>['reply'];

export type DownloadContent = Pick<ContentReader, 'identifiers' | 'season'>;

export interface SourceLookupTitle {
  mediaType: 'movie' | 'tv';
  mediaId: number;
  imdbId?: string;
  season?: number;
  episode?: number;
  title: string;
  originalLanguage?: string;
}

export interface SourceOutcome {
  result:
    | 'live'
    | 'partial'
    | 'stale_held'
    | 'degraded'
    | 'confirmed_empty'
    | 'failed_retryable'
    | 'no_imdb';
  scope: 'source' | 'service' | null;
  list: 'new' | 'retained' | 'none';
  caveat: {
    stale_since: number | null;
    missing: number;
    late: number;
    failed_addons: number;
  } | null;
  may_mark_unavailable: boolean;
  actions: readonly string[];
}

export interface DownloadSourceSnapshot {
  sources: TitleSource[] | null;
  answer?: SourceAnswer;
  fresh?: 'rebuilt' | 'limited';
  outcome?: SourceOutcome;
  retryAfterMs?: number;
  failure?: 'not-configured' | 'unmatched' | 'unreachable';
}

export interface SourceLookupPort {
  sourcesForTitle(
    title: SourceLookupTitle,
    refresh?: boolean,
    fresh?: boolean,
    early?: boolean,
    signal?: AbortSignal,
  ): Promise<DownloadSourceSnapshot>;
}

interface Providers {
  scout: Addon | null;
  routes: Routes;
}

interface SourceCacheEntry {
  expiresAt: number;
  snapshot: DownloadSourceSnapshot;
}

interface PendingSourceLookup {
  active: number;
  plain?: Promise<DownloadSourceSnapshot>;
  publishedFreshGeneration: number;
}

const SOURCE_SNAPSHOT_MS = 60_000;
const SOURCE_SNAPSHOT_LIMIT = 32;

const sourceKey = (title: SourceLookupTitle, early: boolean) =>
  `${title.mediaType}:${title.mediaId}:${title.season ?? -1}:${title.episode ?? -1}:${early ? 'early' : 'full'}`;

export type SourceResolver = (
  title: SourceLookupTitle,
  fresh: boolean,
  early: boolean,
  signal?: AbortSignal,
) => Promise<{
  sources: TitleSource[] | null;
  answer?: SourceAnswer;
  fresh?: 'rebuilt' | 'limited';
  imdb?: 'resolved' | 'missing' | 'lookup_failed';
  reply?: SourceReply;
  retryAfterMs?: number;
  failure?: 'not-configured' | 'unmatched' | 'unreachable';
}>;

/**
 * Worker-side read-only source lookup for `TitleSources` and airing rechecks.
 * Durable downloads live exclusively on Hearth (`hearth-jobs-v1`); this runtime owns zero background scheduling.
 */
export class SourceLookupRuntime implements SourceLookupPort {
  #providers?: Promise<Providers>;
  #providerInput?: string;
  readonly #sourceCache = new Map<string, SourceCacheEntry>();
  readonly #sourcePending = new Map<string, PendingSourceLookup>();
  #sourceGeneration = 0;

  constructor(
    readonly log: LibraryLog,
    readonly content: DownloadContent,
    readonly fetchImpl: typeof fetch = relayFetch,
    private readonly now: () => number = () => Date.now(),
    private readonly resolveOverride?: SourceResolver,
  ) {}

  async sourcesForTitle(
    title: SourceLookupTitle,
    refresh = false,
    fresh = false,
    early = false,
    signal?: AbortSignal,
  ): Promise<DownloadSourceSnapshot> {
    const key = sourceKey(title, early);
    const now = this.now();
    const cached = this.#sourceCache.get(key);
    if (!refresh && !fresh && cached && cached.expiresAt > now) return cached.snapshot;
    let pending = this.#sourcePending.get(key);
    if (!fresh && pending?.plain && !signal) return pending.plain;
    if (!pending) {
      pending = { active: 0, publishedFreshGeneration: 0 };
      this.#sourcePending.set(key, pending);
    }
    const freshGeneration = fresh ? ++this.#sourceGeneration : 0;
    pending.active++;
    const run: Promise<DownloadSourceSnapshot> = (
      this.resolveOverride
        ? this.resolveOverride(title, fresh, early, signal)
        : this.#resolve(title, fresh, early, signal)
    )
      .then(({ sources, answer, fresh: admission, imdb, reply, retryAfterMs, failure }) => {
        signal?.throwIfAborted();
        const prior = early ? (this.#sourceCache.get(key) ?? cached)?.snapshot : undefined;
        const outcome =
          early && imdb
            ? syncPolicy<SourceOutcome>({
                op: 'source_outcome',
                imdb,
                ...(reply ? { replies: [reply] } : {}),
                ...(prior?.sources?.length
                  ? {
                      prior: {
                        count: prior.sources.length,
                        caveat: prior.outcome?.caveat ?? null,
                      },
                    }
                  : {}),
              })
            : undefined;
        const decidedSources =
          outcome?.list === 'retained'
            ? prior?.sources
            : outcome?.list === 'none'
              ? imdb === 'resolved' && !failure
                ? []
                : null
              : sources;
        const snapshot: DownloadSourceSnapshot = {
          sources: decidedSources ?? null,
          ...(answer ? { answer } : {}),
          ...(admission ? { fresh: admission } : {}),
          ...(outcome ? { outcome } : {}),
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          ...(failure ? { failure } : {}),
        };
        if (admission === 'limited') {
          return {
            ...((this.#sourceCache.get(key) ?? cached)?.snapshot ?? snapshot),
            fresh: 'limited' as const,
          };
        }
        if (fresh) {
          if (pending.publishedFreshGeneration > freshGeneration) return snapshot;
          pending.publishedFreshGeneration = freshGeneration;
        } else if (pending.publishedFreshGeneration) {
          return snapshot;
        }
        this.#sourceCache.delete(key);
        const { fresh: _, ...retained } = snapshot;
        this.#sourceCache.set(key, {
          expiresAt: this.now() + SOURCE_SNAPSHOT_MS,
          snapshot: retained,
        });
        while (this.#sourceCache.size > SOURCE_SNAPSHOT_LIMIT) {
          const oldest = this.#sourceCache.keys().next().value;
          if (!oldest) break;
          this.#sourceCache.delete(oldest);
        }
        return snapshot;
      })
      .finally(() => {
        if (!pending) return;
        pending.active--;
        if (pending.plain === run) pending.plain = undefined;
        if (pending.active === 0 && this.#sourcePending.get(key) === pending) {
          this.#sourcePending.delete(key);
        }
      });
    if (!fresh && !signal) pending.plain = run;
    return run;
  }

  async #resolve(
    title: SourceLookupTitle,
    fresh: boolean,
    early: boolean,
    signal?: AbortSignal,
  ): Promise<{
    sources: TitleSource[] | null;
    answer?: SourceAnswer;
    fresh?: 'rebuilt' | 'limited';
    imdb?: 'resolved' | 'missing' | 'lookup_failed';
    reply?: SourceReply;
    retryAfterMs?: number;
    failure?: 'not-configured' | 'unmatched' | 'unreachable';
  }> {
    const { scout, routes } = await this.#getProviders();
    if (!scout) return { sources: null, failure: 'not-configured' };
    const identifier = title.imdbId
      ? null
      : await this.content.identifiers({ type: title.mediaType, id: title.mediaId });
    const imdb =
      title.imdbId ??
      (identifier?.kind === 'found'
        ? identifier.value.imdbId
        : identifier?.kind === 'missing'
          ? null
          : undefined);
    if (imdb === null) return { sources: null, imdb: 'missing', failure: 'unmatched' };
    if (imdb === undefined) return { sources: null, imdb: 'lookup_failed', failure: 'unreachable' };
    const found = await fetchSourceList(
      scout,
      imdb,
      routes,
      title.season,
      title.episode,
      signal,
      this.fetchImpl,
      fresh,
      early,
      false,
      // Readiness and actions only come with source-presentation-v1, which needs a locale; the list shows no display
      // text from it, so the browser's own language is enough.
      globalThis.navigator?.language || 'en',
    );
    return found.sources === null
      ? { ...found, imdb: 'resolved', failure: 'unreachable' }
      : { ...found, imdb: 'resolved' };
  }

  async #getProviders(): Promise<Providers> {
    const plugins = readPlugins(this.log.settings('plugins'));
    const input = JSON.stringify(plugins);
    if (this.#providers && this.#providerInput === input) return this.#providers;
    this.#providerInput = input;
    const request = (async () => {
      const routes = await fetchRoutes(this.fetchImpl);
      const legacy = await findAddon(plugins, routes, SCOUT, this.fetchImpl);
      const den = await findAddon(plugins, routes, { ...DEN, id: DEN_IDS }, this.fetchImpl);
      return { scout: legacy ?? den, routes };
    })();
    this.#providers = request;
    try {
      return await request;
    } catch (error) {
      if (this.#providers === request) this.#providers = undefined;
      throw error;
    }
  }
}
