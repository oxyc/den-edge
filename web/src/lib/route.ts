// Den Web's pages are real paths — `/movie/550-fight-club`, `/search?q=blade+runner` — not fragments. A path
// is what a share preview can be built for, what a search result can be linked to, and what reads as a place
// rather than an anchor. The fragment is left to the TV's pairing QR (`#pair=…`), which must never reach a
// server, so nothing here ever looks at it.
//
// den-edge serves `index.html` for any path with no file behind it (`web.rs`), so these are the app's to read.
// They must not collide with an API path — `/lib`, `/link`, `/pair`, `/inbox`, `/scout`, `/atlas`, `/reel`,
// `/remux`, `/routes`, `/config`, `/health`, `/metrics`, `/p`, `/oauth`, `/mcp` — because the API answers first.
// `/connect` is the assistant connector's consent page (`ConnectDialog`), shown over Home.

import type { MediaType } from './library';
import {
  addonContentHref,
  addonDenTitle,
  declaresMeta,
  validAddonIdentity,
  type CatalogItem,
  type ContentIdentity,
  type ReadAddon,
} from './addonContent';

export type Route =
  | { page: 'library' }
  | { page: 'movies' }
  | { page: 'series' }
  /** `year`: the year Watched is showing (`2019`, or `unknown` for watches with no time); absent for every year. */
  | { page: 'watchlist'; year?: string }
  /** What the household has asked the debrid to fetch, from any device (den-spec library-v4 §17). */
  | { page: 'downloads' }
  | { page: 'settings' }
  | { page: 'addon'; identity: ContentIdentity; videoId?: string }
  | ({ page: 'search'; query: string } & Explore)
  | ({ page: 'people' } & PeopleView)
  /**
   * `season`: the season a series page is showing (`/tv/61859-the-night-manager?season=2`), 0 for Specials; absent
   * for the page's own choice. Only a series has one. Whether the series has that season is the page's to check.
   * `episode`: one episode of that season to bring into view (`?season=2&episode=3`); only with a season.
   */
  | {
      page: 'title';
      type: MediaType;
      id: number;
      season?: number;
      episode?: number;
      /** Open the in-app player directly. `filename` pins a release chosen in Sources. */
      play?: true;
      filename?: string;
      /** Open the title's in-app trailer player directly. */
      trailer?: true;
    }
  | { page: 'person'; id: number }
  /** One streaming service in one country: the same service in two countries carries two catalogues. */
  | { page: 'service'; id: number; country: string };

/** The season, and the episode in it, the address names for a title's page, with the title it is for. */
export interface TitleSeason {
  type: MediaType;
  id: number;
  season?: number;
  episode?: number;
}

/**
 * What Search is browsing, beside the query: the type it is showing and the facets picked, in the order they were
 * picked (`explore.ts`). In the address with the query — `c=country-SE,genre-28` — so an Explore view can be linked
 * and Back takes back the last pick. Both are absent for the defaults: All (films and series together), and For You
 * (no facets).
 */
export interface Explore {
  type?: MediaType;
  chips?: string[];
}

/**
 * What People is browsing: the type, the title facets that scope which credits count (Explore's ids, `c=`), the
 * person traits picked (`t=`: `role-director`, `gender-Q6581072`, `born-1976-1996`, `born-from-1976`,
 * `citizenship-Q34`, `occupation-Q33999`) and the order. Each absent for its default: All, no facets, no traits, prominence.
 * `query` is what is typed in the bar's search field there (`q=`), which offers facets and people by that name.
 */
export interface PeopleView {
  query?: string;
  type?: MediaType;
  chips?: string[];
  traits?: string[];
  order?: string;
}

/**
 * What People's tab link to Explore carries: the type and the title facets, which are Explore's own ids. The person
 * traits, the order and the typed text are People's alone. Here rather than in `people.ts` because the bar uses it,
 * and `people.ts` brings Explore's whole chip model with it.
 */
export const exploreFromPeople = ({ type, chips = [] }: PeopleView): Explore => ({
  ...(type ? { type } : {}),
  ...(chips.length ? { chips: [...chips] } : {}),
});

/** atlas's `people.json` orders; the first, prominence, is the default and stays out of an address. */
export const PEOPLE_ORDERS = ['prominence', 'credits', 'name', 'born_asc', 'born_desc'] as const;
const namedOrder = (order: string) =>
  order !== PEOPLE_ORDERS[0] && (PEOPLE_ORDERS as readonly string[]).includes(order);

/**
 * A facet id is lowercase words, digits, a country code or a Wikidata id, underscores (atlas's `live_action`) and
 * dashes: nothing that needs escaping in `c=`.
 */
export const FACET = /^[a-z0-9]+(?:-[A-Za-z0-9_]+)*$/;

/** The facet "More like <title>": `like-movie-949`, `like-tv-1396`. */
export const likeId = (title: { type: MediaType; id: number }) => `like-${title.type}-${title.id}`;

/** The title a "Like" facet is for; undefined for any other facet. */
export function likeOf(id: string): { type: MediaType; id: number } | undefined {
  const match = /^like-(movie|tv)-(\d+)$/.exec(id);
  return match ? { type: match[1] as MediaType, id: Number(match[2]) } : undefined;
}

/** The facet "Fans of <title>", its You Might Also Like: `fans-movie-949`, `fans-tv-1396`. */
export const fansId = (title: { type: MediaType; id: number }) => `fans-${title.type}-${title.id}`;

/** The title a "Fans of" facet is for; undefined for any other facet. */
export function fansOf(id: string): { type: MediaType; id: number } | undefined {
  const match = /^fans-(movie|tv)-(\d+)$/.exec(id);
  return match ? { type: match[1] as MediaType, id: Number(match[2]) } : undefined;
}

/** The top-level pages, by the path they live at. `/` is Home, so the library is not in here. */
const TABS = ['movies', 'series', 'watchlist', 'downloads', 'settings'] as const;

/** Any origin will do: only the path and the query are ever read, and a relative input needs some base. */
const BASE = 'https://den.invalid';

/**
 * A title's name as it appears in a link: lowercase words, hyphens between. Decoration only — the id ahead
 * of it is what identifies the title — so anything unusual is simply dropped rather than escaped.
 */
export function slug(name: string | undefined): string {
  if (!name) return '';
  const words = name
    .normalize('NFKD')
    // Drop the combining marks NFKD just split off, so "Amélie" becomes "amelie" and not "am-lie".
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  // Long enough for any real title, short enough that the id stays visible in a chat's link preview.
  return words.length > 60 ? words.slice(0, 60).replace(/-+[^-]*$/, '') : words;
}

/** `550` from `550-fight-club`; nothing for anything that is not a positive integer with an optional name. */
function identifier(segment: string | undefined): number | undefined {
  const digits = /^(\d+)(?:-[^/]*)?$/.exec(segment ?? '')?.[1];
  const id = Number(digits);
  return digits !== undefined && Number.isInteger(id) && id > 0 ? id : undefined;
}

/** `2` from `season=2`, `0` for Specials; nothing for anything else (`abc`, `-1`, `1.5`, `02`). */
function seasonParam(value: string | null): number | undefined {
  return value !== null && /^(0|[1-9]\d{0,3})$/.test(value) ? Number(value) : undefined;
}

/** The route at `url` — a path with an optional query, or a whole href. Anything unrecognised is Home. */
export function parseRoute(url: string): Route {
  let path: string;
  let params: URLSearchParams;
  try {
    const parsed = new URL(url, BASE);
    path = parsed.pathname;
    params = parsed.searchParams;
  } catch {
    return { page: 'library' };
  }
  const segments = path.split('/');
  const [, first, second, third, fourth] = segments;
  if (segments.length === 5 && first === 'addon' && second && third && fourth) {
    try {
      const identity = {
        namespace: decodeURIComponent(second),
        type: decodeURIComponent(third),
        id: decodeURIComponent(fourth),
      };
      const videoId = params.get('video') ?? '';
      if (
        validAddonIdentity(identity) &&
        (!videoId || new TextEncoder().encode(videoId).length <= 512)
      )
        return { page: 'addon', identity, ...(videoId ? { videoId } : {}) };
    } catch {
      return { page: 'library' };
    }
  }
  if (first === 'search') {
    const type = params.get('type');
    const chips = [...new Set((params.get('c') ?? '').split(',').filter((id) => FACET.test(id)))];
    return {
      page: 'search',
      query: params.get('q') ?? '',
      ...(type === 'movie' || type === 'tv' ? { type } : {}),
      ...(chips.length ? { chips } : {}),
    };
  }
  if (first === 'people' && !second) {
    const type = params.get('type');
    const list = (name: string) => [
      ...new Set((params.get(name) ?? '').split(',').filter((id) => FACET.test(id))),
    ];
    const [chips, traits] = [list('c'), list('t')];
    const order = params.get('order') ?? '';
    const query = params.get('q') ?? '';
    return {
      page: 'people',
      ...(query ? { query } : {}),
      ...(type === 'movie' || type === 'tv' ? { type } : {}),
      ...(chips.length ? { chips } : {}),
      ...(traits.length ? { traits } : {}),
      ...(namedOrder(order) ? { order } : {}),
    };
  }
  if (first === 'watchlist' && !second) {
    const year = params.get('year') ?? '';
    return { page: 'watchlist', ...(/^(\d{4}|unknown)$/.test(year) ? { year } : {}) };
  }
  for (const tab of TABS) if (first === tab && !second) return { page: tab };
  const id = identifier(second);
  const play = params.get('play') === '1';
  const source = params.get('source') ?? '';
  const playback = play
    ? { play: true as const, ...(source && source.length <= 4_096 ? { filename: source } : {}) }
    : params.get('trailer') === '1'
      ? { trailer: true as const }
      : {};
  if (first === 'movie' && id) return { page: 'title', type: 'movie', id, ...playback };
  if (first === 'tv' && id) {
    const season = seasonParam(params.get('season'));
    const episode = season !== undefined ? seasonParam(params.get('episode')) : undefined;
    return {
      page: 'title',
      type: 'tv',
      id,
      ...(season !== undefined ? { season } : {}),
      ...(episode !== undefined ? { episode } : {}),
      ...playback,
    };
  }
  if (first === 'person' && id) return { page: 'person', id };
  if (first === 'service') {
    const [, provider, country] = /^(\d+)-([A-Za-z]{2})(?:-[^/]*)?$/.exec(second ?? '') ?? [];
    const numeric = Number(provider);
    if (provider && country && Number.isInteger(numeric) && numeric > 0)
      return { page: 'service', id: numeric, country: country.toUpperCase() };
  }
  return { page: 'library' };
}

/** Where a route lives. The one place a path is built, so `parseRoute` is the only place one is read. */
export function routePath(route: Route): string {
  switch (route.page) {
    case 'library':
      return '/';
    case 'search':
      return searchHref(route.query, route);
    case 'people':
      return peopleHref(route);
    case 'title':
      return titleHref(route);
    case 'addon':
      return addonContentHref(
        route.identity,
        route.videoId ? { content: route.identity, id: route.videoId } : undefined,
      );
    case 'person':
      return `/person/${route.id}`;
    case 'service':
      return serviceHref(route.id, route.country);
    case 'watchlist':
      return watchlistHref(route.year);
    default:
      return `/${route.page}`;
  }
}

/**
 * A service's link, named where the name is known: `/service/8-us-netflix`.
 *
 * The country is part of the address, not a preference read at the other end: a catalogue is licensed per country, so
 * `/service/8-us` and `/service/8-fi` are different places and have to be linkable as such.
 */
export const serviceHref = (id: number, country: string, name?: string) => {
  const named = slug(name);
  return `/service/${id}-${country.toLowerCase()}${named ? `-${named}` : ''}`;
};

/** The Watchlist page, with Watched showing one year: `/watchlist?year=2019`. */
export const watchlistHref = (year?: string) => (year ? `/watchlist?year=${year}` : '/watchlist');

/**
 * A title's link, named where the name is known: `/movie/550-fight-club`. A series' can name the season to open
 * on, and an episode of it to bring into view: `/tv/61859-the-night-manager?season=2&episode=3`.
 */
export const titleHref = (title: {
  type: MediaType;
  id: number;
  title?: string;
  season?: number;
  episode?: number;
  play?: boolean;
  filename?: string;
  trailer?: boolean;
}) => {
  const name = slug(title.title);
  const named = (n: number | undefined) => seasonParam(String(n)) !== undefined;
  const params: string[] = [];
  if (title.type === 'tv' && named(title.season)) {
    params.push(`season=${title.season}`);
    if (named(title.episode)) params.push(`episode=${title.episode}`);
  }
  if (title.trailer) params.push('trailer=1');
  else if (title.play) {
    params.push('play=1');
    if (title.filename) params.push(`source=${encodeURIComponent(title.filename)}`);
  }
  const query = params.length ? `?${params.join('&')}` : '';
  return `/${title.type === 'tv' ? 'tv' : 'movie'}/${title.id}${name ? `-${name}` : ''}${query}`;
};

/**
 * Where an addon catalog's title opens: the addon's own detail when it declares `meta` for it, else the Den title
 * page of the TMDB id it names. Anything else opens the addon detail page too, which looks the title up by its IMDb
 * id or shows what the catalog said about it (`AddonDetail`).
 */
export function addonItemHref(addon: ReadAddon, item: CatalogItem): string {
  if (declaresMeta(addon, item.identity)) return addonContentHref(item.identity);
  const title = addonDenTitle(item.identity, item.external);
  return title?.tmdb
    ? titleHref({ type: title.type, id: title.tmdb, title: item.name })
    : addonContentHref(item.identity);
}

export const personHref = (id: number, name?: string) => {
  const slugged = slug(name);
  return `/person/${id}${slugged ? `-${slugged}` : ''}`;
};

/**
 * Search carries its query and what it is browsing, so a result page or an Explore view can be linked, kept, or
 * reloaded and still be the same.
 */
export function searchHref(query: string, { type, chips = [] }: Explore = {}): string {
  const facets = chips.filter((id) => FACET.test(id));
  const params = [
    query.trim() ? `q=${encodeURIComponent(query)}` : '',
    type ? `type=${type}` : '',
    facets.length ? `c=${facets.join(',')}` : '',
  ].filter(Boolean);
  return params.length ? `/search?${params.join('&')}` : '/search';
}

/** People's address: what it is browsing, so a view of it can be linked and Back takes back the last pick. */
export function peopleHref({
  query = '',
  type,
  chips = [],
  traits = [],
  order,
}: PeopleView = {}): string {
  const valid = (ids: string[]) => ids.filter((id) => FACET.test(id));
  const [facets, picked] = [valid(chips), valid(traits)];
  const params = [
    query.trim() ? `q=${encodeURIComponent(query)}` : '',
    type ? `type=${type}` : '',
    facets.length ? `c=${facets.join(',')}` : '',
    picked.length ? `t=${picked.join(',')}` : '',
    order && namedOrder(order) ? `order=${order}` : '',
  ].filter(Boolean);
  return params.length ? `/people?${params.join('&')}` : '/people';
}

/**
 * The path an old `#…` link means, or null if it isn't one.
 *
 * Den Web addressed its pages by fragment until 0.67.0, so links shared before then — and any bookmark — still
 * arrive that way. They are answered once, at startup, by rewriting the address; `#pair=…` is deliberately not
 * a route and falls through to the pairing screen that reads it.
 */
export function legacyPath(hash: string): string | null {
  const fragment = hash.replace(/^#/, '');
  if (!fragment || fragment.includes('=')) return null;
  const [page, ...rest] = fragment.split('/');
  if (page === 'library') return '/';
  if (page === 'search') return '/search';
  for (const tab of TABS) if (page === tab && rest.length === 0) return `/${tab}`;
  const id = identifier(rest[1]);
  if (page === 'title' && (rest[0] === 'movie' || rest[0] === 'tv') && id)
    return `/${rest[0]}/${id}`;
  const person = identifier(rest[0]);
  if (page === 'person' && person) return `/person/${person}`;
  return null;
}
