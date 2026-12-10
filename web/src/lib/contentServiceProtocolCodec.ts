import {
  CONTENT_SERVICE_PROTOCOL,
  CONTENT_SERVICE_WIRE_LIMITS,
  type ContentAtlasQuery,
  type ContentCatalogSpec,
  type ContentDatedEpisode,
  type ContentDiscoverQuery,
  type ContentImportLookup,
  type ContentPolicy,
  type ContentProvider,
  type ContentProviderKey,
  type ContentRelatedQuery,
  type ContentRequest,
  type ContentResult,
  type ContentServiceClientMessage,
  type ContentServiceFailure,
  type ContentServiceServerMessage,
  type ContentServiceStatusValue,
  type ContentTitleRef,
} from './contentServiceProtocol';

export type ContentDecodeResult<T> =
  { ok: true; value: T } | { ok: false; error: ContentServiceFailure };

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const exact = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).every((key) => keys.includes(key));
const text = (value: unknown, max = 16_384): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max;
const integer = (value: unknown, minimum = 0): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum;
const finite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);
const media = (value: unknown): value is 'movie' | 'tv' => value === 'movie' || value === 'tv';
const strings = (
  value: unknown,
  maximum: number = CONTENT_SERVICE_WIRE_LIMITS.filters,
): value is string[] =>
  Array.isArray(value) && value.length <= maximum && value.every((item) => text(item, 256));
const integers = (
  value: unknown,
  maximum = CONTENT_SERVICE_WIRE_LIMITS.filters,
): value is number[] =>
  Array.isArray(value) && value.length <= maximum && value.every((item) => integer(item));

function failure(
  code: ContentServiceFailure['code'],
  message: string,
  retryable = false,
  extra: Partial<ContentServiceFailure> = {},
): ContentServiceFailure {
  return { code, message, retryable, ...extra };
}

function protocol(value: Record<string, unknown>): ContentServiceFailure | undefined {
  return value.protocol === CONTENT_SERVICE_PROTOCOL
    ? undefined
    : failure('protocol-mismatch', 'content service protocol does not match', false, {
        expectedProtocol: CONTENT_SERVICE_PROTOCOL,
      });
}

function titleRef(value: unknown, onlyTv = false): value is ContentTitleRef {
  return (
    record(value) &&
    exact(value, ['type', 'id']) &&
    media(value.type) &&
    (!onlyTv || value.type === 'tv') &&
    integer(value.id, 1)
  );
}

function region(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Z]{2}$/.test(value);
}

function contentPolicy(value: unknown): value is ContentPolicy {
  return (
    record(value) &&
    exact(value, ['maximumAge', 'unknownRatings', 'kidAudience', 'region', 'approvals']) &&
    (value.region === undefined || region(value.region)) &&
    (value.maximumAge === null || (integer(value.maximumAge) && value.maximumAge <= 18)) &&
    (value.unknownRatings === 'allow' || value.unknownRatings === 'block') &&
    optional(
      value.approvals,
      (candidate): candidate is ContentTitleRef[] =>
        Array.isArray(candidate) &&
        candidate.length <= 10_000 &&
        candidate.every((approval) => titleRef(approval)),
    ) &&
    (value.kidAudience === undefined ||
      value.kidAudience === 'child' ||
      value.kidAudience === 'child-or-teen')
  );
}

function serviceBase(value: unknown): value is string | null {
  if (value === null) return true;
  if (typeof value !== 'string' || value.length < 1 || value.length > 4_096) return false;
  if (value.startsWith('/') && !value.startsWith('//')) return !value.includes('#');
  try {
    const url = new URL(value);
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      !url.username &&
      !url.password &&
      !url.hash
    );
  } catch {
    return false;
  }
}

const grantId = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{8}$/.test(value);

/** A grant as den-edge reads its `x-den-grant` header (`grants.rs` `parse_header`). */
function heldGrant(value: unknown): boolean {
  return (
    record(value) &&
    exact(value, ['gid', 'secret']) &&
    grantId(value.gid) &&
    typeof value.secret === 'string' &&
    /^[\x21-\x7e]{1,128}$/.test(value.secret)
  );
}

function providerKey(value: unknown): value is ContentProviderKey {
  return value === 'tmdb' || value === 'omdb' || value === 'content-warnings';
}

function provider(value: unknown): value is ContentProvider {
  return value === 'tmdb' || value === 'ratings' || value === 'warnings' || value === 'atlas';
}

function optional<T>(
  value: unknown,
  check: (candidate: unknown) => candidate is T,
): value is T | undefined {
  return value === undefined || check(value);
}

const calendarDay = (value: unknown): value is string =>
  typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
const coordinate = (value: Record<string, unknown>) =>
  integer(value.season) && integer(value.episode);
const seriesIds = (value: unknown): value is number[] =>
  Array.isArray(value) &&
  value.length <= CONTENT_SERVICE_WIRE_LIMITS.newEpisodeSeries &&
  value.every((id) => integer(id, 1));

function datedEpisode(value: unknown): value is ContentDatedEpisode {
  return (
    record(value) &&
    exact(value, ['season', 'episode', 'date', 'name']) &&
    coordinate(value) &&
    calendarDay(value.date) &&
    (value.name === undefined || text(value.name, 1_024))
  );
}

/** den-core `new_episodes`' input, as the page sends it (`ContentNewEpisodesRequest`). */
function newEpisodesRequest(value: Record<string, unknown>): boolean {
  const limit = CONTENT_SERVICE_WIRE_LIMITS.newEpisodeSeries;
  return (
    exact(value, [
      'kind',
      'today',
      'watchlist',
      'continuing',
      'caughtUp',
      'seen',
      'dismissed',
      'airing',
    ]) &&
    calendarDay(value.today) &&
    seriesIds(value.watchlist) &&
    seriesIds(value.caughtUp) &&
    seriesIds(value.seen) &&
    seriesIds(value.dismissed) &&
    Array.isArray(value.continuing) &&
    value.continuing.length <= limit &&
    value.continuing.every(
      (row) =>
        record(row) &&
        exact(row, ['series', 'season', 'episode', 'upcoming', 'fraction', 'watched']) &&
        integer(row.series, 1) &&
        coordinate(row) &&
        typeof row.upcoming === 'boolean' &&
        finite(row.fraction) &&
        row.fraction >= 0 &&
        row.fraction <= 1 &&
        typeof row.watched === 'boolean',
    ) &&
    Array.isArray(value.airing) &&
    value.airing.length <= limit &&
    value.airing.every(
      (one) =>
        record(one) &&
        exact(one, ['series', 'previous', 'next', 'upcoming', 'premiere']) &&
        integer(one.series, 1) &&
        optional(one.previous, datedEpisode) &&
        optional(one.next, datedEpisode) &&
        Array.isArray(one.upcoming) &&
        one.upcoming.length <= CONTENT_SERVICE_WIRE_LIMITS.airingEpisodes &&
        one.upcoming.every(datedEpisode) &&
        (one.premiere === undefined ||
          (record(one.premiere) &&
            exact(one.premiere, ['season', 'date']) &&
            integer(one.premiere.season) &&
            calendarDay(one.premiere.date))),
    )
  );
}

function discover(value: unknown): value is ContentDiscoverQuery {
  if (
    !record(value) ||
    !exact(value, [
      'mediaType',
      'genres',
      'genreJoin',
      'keywords',
      'withoutGenres',
      'originalLanguage',
      'originCountry',
      'voteCountGte',
      'voteAverageGte',
      'releaseDateGte',
      'releaseDateLte',
      'sortBy',
      'watchProviders',
      'watchRegion',
      'monetization',
    ]) ||
    !media(value.mediaType)
  )
    return false;
  const shortText = (candidate: unknown): candidate is string => text(candidate, 128);
  return (
    optional(value.genres, integers) &&
    (value.genreJoin === undefined || value.genreJoin === 'and' || value.genreJoin === 'or') &&
    optional(value.keywords, integers) &&
    optional(value.withoutGenres, integers) &&
    optional(value.originalLanguage, shortText) &&
    optional(value.originCountry, strings) &&
    optional(value.voteCountGte, finite) &&
    optional(value.voteAverageGte, finite) &&
    optional(value.releaseDateGte, shortText) &&
    optional(value.releaseDateLte, shortText) &&
    optional(value.sortBy, shortText) &&
    optional(value.watchProviders, integers) &&
    (value.watchRegion === undefined || region(value.watchRegion)) &&
    optional(value.monetization, strings)
  );
}

function catalog(value: unknown): value is ContentCatalogSpec {
  if (!record(value) || !text(value.kind, 32)) return false;
  switch (value.kind) {
    case 'discover':
      return exact(value, ['kind', 'query']) && discover(value.query);
    case 'trending':
      return (
        exact(value, ['kind', 'media', 'window']) &&
        media(value.media) &&
        (value.window === 'day' || value.window === 'week')
      );
    case 'popular':
    case 'top-rated':
      return exact(value, ['kind', 'media']) && media(value.media);
    case 'upcoming':
      return exact(value, ['kind']);
    case 'recommendations':
      return exact(value, ['kind', 'title']) && titleRef(value.title);
    default:
      return false;
  }
}

const exploreType = (value: unknown): value is 'movie' | 'tv' | 'all' =>
  value === 'movie' || value === 'tv' || value === 'all';

const filterItems = (value: unknown): boolean =>
  Array.isArray(value) &&
  value.length <= CONTENT_SERVICE_WIRE_LIMITS.filters &&
  value.every(
    (item) =>
      record(item) &&
      exact(item, ['kind', 'id', 'exclude']) &&
      text(item.kind, 64) &&
      text(item.id, 256) &&
      (item.exclude === undefined || typeof item.exclude === 'boolean'),
  );

function atlasQuery(value: unknown): value is ContentAtlasQuery {
  if (!record(value) || !text(value.operation, 32)) return false;
  if (value.operation === 'kids-home') return exact(value, ['operation']);
  if (value.operation === 'kids-row')
    return (
      exact(value, ['operation', 'cursor', 'source', 'page']) &&
      text(value.cursor, CONTENT_SERVICE_WIRE_LIMITS.cursor) &&
      kidsHomeSource(value.source) &&
      integer(value.page, 1) &&
      value.page <= CONTENT_SERVICE_WIRE_LIMITS.page
    );
  if (!exploreType(value.type) || !filterItems(value.items)) return false;
  switch (value.operation) {
    case 'titles':
      return (
        exact(value, ['operation', 'cursor', 'type', 'items', 'page']) &&
        text(value.cursor, CONTENT_SERVICE_WIRE_LIMITS.cursor) &&
        integer(value.page, 1)
      );
    case 'counts':
      return exact(value, ['operation', 'type', 'items']);
    case 'values':
      return (
        exact(value, ['operation', 'type', 'items', 'valueKind', 'query']) &&
        text(value.valueKind, 64) &&
        text(value.query, CONTENT_SERVICE_WIRE_LIMITS.queryText)
      );
    case 'people':
      return (
        exact(value, ['operation', 'type', 'items', 'traits', 'order', 'page']) &&
        filterItems(value.traits) &&
        (value.order === undefined || text(value.order, 64)) &&
        integer(value.page, 1)
      );
    case 'people-counts':
      return exact(value, ['operation', 'type', 'items', 'traits']) && filterItems(value.traits);
    case 'trait-values':
      return (
        exact(value, ['operation', 'type', 'items', 'traits', 'trait', 'query']) &&
        filterItems(value.traits) &&
        text(value.trait, 64) &&
        text(value.query, CONTENT_SERVICE_WIRE_LIMITS.queryText)
      );
    default:
      return false;
  }
}

function kidsHomeSource(value: unknown): boolean {
  if (!record(value) || !text(value.kind, 32)) return false;
  if (value.kind === 'query')
    return (
      exact(value, ['kind', 'query', 'minimumScore', 'affinity']) &&
      text(value.query, CONTENT_SERVICE_WIRE_LIMITS.queryText) &&
      typeof value.minimumScore === 'number' &&
      Number.isFinite(value.minimumScore) &&
      value.minimumScore >= 0 &&
      value.minimumScore <= 10 &&
      (value.affinity === undefined ||
        (Array.isArray(value.affinity) &&
          value.affinity.length <= 32 &&
          value.affinity.every((candidate) => titleRef(candidate))))
    );
  if (value.kind === 'franchise')
    return exact(value, ['kind', 'type', 'id']) && media(value.type) && integer(value.id, 1);
  return (
    value.kind === 'filter' &&
    exact(value, ['kind', 'type', 'selection', 'affinity']) &&
    exploreType(value.type) &&
    Array.isArray(value.selection) &&
    value.selection.length <= CONTENT_SERVICE_WIRE_LIMITS.filters &&
    value.selection.every((item) => text(item, 320)) &&
    (value.affinity === undefined ||
      (Array.isArray(value.affinity) &&
        value.affinity.length <= 32 &&
        value.affinity.every((candidate) => titleRef(candidate))))
  );
}

function relatedQuery(value: unknown): value is ContentRelatedQuery {
  if (!record(value) || !text(value.operation, 32) || !titleRef(value.title)) return false;
  switch (value.operation) {
    case 'list':
      return (
        exact(value, ['operation', 'source', 'title', 'mixed', 'limit']) &&
        (value.source === 'similar' || value.source === 'neighbours') &&
        typeof value.mixed === 'boolean' &&
        (value.limit === undefined ||
          (integer(value.limit, 1) && value.limit <= CONTENT_SERVICE_WIRE_LIMITS.related))
      );
    case 'suggest':
      return (
        exact(value, ['operation', 'title', 'mixed', 'limit']) &&
        typeof value.mixed === 'boolean' &&
        (value.limit === undefined ||
          (integer(value.limit, 1) && value.limit <= CONTENT_SERVICE_WIRE_LIMITS.related))
      );
    case 'cards':
      return (
        exact(value, ['operation', 'title', 'skip', 'limit']) &&
        integer(value.skip) &&
        value.skip <= CONTENT_SERVICE_WIRE_LIMITS.related &&
        integer(value.limit, 1) &&
        value.limit <= CONTENT_SERVICE_WIRE_LIMITS.related
      );
    case 'franchise':
    case 'versions':
      return exact(value, ['operation', 'title']);
    default:
      return false;
  }
}

function atlasWhere(value: unknown): value is Record<string, string> {
  return (
    record(value) &&
    Object.keys(value).length <= CONTENT_SERVICE_WIRE_LIMITS.filters &&
    Object.entries(value).every(([key, item]) => text(key, 64) && text(item, 256))
  );
}

function recommendationBody(value: unknown): boolean {
  if (
    !record(value) ||
    !exact(value, ['version', 'surface', 'now', 'fresh', 'services', 'library', 'owned', 'hide']) ||
    value.version !== 1 ||
    (value.surface !== 'home' && value.surface !== 'movies' && value.surface !== 'series') ||
    !text(value.now, 64) ||
    (value.fresh !== undefined && typeof value.fresh !== 'boolean') ||
    !Array.isArray(value.services) ||
    !Array.isArray(value.library) ||
    !Array.isArray(value.owned) ||
    !record(value.hide) ||
    value.library.length > 5_000 ||
    value.owned.length > 10_000
  )
    return false;
  try {
    return JSON.stringify(value).length <= 2_000_000;
  } catch {
    return false;
  }
}

function importLookup(value: unknown): value is ContentImportLookup {
  if (!record(value) || !text(value.id, 256) || !text(value.kind, 32)) return false;
  if (value.kind === 'search')
    return (
      exact(value, ['id', 'kind', 'query', 'media', 'page']) &&
      text(value.query, CONTENT_SERVICE_WIRE_LIMITS.queryText) &&
      (value.media === undefined || media(value.media)) &&
      (value.page === undefined || integer(value.page, 1))
    );
  if (value.kind === 'translations')
    return (
      exact(value, ['id', 'kind', 'title', 'field']) &&
      titleRef(value.title) &&
      (value.field === 'title' || value.field === 'overview')
    );
  if (value.kind === 'series-shape')
    return exact(value, ['id', 'kind', 'title']) && titleRef(value.title, true);
  if (value.kind === 'episodes')
    return (
      exact(value, ['id', 'kind', 'title', 'season']) &&
      titleRef(value.title, true) &&
      integer(value.season)
    );
  return value.kind === 'runtime' && exact(value, ['id', 'kind', 'title']) && titleRef(value.title);
}

function request(value: unknown): value is ContentRequest {
  if (!record(value) || !text(value.kind, 64)) return false;
  if (
    value.interfaceLanguage !== undefined &&
    value.interfaceLanguage !== 'en' &&
    value.interfaceLanguage !== 'es' &&
    value.interfaceLanguage !== 'sv'
  )
    return false;
  if (value.interfaceLanguage !== undefined) {
    const { interfaceLanguage: _interfaceLanguage, ...operation } = value;
    value = operation;
  }
  if (!record(value)) return false;
  switch (value.kind) {
    case 'sources.configure':
      return exact(value, ['kind', 'atlas']) && serviceBase(value.atlas);
    case 'grants.configure':
      return (
        exact(value, ['kind', 'grants']) &&
        Array.isArray(value.grants) &&
        value.grants.length <= 64 &&
        value.grants.every(heldGrant)
      );
    case 'titles':
      return (
        exact(value, ['kind', 'titles']) &&
        Array.isArray(value.titles) &&
        value.titles.length <= CONTENT_SERVICE_WIRE_LIMITS.titles &&
        value.titles.every((candidate) => titleRef(candidate))
      );
    case 'title.detail':
    case 'title.hero':
    case 'prefetch.detail':
      return (
        exact(value, ['kind', 'title', 'region']) && titleRef(value.title) && region(value.region)
      );
    case 'title.extras':
      return (
        exact(
          value,
          value.fields === undefined
            ? ['kind', 'title', 'warningCategories']
            : ['kind', 'title', 'warningCategories', 'fields'],
        ) &&
        titleRef(value.title) &&
        strings(value.warningCategories) &&
        (value.fields === undefined ||
          (Array.isArray(value.fields) &&
            value.fields.length > 0 &&
            value.fields.length <= 4 &&
            new Set(value.fields).size === value.fields.length &&
            value.fields.every(
              (field) =>
                field === 'ratings' ||
                field === 'warnings' ||
                field === 'facts' ||
                field === 'iconicStudios',
            )))
      );
    case 'title.external-id':
      return exact(value, ['kind', 'title']) && titleRef(value.title);
    case 'title.by-imdb':
      return (
        exact(value, ['kind', 'type', 'imdbId']) &&
        media(value.type) &&
        typeof value.imdbId === 'string' &&
        /^tt\d{1,12}$/.test(value.imdbId)
      );
    case 'title.eligibility':
      return (
        exact(value, ['kind', 'titles']) &&
        Array.isArray(value.titles) &&
        value.titles.length <= CONTENT_SERVICE_WIRE_LIMITS.titles &&
        value.titles.every((candidate) => titleRef(candidate))
      );
    case 'season':
      return (
        exact(value, ['kind', 'title', 'season']) &&
        titleRef(value.title, true) &&
        integer(value.season)
      );
    case 'person':
    case 'person.filmography':
    case 'collection':
      return exact(value, ['kind', 'id']) && integer(value.id, 1);
    case 'catalog.page':
      return (
        exact(value, ['kind', 'catalog', 'page']) &&
        catalog(value.catalog) &&
        integer(value.page, 1) &&
        value.page <= CONTENT_SERVICE_WIRE_LIMITS.page
      );
    case 'search':
      return (
        exact(value, ['kind', 'query']) && text(value.query, CONTENT_SERVICE_WIRE_LIMITS.queryText)
      );
    case 'service.regions':
      return exact(value, ['kind']);
    case 'service.directory':
      return exact(value, ['kind', 'region']) && region(value.region);
    case 'atlas.query':
      return exact(value, ['kind', 'query']) && atlasQuery(value.query);
    case 'atlas.related':
      return exact(value, ['kind', 'query']) && relatedQuery(value.query);
    case 'atlas.row':
      return (
        exact(value, ['kind', 'type', 'where', 'page']) &&
        media(value.type) &&
        atlasWhere(value.where) &&
        integer(value.page, 1) &&
        value.page <= CONTENT_SERVICE_WIRE_LIMITS.page
      );
    case 'atlas.service.catalogs':
      return exact(value, ['kind']);
    case 'atlas.service.chart':
      return (
        exact(value, ['kind', 'catalog', 'country']) &&
        record(value.catalog) &&
        exact(value.catalog, ['id', 'type']) &&
        text(value.catalog.id, 256) &&
        media(value.catalog.type) &&
        region(value.country)
      );
    case 'atlas.recommend.shared':
      return (
        exact(value, ['kind', 'scope', 'fresh', 'day']) &&
        (value.scope === 'home' || value.scope === 'movies' || value.scope === 'series') &&
        typeof value.fresh === 'boolean' &&
        typeof value.day === 'string' &&
        /^\d{4}-\d{2}-\d{2}$/.test(value.day)
      );
    case 'atlas.recommend.personal':
      return exact(value, ['kind', 'body']) && recommendationBody(value.body);
    case 'atlas.airing':
      return (
        exact(value, ['kind', 'series']) &&
        Array.isArray(value.series) &&
        value.series.length <= CONTENT_SERVICE_WIRE_LIMITS.titles &&
        value.series.every(
          (one) =>
            record(one) &&
            exact(one, ['tmdb', 'imdb']) &&
            integer(one.tmdb, 1) &&
            (one.imdb === undefined ||
              (typeof one.imdb === 'string' && /^tt\d{1,12}$/.test(one.imdb))),
        )
      );
    case 'new.episodes':
      return newEpisodesRequest(value);
    case 'import.resolve':
      return (
        exact(value, ['kind', 'lookups']) &&
        Array.isArray(value.lookups) &&
        value.lookups.length <= CONTENT_SERVICE_WIRE_LIMITS.importLookups &&
        value.lookups.every(importLookup)
      );
    case 'provider-key.check':
      return (
        exact(value, ['kind', 'service', 'candidate']) &&
        providerKey(value.service) &&
        (value.candidate === undefined || text(value.candidate, 16_384))
      );
    case 'provider-cache.clear':
      return exact(value, ['kind', 'service']) && value.service === 'tmdb';
    default:
      return false;
  }
}

function result(value: unknown): value is ContentResult {
  if (!record(value) || !text(value.kind, 64)) return false;
  const boundedArray = (
    candidate: unknown,
    limit: number = CONTENT_SERVICE_WIRE_LIMITS.titles,
  ): candidate is unknown[] => Array.isArray(candidate) && candidate.length <= limit;
  const resource = (candidate: unknown) => {
    if (!record(candidate) || !text(candidate.state, 32)) return false;
    if (candidate.state === 'ready') return exact(candidate, ['state', 'value']);
    if (candidate.state === 'absent' || candidate.state === 'not-configured')
      return exact(candidate, ['state']);
    return (
      candidate.state === 'unavailable' &&
      exact(candidate, ['state', 'provider', 'reason', 'retryAfterMs']) &&
      (candidate.provider === undefined || provider(candidate.provider)) &&
      (candidate.reason === undefined ||
        candidate.reason === 'network' ||
        candidate.reason === 'rate-limited' ||
        candidate.reason === 'refused' ||
        candidate.reason === 'invalid-answer') &&
      (candidate.retryAfterMs === undefined || integer(candidate.retryAfterMs))
    );
  };
  const readyValue = (candidate: unknown, validate: (ready: unknown) => boolean) =>
    resource(candidate) &&
    (!record(candidate) || candidate.state !== 'ready' || validate(candidate.value));
  const ratings = (candidate: unknown) =>
    record(candidate) &&
    exact(candidate, ['imdb', 'votes', 'rottenTomatoes', 'metacritic', 'awards']) &&
    ['imdb', 'votes', 'rottenTomatoes', 'metacritic'].every(
      (key) => candidate[key] === undefined || finite(candidate[key]),
    ) &&
    (candidate.awards === undefined || text(candidate.awards, 2_048));
  const warnings = (candidate: unknown) =>
    boundedArray(candidate, 128) &&
    candidate.every(
      (warning) =>
        record(warning) &&
        exact(warning, ['id', 'label', 'votes']) &&
        integer(warning.id, 1) &&
        text(warning.label, 512) &&
        integer(warning.votes),
    );
  const browsable = (candidate: unknown) =>
    boundedArray(candidate, 128) &&
    candidate.every(
      (item) =>
        record(item) &&
        exact(item, ['id', 'name', 'titles']) &&
        text(item.id, 64) &&
        /^Q[1-9]\d*$/.test(item.id) &&
        text(item.name, 512) &&
        integer(item.titles),
    );
  const facts = (candidate: unknown) =>
    record(candidate) &&
    exact(candidate, [
      'companies',
      'networks',
      'subjects',
      'places',
      'authors',
      'moods',
      'countries',
      'maturity',
    ]) &&
    ['companies', 'networks', 'subjects', 'places', 'authors'].every((key) =>
      browsable(candidate[key]),
    ) &&
    strings(candidate.maturity, 32) &&
    strings(candidate.moods, 128) &&
    strings(candidate.countries, 128);
  const studios = (candidate: unknown) =>
    boundedArray(candidate, 128) &&
    candidate.every(
      (studio) =>
        record(studio) &&
        exact(studio, ['id', 'name']) &&
        text(studio.id, 64) &&
        /^Q[1-9]\d*$/.test(studio.id) &&
        text(studio.name, 512),
    );
  switch (value.kind) {
    case 'sources.configure':
    case 'grants.configure':
      return exact(value, ['kind']);
    case 'titles':
      return (
        exact(value, ['kind', 'titles', 'retryable']) &&
        boundedArray(value.titles) &&
        boundedArray(value.retryable) &&
        value.retryable.every((candidate) => titleRef(candidate))
      );
    case 'title.detail':
      return exact(value, ['kind', 'detail']) && resource(value.detail);
    case 'title.hero':
      return exact(value, ['kind', 'hero']) && resource(value.hero);
    case 'title.extras':
      return (
        exact(value, ['kind', 'extras']) &&
        record(value.extras) &&
        exact(value.extras, ['title', 'ratings', 'warnings', 'facts', 'iconicStudios']) &&
        titleRef(value.extras.title) &&
        readyValue(value.extras.ratings, ratings) &&
        readyValue(value.extras.warnings, warnings) &&
        readyValue(value.extras.facts, facts) &&
        readyValue(value.extras.iconicStudios, studios)
      );
    case 'title.external-id':
      return exact(value, ['kind', 'imdbId']) && resource(value.imdbId);
    case 'title.by-imdb':
      return exact(value, ['kind', 'title']) && readyValue(value.title, (ref) => titleRef(ref));
    case 'title.eligibility':
      return (
        exact(value, ['kind', 'allowed']) &&
        boundedArray(value.allowed) &&
        value.allowed.every((candidate) => titleRef(candidate))
      );
    case 'season':
      return exact(value, ['kind', 'episodes']) && resource(value.episodes);
    case 'person':
      return exact(value, ['kind', 'person']) && resource(value.person);
    case 'person.filmography':
      return exact(value, ['kind', 'credits']) && resource(value.credits);
    case 'collection':
    case 'catalog.page':
      return exact(value, ['kind', 'titles']) && boundedArray(value.titles);
    case 'atlas.query':
      return exact(value, ['kind', 'answer']) && resource(value.answer);
    case 'atlas.related':
      return exact(value, ['kind', 'answer']) && resource(value.answer);
    case 'atlas.row':
    case 'atlas.service.chart':
      return exact(value, ['kind', 'titles']) && resource(value.titles);
    case 'atlas.service.catalogs':
      return exact(value, ['kind', 'catalogs']) && resource(value.catalogs);
    case 'atlas.recommend.shared':
    case 'atlas.recommend.personal':
      return exact(value, ['kind', 'slides']) && resource(value.slides);
    case 'atlas.airing':
      return (
        exact(value, ['kind', 'airing']) &&
        resource(value.airing) &&
        (!record(value.airing) ||
          value.airing.state !== 'ready' ||
          boundedArray(value.airing.value))
      );
    case 'new.episodes': {
      const answer = value.answer;
      const limit = CONTENT_SERVICE_WIRE_LIMITS.newEpisodeSeries;
      return (
        exact(value, ['kind', 'answer']) &&
        record(answer) &&
        exact(answer, ['candidates', 'followed', 'released', 'new', 'comingUp']) &&
        seriesIds(answer.candidates) &&
        seriesIds(answer.followed) &&
        boundedArray(answer.released, limit) &&
        boundedArray(answer.new, limit) &&
        boundedArray(answer.comingUp, limit)
      );
    }
    case 'search':
      return exact(value, ['kind', 'hits']) && boundedArray(value.hits);
    case 'service.regions':
      return exact(value, ['kind', 'regions']) && boundedArray(value.regions, 512);
    case 'service.directory':
      return (
        exact(value, ['kind', 'services', 'complete']) &&
        boundedArray(value.services, 512) &&
        typeof value.complete === 'boolean'
      );
    case 'import.resolve':
      return (
        exact(value, ['kind', 'results']) &&
        boundedArray(value.results, CONTENT_SERVICE_WIRE_LIMITS.importLookups)
      );
    case 'prefetch.detail':
      return exact(value, ['kind']);
    case 'provider-key.check':
      return (
        exact(value, ['kind', 'service', 'outcome']) &&
        providerKey(value.service) &&
        (value.outcome === 'accepted' ||
          value.outcome === 'refused' ||
          value.outcome === 'unavailable')
      );
    case 'provider-cache.clear':
      return exact(value, ['kind', 'service']) && value.service === 'tmdb';
    default:
      return false;
  }
}

function serviceFailure(value: unknown): value is ContentServiceFailure {
  if (
    !record(value) ||
    !exact(value, [
      'code',
      'message',
      'retryable',
      'provider',
      'retryAfterMs',
      'expectedProtocol',
    ]) ||
    !text(value.message, 4_096) ||
    typeof value.retryable !== 'boolean'
  )
    return false;
  const codes = new Set([
    'protocol-mismatch',
    'invalid-request',
    'not-ready',
    'not-configured',
    'not-found',
    'refused',
    'rate-limited',
    'unavailable',
    'cancelled',
    'internal',
  ]);
  return (
    typeof value.code === 'string' &&
    codes.has(value.code) &&
    (value.provider === undefined || provider(value.provider)) &&
    (value.retryAfterMs === undefined || integer(value.retryAfterMs)) &&
    (value.expectedProtocol === undefined || integer(value.expectedProtocol, 1))
  );
}

function status(value: unknown): value is ContentServiceStatusValue {
  if (!record(value) || !text(value.kind, 32)) return false;
  if (value.kind === 'ready') return exact(value, ['kind']);
  if (value.kind === 'throttled')
    return (
      exact(value, ['kind', 'provider', 'retryAfterMs']) &&
      provider(value.provider) &&
      integer(value.retryAfterMs)
    );
  if (value.kind === 'grant-ended') return exact(value, ['kind', 'gid']) && grantId(value.gid);
  if (value.kind === 'kept')
    return (
      exact(value, ['kind', 'provider', 'notice']) &&
      provider(value.provider) &&
      (value.notice === null || text(value.notice, 512))
    );
  return (
    value.kind === 'unavailable' &&
    exact(value, ['kind', 'provider', 'error']) &&
    (value.provider === undefined || provider(value.provider)) &&
    serviceFailure(value.error)
  );
}

export function decodeContentServiceClientMessage(
  input: unknown,
): ContentDecodeResult<ContentServiceClientMessage> {
  if (!record(input))
    return { ok: false, error: failure('invalid-request', 'content request must be an object') };
  const mismatch = protocol(input);
  if (mismatch) return { ok: false, error: mismatch };
  if (input.type === 'content-query') {
    if (
      !exact(input, ['type', 'protocol', 'requestId', 'request', 'policy']) ||
      !text(input.requestId, 256) ||
      !request(input.request) ||
      !optional(input.policy, contentPolicy)
    )
      return { ok: false, error: failure('invalid-request', 'content query is invalid') };
    return { ok: true, value: input as unknown as ContentServiceClientMessage };
  }
  if (
    input.type !== 'content-cancel' ||
    !exact(input, ['type', 'protocol', 'targetRequestId']) ||
    !text(input.targetRequestId, 256)
  )
    return { ok: false, error: failure('invalid-request', 'content request type is invalid') };
  return { ok: true, value: input as unknown as ContentServiceClientMessage };
}

export function decodeContentServiceServerMessage(
  input: unknown,
): ContentDecodeResult<ContentServiceServerMessage> {
  if (!record(input))
    return { ok: false, error: failure('invalid-request', 'content reply must be an object') };
  const mismatch = protocol(input);
  if (mismatch) return { ok: false, error: mismatch };
  if (input.type === 'content-result' || input.type === 'content-progress') {
    if (
      !exact(input, ['type', 'protocol', 'requestId', 'result']) ||
      !text(input.requestId, 256) ||
      !result(input.result)
    )
      return { ok: false, error: failure('invalid-request', 'content result is invalid') };
    return { ok: true, value: input as unknown as ContentServiceServerMessage };
  }
  if (input.type === 'content-error') {
    if (
      !exact(input, ['type', 'protocol', 'requestId', 'error']) ||
      (input.requestId !== undefined && !text(input.requestId, 256)) ||
      !serviceFailure(input.error)
    )
      return { ok: false, error: failure('invalid-request', 'content error is invalid') };
    return { ok: true, value: input as unknown as ContentServiceServerMessage };
  }
  if (
    input.type !== 'content-status' ||
    !exact(input, ['type', 'protocol', 'status']) ||
    !status(input.status)
  )
    return { ok: false, error: failure('invalid-request', 'content reply type is invalid') };
  return { ok: true, value: input as unknown as ContentServiceServerMessage };
}
