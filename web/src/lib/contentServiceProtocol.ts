import type { IconicStudio } from './iconicStudios';
import type { MediaType, Title } from './library';
import type { Warning } from './contentWarnings';
import type { PersonDetail, TitleDetail, TitleHero, Episode, FilmCredit } from './detail';
import type { Ratings } from './detailPresentation';
import type { TitleFacts } from './titleFacts';
import type { recommendBody, Slide } from './recommend';
import type {
  FilterCounts,
  FilterItem,
  FilterPerson,
  FilterValue,
  PeopleCounts,
} from './filterRoutes';

/**
 * The read-only content protocol is versioned independently from encrypted library state. Version 5 added the
 * per-query `policy`: a Worker from the earlier build, which would ignore it and answer unrestricted, is refused.
 * Version 6 added the Atlas-owned Kid Home catalogue and its policy-bound rows. Version 7 carries the catalogue's
 * optional affinity references so the page can order every row for the active profile without preloading it.
 * Version 8 carries the active Kid's exact-title approvals with every restricted content query. Version 9 adds
 * the compact billboard projection; an earlier Worker must not silently reject that new critical-path query.
 * Version 10 adds selective title-extras retry and bounded per-lane answers, which must not be sent to or accepted
 * from an older long-lived SharedWorker that only knows the all-lane request. Version 11 adds den-core's
 * new-episode decision (`new.episodes`). Version 12 adds the TMDB title an IMDb id names (`title.by-imdb`).
 */
export const CONTENT_SERVICE_PROTOCOL = 12 as const;
export type ContentServiceProtocol = typeof CONTENT_SERVICE_PROTOCOL;

export const CONTENT_SERVICE_WIRE_LIMITS = {
  titles: 512,
  queryText: 1_024,
  region: 2,
  page: 500,
  filters: 64,
  related: 512,
  importLookups: 10_000,
  cursor: 128,
  /** Series in each list of a `new.episodes` request: a library's whole Watchlist and Seen history. */
  newEpisodeSeries: 10_000,
  airingEpisodes: 128,
} as const;

/** One episode den-atlas dates, as den-core `new_episodes` reads it. */
export interface ContentDatedEpisode {
  season: number;
  episode: number;
  /** A calendar date, `YYYY-MM-DD`. */
  date: string;
  name?: string;
}

/**
 * den-core `new_episodes`' input: the library's facts about the series a viewer might follow, atlas's dates and the
 * viewer's day. Who is followed, which episode is new and what is coming up are den-core's to say.
 */
export interface ContentNewEpisodesRequest {
  /** The viewer's calendar day, `YYYY-MM-DD`. */
  today: string;
  watchlist: number[];
  /** Each series on Continue Watching: its episode, whether the row waits for it, and the progress in it. */
  continuing: Array<{
    series: number;
    season: number;
    episode: number;
    upcoming: boolean;
    fraction: number;
    watched: boolean;
  }>;
  caughtUp: number[];
  seen: number[];
  dismissed: number[];
  airing: Array<{
    series: number;
    previous?: ContentDatedEpisode;
    next?: ContentDatedEpisode;
    upcoming: ContentDatedEpisode[];
    premiere?: { season: number; date: string };
  }>;
}

/** den-core `new_episodes`' answer. */
export interface ContentNewEpisodes {
  /** Every series that might be followed: atlas is asked about these. */
  candidates: number[];
  followed: number[];
  /** Each followed series' episode out within den-core's window, whatever the viewer's standing on it. */
  released: Array<{ series: number; season: number; episode: number }>;
  /** Each followed series' new episode: the row entry that plays, and the release that made it new. */
  new: Array<{
    series: number;
    season: number;
    episode: number;
    released: { season: number; episode: number };
    name: string | null;
  }>;
  comingUp: Array<{
    series: number;
    season: number;
    episode: number;
    date: string;
    premiere: boolean;
  }>;
}

/** Which intended-audience evidence Kid discovery and direct admission accept (den-atlas `kidAudience`). */
export type ContentKidAudience = 'child' | 'child-or-teen';

/**
 * The active profile's content policy, stamped on every query by the page (`PolicedContent`). The Worker never
 * holds a "current" policy: a request carries the policy it was made under, so a profile switch cannot leak one
 * profile's answer, in-flight read or cache entry into another.
 */
export interface ContentPolicy {
  maximumAge: number | null;
  unknownRatings: 'allow' | 'block';
  /** Present for a Kid only: the audience-relevance gate on discovery, recommendations and direct reads. */
  kidAudience?: ContentKidAudience;
  /** The viewer's ISO 3166-1 region, part of atlas' cache identity. */
  region?: string;
  /** Per-title Owner approvals for this Kid, validated from household control state. */
  approvals?: ContentTitleRef[];
}

export type ContentProvider = 'tmdb' | 'ratings' | 'warnings' | 'atlas';
export type ContentProviderKey = 'tmdb' | 'omdb' | 'content-warnings';

export interface ContentTitleRef {
  type: MediaType;
  id: number;
}

export type ContentKidsHomeSource =
  | { kind: 'query'; query: string; minimumScore: number; affinity?: ContentTitleRef[] }
  | { kind: 'franchise'; type: MediaType; id: number }
  | {
      kind: 'filter';
      type: 'movie' | 'tv' | 'all';
      selection: string[];
      affinity?: ContentTitleRef[];
    };

export interface ContentKidsHomeRow {
  id: string;
  title: string;
  heading?: import('./atlasHeading').AtlasHeading;
  group: string;
  source: ContentKidsHomeSource;
}

export interface ContentDiscoverQuery {
  mediaType: MediaType;
  genres?: number[];
  genreJoin?: 'and' | 'or';
  keywords?: number[];
  withoutGenres?: number[];
  originalLanguage?: string;
  originCountry?: string[];
  voteCountGte?: number;
  voteAverageGte?: number;
  releaseDateGte?: string;
  releaseDateLte?: string;
  sortBy?: string;
  watchProviders?: number[];
  watchRegion?: string;
  monetization?: string[];
}

export type ContentCatalogSpec =
  | { kind: 'discover'; query: ContentDiscoverQuery }
  | { kind: 'trending'; media: MediaType; window: 'day' | 'week' }
  | { kind: 'popular'; media: MediaType }
  | { kind: 'top-rated'; media: MediaType }
  | { kind: 'upcoming' }
  | { kind: 'recommendations'; title: ContentTitleRef };

export type ContentAtlasQuery =
  | { operation: 'kids-home' }
  | {
      operation: 'kids-row';
      cursor: string;
      source: ContentKidsHomeSource;
      page: number;
    }
  | {
      operation: 'titles';
      cursor: string;
      type: 'movie' | 'tv' | 'all';
      items: FilterItem[];
      page: number;
    }
  | { operation: 'counts'; type: 'movie' | 'tv' | 'all'; items: FilterItem[] }
  | {
      operation: 'values';
      type: 'movie' | 'tv' | 'all';
      items: FilterItem[];
      valueKind: string;
      query: string;
    }
  | {
      operation: 'people';
      type: 'movie' | 'tv' | 'all';
      items: FilterItem[];
      traits: FilterItem[];
      order?: string;
      page: number;
    }
  | {
      operation: 'people-counts';
      type: 'movie' | 'tv' | 'all';
      items: FilterItem[];
      traits: FilterItem[];
    }
  | {
      operation: 'trait-values';
      type: 'movie' | 'tv' | 'all';
      items: FilterItem[];
      traits: FilterItem[];
      trait: string;
      query: string;
    };

export type ContentAtlasAnswer =
  | { operation: 'kids-home'; rows: ContentKidsHomeRow[] }
  | { operation: 'kids-row'; titles: Title[] }
  | { operation: 'titles'; titles: Title[] }
  | { operation: 'counts'; counts: FilterCounts | null }
  | { operation: 'values'; values: FilterValue[] | null }
  | { operation: 'people'; people: FilterPerson[]; total: number }
  | { operation: 'people-counts'; counts: PeopleCounts | null }
  | { operation: 'trait-values'; values: FilterValue[] | null };

export type ContentRelatedQuery =
  | {
      operation: 'list';
      source: 'similar' | 'neighbours';
      title: ContentTitleRef;
      mixed: boolean;
      limit?: number;
    }
  | { operation: 'suggest'; title: ContentTitleRef; mixed: boolean; limit?: number }
  | { operation: 'cards'; title: ContentTitleRef; skip: number; limit: number }
  | { operation: 'franchise'; title: ContentTitleRef }
  | { operation: 'versions'; title: ContentTitleRef };

export type ContentRelatedAnswer =
  | { operation: 'refs'; refs: ContentTitleRef[] }
  | { operation: 'cards'; refs: ContentTitleRef[]; titles: Title[] }
  | { operation: 'franchise'; id: string; name: string; members: Title[] }
  | { operation: 'versions'; versions: Array<{ title: Title; note?: string }> };

export type ContentImportLookup =
  | { id: string; kind: 'search'; query: string; media?: MediaType; page?: number }
  | {
      id: string;
      kind: 'translations';
      title: ContentTitleRef;
      field: 'title' | 'overview';
    }
  | { id: string; kind: 'series-shape'; title: ContentTitleRef & { type: 'tv' } }
  | {
      id: string;
      kind: 'episodes';
      title: ContentTitleRef & { type: 'tv' };
      season: number;
    }
  | { id: string; kind: 'runtime'; title: ContentTitleRef };

export interface ContentImportSearchHit {
  type: MediaType;
  id: number;
  name: string;
  originalName?: string;
  year?: number;
}

export type ContentTitleExtrasField = 'ratings' | 'warnings' | 'facts' | 'iconicStudios';

type ContentOperation =
  | { kind: 'sources.configure'; atlas: string | null }
  /** The guest grants the page holds, whole, so the Worker's own `~<gid>` calls can carry them. */
  | { kind: 'grants.configure'; grants: { gid: string; secret: string }[] }
  | { kind: 'titles'; titles: ContentTitleRef[] }
  | { kind: 'title.detail'; title: ContentTitleRef; region: string }
  | { kind: 'title.hero'; title: ContentTitleRef; region: string }
  | {
      kind: 'title.extras';
      title: ContentTitleRef;
      warningCategories: string[];
      /** Omitted by older callers to request every lane. A retry names only the failed lanes. */
      fields?: ContentTitleExtrasField[];
    }
  | { kind: 'title.external-id'; title: ContentTitleRef }
  /** The film or series an IMDb id names, for a Stremio addon's title that has no detail of its own. */
  | { kind: 'title.by-imdb'; type: MediaType; imdbId: string }
  /** The one shared age check every boundary (detail, trailer, play, download, cast...) asks. */
  | { kind: 'title.eligibility'; titles: ContentTitleRef[] }
  | { kind: 'season'; title: ContentTitleRef & { type: 'tv' }; season: number }
  | { kind: 'person'; id: number }
  | { kind: 'person.filmography'; id: number }
  | { kind: 'collection'; id: number }
  | { kind: 'catalog.page'; catalog: ContentCatalogSpec; page: number }
  | { kind: 'search'; query: string }
  | { kind: 'service.regions' }
  | { kind: 'service.directory'; region: string }
  | { kind: 'atlas.query'; query: ContentAtlasQuery }
  | { kind: 'atlas.related'; query: ContentRelatedQuery }
  | { kind: 'atlas.row'; type: MediaType; where: Record<string, string>; page: number }
  | { kind: 'atlas.service.catalogs' }
  | {
      kind: 'atlas.service.chart';
      catalog: { id: string; type: MediaType };
      country: string;
    }
  | {
      kind: 'atlas.recommend.shared';
      scope: 'home' | 'movies' | 'series';
      fresh: boolean;
      day: string;
    }
  | { kind: 'atlas.recommend.personal'; body: ReturnType<typeof recommendBody> }
  /** Release dates for the series a viewer follows (`GET /airing/tv/{id}`), each kept as long as atlas said. */
  | { kind: 'atlas.airing'; series: import('./airing').AiringSeries[] }
  /** den-core's new-episode decision over the library's facts and atlas's dates (`new_episodes`). */
  | ({ kind: 'new.episodes' } & ContentNewEpisodesRequest)
  | { kind: 'import.resolve'; lookups: ContentImportLookup[] }
  | { kind: 'prefetch.detail'; title: ContentTitleRef; region: string }
  | { kind: 'provider-key.check'; service: ContentProviderKey; candidate?: string }
  | { kind: 'provider-cache.clear'; service: 'tmdb' };

/**
 * Presentation language crosses the Worker boundary with each request. A SharedWorker may serve tabs on different
 * profiles, so it must never read this from mutable worker-global state. Atlas operations deliberately ignore it.
 */
export type ContentRequest = ContentOperation & {
  interfaceLanguage?: import('./interfaceLanguage').InterfaceLanguage;
};

export type OptionalContent<T> =
  | { state: 'ready'; value: T }
  | { state: 'absent' }
  | { state: 'not-configured' }
  | {
      state: 'unavailable';
      provider?: ContentProvider;
      reason?: 'network' | 'rate-limited' | 'refused' | 'invalid-answer';
      retryAfterMs?: number;
    };

export interface ContentTitleExtras {
  title: ContentTitleRef;
  ratings: OptionalContent<Ratings>;
  warnings: OptionalContent<Warning[]>;
  facts: OptionalContent<TitleFacts>;
  iconicStudios: OptionalContent<IconicStudio[]>;
}

export type ContentSearchHit =
  /** `awaiting`: shown before its poster was looked for, so its name shows rather than a blank card. */
  | { kind: 'title'; title: Title; awaiting?: true }
  | {
      kind: 'person';
      person: { id: number; name: string; profilePath?: string; knownFor?: string[] };
    };

export interface ContentServiceRegion {
  code: string;
  name: string;
}

export interface ContentServiceDirectoryEntry {
  id: number;
  name: string;
  logoPath?: string;
  priority: number;
  movies: boolean;
  series: boolean;
  variants: number[];
}

export interface ContentAtlasCatalog {
  id: string;
  name: string;
  heading?: import('./atlasHeading').AtlasHeading;
  type: MediaType;
  providerIds: number[];
}

export interface ContentImportLookupResult {
  id: string;
  value:
    | { kind: 'search'; hits: ContentImportSearchHit[] }
    | { kind: 'translations'; values: string[] }
    | {
        kind: 'series-shape';
        seasons: Array<{ season: number; episodes: number; name?: string }>;
        lastAired?: { season: number; episode: number };
      }
    | { kind: 'episodes'; episodes: Episode[] }
    | { kind: 'runtime'; minutes: number | null }
    | { kind: 'missing' };
}

export type ContentResult =
  | { kind: 'sources.configure' }
  | { kind: 'grants.configure' }
  | { kind: 'titles'; titles: Title[]; retryable: ContentTitleRef[] }
  | { kind: 'title.detail'; detail: OptionalContent<TitleDetail> }
  | { kind: 'title.hero'; hero: OptionalContent<TitleHero> }
  | { kind: 'title.extras'; extras: ContentTitleExtras }
  | { kind: 'title.external-id'; imdbId: OptionalContent<string> }
  | { kind: 'title.by-imdb'; title: OptionalContent<ContentTitleRef> }
  /** The asked titles the policy establishes, in the order asked. */
  | { kind: 'title.eligibility'; allowed: ContentTitleRef[] }
  | { kind: 'season'; episodes: OptionalContent<Episode[]> }
  | { kind: 'person'; person: OptionalContent<PersonDetail> }
  | { kind: 'person.filmography'; credits: OptionalContent<FilmCredit[]> }
  | { kind: 'collection'; titles: Title[] }
  | { kind: 'catalog.page'; titles: Title[] }
  | { kind: 'search'; hits: ContentSearchHit[] }
  | { kind: 'service.regions'; regions: ContentServiceRegion[] }
  | {
      kind: 'service.directory';
      services: ContentServiceDirectoryEntry[];
      complete: boolean;
    }
  | { kind: 'atlas.query'; answer: OptionalContent<ContentAtlasAnswer> }
  | { kind: 'atlas.related'; answer: OptionalContent<ContentRelatedAnswer> }
  | { kind: 'atlas.row'; titles: OptionalContent<Title[]> }
  | { kind: 'atlas.service.catalogs'; catalogs: OptionalContent<ContentAtlasCatalog[]> }
  | { kind: 'atlas.service.chart'; titles: OptionalContent<Title[]> }
  | { kind: 'atlas.recommend.shared'; slides: OptionalContent<Slide[]> }
  | { kind: 'atlas.recommend.personal'; slides: OptionalContent<Slide[]> }
  /** The asked series atlas knows, each with its answer; a series it does not know is absent. */
  | {
      kind: 'atlas.airing';
      airing: OptionalContent<Array<{ tmdb: number; airing: import('./airing').Airing }>>;
    }
  | { kind: 'new.episodes'; answer: ContentNewEpisodes }
  | { kind: 'import.resolve'; results: ContentImportLookupResult[] }
  | { kind: 'prefetch.detail' }
  | {
      kind: 'provider-key.check';
      service: ContentProviderKey;
      outcome: 'accepted' | 'refused' | 'unavailable';
    }
  | { kind: 'provider-cache.clear'; service: 'tmdb' };

export type ContentResultFor<Request extends ContentRequest> = Extract<
  ContentResult,
  { kind: Request['kind'] }
>;

export type ContentServiceErrorCode =
  | 'protocol-mismatch'
  | 'invalid-request'
  | 'not-ready'
  | 'not-configured'
  | 'not-found'
  | 'refused'
  | 'rate-limited'
  | 'unavailable'
  | 'cancelled'
  | 'internal';

export interface ContentServiceFailure {
  code: ContentServiceErrorCode;
  message: string;
  retryable: boolean;
  provider?: ContentProvider;
  retryAfterMs?: number;
  expectedProtocol?: number;
}

export type ContentServiceStatusValue =
  | { kind: 'ready' }
  | { kind: 'throttled'; provider: ContentProvider; retryAfterMs: number }
  | { kind: 'unavailable'; provider?: ContentProvider; error: ContentServiceFailure }
  /** den-edge answered one of the Worker's calls for this grant with `grant_expired`. */
  | { kind: 'grant-ended'; gid: string }
  /**
   * Answers this browser kept are standing in for `provider`, which den-edge could not reach (`keptAnswers`): `notice`
   * is the English copy that says so, which the page translates; null once a provider answers again. The copy lives in
   * the Worker so the page's startup graph carries none of it.
   */
  | { kind: 'kept'; provider: ContentProvider; notice: string | null };

interface ContentClientMessage {
  protocol: ContentServiceProtocol;
}

export interface ContentServiceQueryRequest extends ContentClientMessage {
  type: 'content-query';
  requestId: string;
  request: ContentRequest;
  /** Absent means unrestricted: the legacy single-profile household and an Owner with no ceiling. */
  policy?: ContentPolicy;
}

/** Cancellation has no reply; the page waiter is rejected immediately and late results are ignored. */
export interface ContentServiceCancelRequest extends ContentClientMessage {
  type: 'content-cancel';
  targetRequestId: string;
}

export type ContentServiceClientMessage = ContentServiceQueryRequest | ContentServiceCancelRequest;

interface ContentServerMessage {
  protocol: ContentServiceProtocol;
}

export interface ContentServiceQueryResult extends ContentServerMessage {
  type: 'content-result';
  requestId: string;
  result: ContentResult;
}

/**
 * An answer that is still improving (search's grid as each poster lands). Zero or more come before the request's one
 * `content-result`, which replaces them; a cancelled request sends none after its cancel.
 */
export interface ContentServiceQueryProgress extends ContentServerMessage {
  type: 'content-progress';
  requestId: string;
  result: ContentResult;
}

export interface ContentServiceErrorMessage extends ContentServerMessage {
  type: 'content-error';
  requestId?: string;
  error: ContentServiceFailure;
}

export interface ContentServiceStatus extends ContentServerMessage {
  type: 'content-status';
  status: ContentServiceStatusValue;
}

export type ContentServiceServerMessage =
  | ContentServiceQueryResult
  | ContentServiceQueryProgress
  | ContentServiceErrorMessage
  | ContentServiceStatus;

export function isContentServiceClientMessage(input: unknown): boolean {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const type = (input as { type?: unknown }).type;
  return type === 'content-query' || type === 'content-cancel';
}

export function isContentServiceServerMessage(input: unknown): boolean {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const type = (input as { type?: unknown }).type;
  return (
    type === 'content-result' ||
    type === 'content-progress' ||
    type === 'content-error' ||
    type === 'content-status'
  );
}
