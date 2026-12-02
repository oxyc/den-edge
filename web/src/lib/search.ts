// Den's text search. atlas answers a query in one request (`/index/query`): the people it names, then titles, facets,
// labels and plot ranked together; TMDB only draws what atlas has no picture of. An atlas without that route leaves
// search to the lanes below, ported from the TV's TMDBDiscovery.searchStream so the web answers a query the way the
// TV does. A strong facet ("spanish series", "80s korean horror") browses the facet lane. Otherwise the first paint is
// TMDB — a trailing "(1999)" routed to a year-scoped search, the singular/plural variant appended, a top person hit
// expanded into their films — with the exact title promoted; then semantic hits fold in, and the exact title leads
// the titles similar to it. The TV's on-device indexes are atlas here: its fuzzy title index leads the first paint,
// as the TV's does. Every source is best-effort except TMDB's multi search, whose failure still leaves the title
// index and the semantic tail, as on the TV.

import type { MediaType, Title } from './library';

export interface Ref {
  type: MediaType;
  id: number;
}

export interface Person {
  id: number;
  name: string;
  profilePath?: string;
  /** The titles they are known for, by name, where a list of people says (People's grid). */
  knownFor?: string[];
}

/** `awaiting`: a title the content worker sent before its poster was looked for (`awaitingPicture` on the wire). */
export type Hit =
  { kind: 'title'; title: Title; awaiting?: true } | { kind: 'person'; person: Person };

export interface FacetAnswer {
  /** What atlas read in the query; null when it names no facet. */
  facet: {
    mediaType: MediaType | null;
    country: string | null;
    decade: number | null;
    leftover: string;
  } | null;
  /** The matching titles, a leftover theme ranked to the front. */
  titles: Ref[];
}

export interface QueryAnswer {
  /** The people the query names, most credited first. */
  people: Person[];
  /** Titles, facets, labels, plot facets, those people's titles and the plot vectors, ranked together. */
  titles: Title[];
  /** Whether atlas matched the query to a title or a person by name, rather than only by theme. */
  named: boolean;
}

export interface SearchSources {
  /** atlas's search in one request (`/index/query`), drawn from what atlas holds. Rejects when it can't answer. */
  query(query: string): Promise<QueryAnswer>;
  /** A person as TMDB draws them, with their photo. */
  person(id: number): Promise<Person | null>;
  /** atlas's fuzzy title index — the TV's on-device one: typo-tolerant, popularity-ranked, movies and series. */
  titles(query: string): Promise<Ref[]>;
  /** TMDB /search/multi in TMDB's order; rejects when TMDB can't answer. */
  multi(query: string): Promise<Hit[]>;
  /** Exact matches from that release year, movies then series. */
  byYear(query: string, year: number): Promise<Title[]>;
  /** A person's own films and series, most notable first, cameos left out. */
  notableFilms(personId: number): Promise<Title[]>;
  semantic(query: string): Promise<Ref[]>;
  facets(query: string): Promise<FacetAnswer>;
  similar(ref: Ref): Promise<Ref[]>;
  /** The posters, ratings and votes den-edge already holds for these titles, in one request (`titleMetadata`). */
  shared(titles: Title[]): Promise<Title[]>;
  title(ref: Ref): Promise<Title | null>;
}

/** The TV's hydration caps: 16 title-index hits, 12 for the semantic and similar tails, 50 for the facet lane. */
const TITLE_LIMIT = 16;
/**
 * Titles shown before their pictures were looked for. A card without a poster is normally blank and hidden
 * (`isHidden`); one of these is waiting for its poster, and shows its name meanwhile.
 */
const awaiting = new WeakSet<Title>();
export const awaitingPicture = (title: Title): boolean => awaiting.has(title);
const TAIL_LIMIT = 12;
const FACET_LIMIT = 50;

export const hitKey = (hit: Hit) =>
  hit.kind === 'person' ? `person-${hit.person.id}` : `${hit.title.type}-${hit.title.id}`;

const titleHit = (title: Title): Hit => ({ kind: 'title', title });

function dedupe(hits: Hit[]): Hit[] {
  const seen = new Set<string>();
  return hits.filter((hit) => {
    const key = hitKey(hit);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * NFC-composed, whitespace collapsed, and a trailing "(YYYY)" taken out as the year: TMDB's multi search finds
 * nothing for "Title (Year)" and ignores a year parameter. A year that is part of the title stays.
 */
export function normalizeQuery(query: string): { text: string; year?: number } {
  const composed = query.normalize('NFC');
  const match = /\((\d{4})\)\s*$/.exec(composed);
  const year = match ? Number(match[1]) : undefined;
  const text = composed
    .replace(/\s*\(\d{4}\)\s*$/, '')
    .split(/\s+/)
    .filter(Boolean)
    .join(' ');
  return year !== undefined && year >= 1900 && year <= 2099 ? { text, year } : { text };
}

/** The last word toggled between singular and plural, for words of four letters or more. */
export function pluralVariant(query: string): string | undefined {
  const words = query.split(' ');
  const last = words.at(-1);
  if (!last || last.length < 4) return undefined;
  words[words.length - 1] = last.endsWith('s') ? last.slice(0, -1) : `${last}s`;
  return words.join(' ');
}

/**
 * Case- and accent-folded, punctuation and whitespace collapsed to single spaces, a leading English article
 * dropped — so "matrix" is the exact title "The Matrix", and "2001 a space odyssey" is "2001: A Space Odyssey".
 */
export function foldedTitle(text: string): string {
  let folded = text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
  for (const article of ['the ', 'an ', 'a ']) {
    if (folded.startsWith(article)) {
      folded = folded.slice(article.length);
      break;
    }
  }
  return folded;
}

/**
 * `hits` followed by each `approved` title whose folded name contains the query's and is not already among them: a
 * Kid's own approved titles, which need no atlas to be found. The Apple apps' `TitleSearchEngine.withApprovedMatches`.
 * A query shorter than two characters adds none.
 */
export function withApprovedMatches(hits: Hit[], approved: readonly Title[], query: string): Hit[] {
  const needle = foldedTitle(normalizeQuery(query).text);
  if (needle.length < 2) return hits;
  return dedupe([
    ...hits,
    ...approved.filter((title) => foldedTitle(title.title).includes(needle)).map(titleHit),
  ]);
}

/**
 * Whether typing `query` is an explicit request for this title — not a theme or a browse — so it must be found
 * even past the household's hidden-language, hidden-genre and anime filters (`prefs.isHidden`'s `query` option).
 * It never reaches past the adult flag, the poster/year floors, or the parental ceiling, which live outside this
 * check entirely and are never this lenient.
 *
 * A direct match is the folded query equal to the folded name or one of the folded `alternativeTitles` (the hit's
 * known AKAs, when it carries any) at any length, or a folded prefix of the name at four folded characters or
 * more — long enough that it isn't still an abbreviation guess ("fau" for "Fauda").
 */
export function isDirectMatch(
  title: Title,
  query: string,
  alternativeTitles: readonly string[] = [],
): boolean {
  const q = foldedTitle(query);
  if (!q) return false;
  const name = foldedTitle(title.title);
  if (q === name || alternativeTitles.some((aka) => foldedTitle(aka) === q)) return true;
  return q.length >= 4 && name.startsWith(q);
}

const isExact = (hit: Hit, query: string) =>
  hit.kind === 'title' && foldedTitle(hit.title.title) === foldedTitle(query);

/** Exact title matches moved to the front, in order; nothing moves when none matches. */
export function promoteExact(hits: Hit[], query: string): Hit[] {
  if (!foldedTitle(query)) return hits;
  const exact = hits.filter((h) => isExact(h, query));
  return exact.length ? [...exact, ...hits.filter((h) => !isExact(h, query))] : hits;
}

async function hydrate(refs: Ref[], limit: number, sources: SearchSources): Promise<Hit[]> {
  const titles = await Promise.all(
    refs.slice(0, limit).map((ref) => sources.title(ref).catch(() => null)),
  );
  return titles.filter((t): t is Title => t !== null).map(titleHit);
}

/**
 * The title index's hits with the franchise grouped under the top one: when it belongs to a TMDB collection, the
 * other hits from that collection move up to follow it, so "matrix" gives the films before "Matrix Dreads".
 */
async function titleIndexHits(text: string, sources: SearchSources): Promise<Hit[]> {
  const refs = await sources.titles(text).catch((): Ref[] => []);
  const hits = await hydrate(refs, TITLE_LIMIT, sources);
  const anchor = hits[0]?.kind === 'title' ? hits[0].title.collectionId : undefined;
  if (anchor === undefined) return hits;
  const inFranchise = (hit: Hit) => hit.kind === 'title' && hit.title.collectionId === anchor;
  return [...hits.filter(inFranchise), ...hits.filter((h) => !inFranchise(h))];
}

/** Year-scoped matches lead, then TMDB's own ranking, then what only the plural variant found. */
async function tmdbHits(
  text: string,
  year: number | undefined,
  sources: SearchSources,
): Promise<Hit[]> {
  const byYear =
    year === undefined ? Promise.resolve([]) : sources.byYear(text, year).catch(() => []);
  const variant = pluralVariant(text);
  const variantHits = variant ? sources.multi(variant).catch(() => []) : Promise.resolve([]);
  const primary = await sources.multi(text);
  return dedupe([...(await byYear).map(titleHit), ...primary, ...(await variantHits)]);
}

/** A person at the top leads with their notable films, so "brad pitt" shows his movies, not just a card. */
async function expandTopPerson(hits: Hit[], sources: SearchSources): Promise<Hit[]> {
  const first = hits[0];
  if (first?.kind !== 'person') return hits;
  const films = await sources.notableFilms(first.person.id).catch(() => []);
  return films.length ? dedupe([first, ...films.map(titleHit), ...hits.slice(1)]) : hits;
}

/** The exact title first, then the titles most like it, then everything else. */
async function anchorExact(fused: Hit[], query: string, sources: SearchSources): Promise<Hit[]> {
  const anchor = fused.find((h) => isExact(h, query));
  if (!anchor) return fused;
  if (anchor.kind !== 'title') return dedupe([anchor, ...fused]);
  const similar = await hydrate(
    await sources.similar(anchor.title).catch(() => []),
    TAIL_LIMIT,
    sources,
  );
  return dedupe([anchor, ...similar, ...fused]);
}

/**
 * "<facet> <person>" — "spanish series jose coronado" — is that person's work of the facet's type. Only when the
 * top multi hit is a person whose name matches the leftover, so a theme ("about a heist") isn't hijacked.
 */
async function facetPersonHits(
  leftover: string,
  mediaType: MediaType | null,
  sources: SearchSources,
) {
  const top = (await sources.multi(leftover).catch(() => []))[0];
  if (top?.kind !== 'person') return undefined;
  const [want, name] = [leftover.toLowerCase(), top.person.name.toLowerCase()];
  if (!name.includes(want) && !want.includes(name)) return undefined;
  const films = (await sources.notableFilms(top.person.id).catch(() => [])).filter(
    (t) => mediaType === null || t.type === mediaType,
  );
  return films.length ? films.map(titleHit) : undefined;
}

async function facetLane(answer: FacetAnswer, sources: SearchSources): Promise<Hit[]> {
  const leftover = answer.facet?.leftover ?? '';
  const person = leftover
    ? facetPersonHits(leftover, answer.facet?.mediaType ?? null, sources)
    : undefined;
  if (answer.titles.length === 0) return (await person) ?? [];
  const matches = await hydrate(answer.titles, FACET_LIMIT, sources);
  return dedupe((await person) ?? matches);
}

/** The browser's next paint: pictures landing before it share one repaint, and none waits past it. */
const nextFrame = () =>
  new Promise<void>((resolve) =>
    typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame(() => resolve())
      : setTimeout(resolve, 0),
  );

/**
 * atlas's answer as it is pictured: named at once — a card without a poster shows its title meanwhile — then
 * repainted as each picture lands, first from what den-edge already holds (one request), then from TMDB, one title
 * at a time, for those still without one. The grid waited for the slowest of those, measured at 1.2 s of 15 cold
 * lookups while the posters themselves took 0.17 s; now each poster shows as its own lookup answers, those landing
 * before one paint sharing it (`nextFrame`).
 *
 * The last list is the finished one: a title still without a poster is no longer waiting for one. Before it, a
 * waiting title is a copy marked `awaiting`, so the hide rules show its name rather than dropping it.
 */
async function* pictured(
  found: { people: Person[]; titles: Title[] },
  sources: SearchSources,
  signal?: AbortSignal,
): AsyncGenerator<Hit[]> {
  const waiting = new Map<number, Title>();
  found.titles.forEach((title, at) => {
    if (title.posterPath) return;
    const copy = { ...title };
    awaiting.add(copy);
    waiting.set(at, copy);
  });
  const titles = [...found.titles];
  let people: Hit[] = found.people.map((person) => ({ kind: 'person', person }));
  const hits = (last: boolean) =>
    dedupe([
      ...people,
      ...titles.map((title, at) =>
        titleHit(last || title.posterPath ? title : (waiting.get(at) ?? title)),
      ),
    ]);
  if (waiting.size) yield hits(false);

  let changed = false;
  let done = false;
  let wake = () => {};
  const landed = () => {
    changed = true;
    wake();
  };
  const all = Promise.all([
    faces(found.people, sources, signal).then((drawn) => {
      people = drawn;
      landed();
    }),
    (async () => {
      const shared = await sources.shared(found.titles).catch(() => found.titles);
      shared.forEach((title, at) => (titles[at] = title));
      landed();
      // A query typed past already has its successor asking: its pictures would only queue in front of it.
      await Promise.all(
        titles.map((title, at) =>
          title.posterPath || at >= TITLE_LIMIT || signal?.aborted
            ? undefined
            : sources.title(title).then(
                (full) => {
                  if (!full) return;
                  titles[at] = full;
                  landed();
                },
                () => {},
              ),
        ),
      );
    })(),
  ]).then(() => {
    done = true;
    wake();
  });
  while (!done) {
    await new Promise<void>((resolve) => {
      wake = resolve;
      if (changed || done) resolve();
    });
    if (done) break;
    await nextFrame();
    if (done) break;
    changed = false;
    yield hits(false);
  }
  await all;
  yield hits(true);
}

/** People atlas named, with the photo TMDB has of each; one TMDB can't draw keeps atlas's name. */
async function faces(
  people: Person[],
  sources: SearchSources,
  signal?: AbortSignal,
): Promise<Hit[]> {
  const drawn = await Promise.all(
    people.map((person) =>
      person.profilePath || signal?.aborted
        ? person
        : sources
            .person(person.id)
            .then((full) => (full ? { ...person, profilePath: full.profilePath } : person))
            .catch(() => person),
    ),
  );
  return drawn.map((person) => ({ kind: 'person', person }));
}

/**
 * Results as they improve. atlas answers the query in one request — the people it names first, then its ranking,
 * their titles among it — and TMDB draws what atlas has no picture of. atlas knows its own titles by every name
 * but the rest only by TMDB's original title ("Pernille" is "Pørni" there), and only the people its titles credit:
 * when it names nothing, TMDB's search is asked whether the query is a title or a person by name, and one it finds
 * leads; TMDB's other titles follow atlas's. An atlas without `/index/query` leaves search to the lanes it replaced
 * (`lanesStream`). Rejects only when nothing answered. `signal` says the query has been typed past: nothing more is asked of TMDB for it.
 */
export async function* searchStream(
  query: string,
  sources: SearchSources,
  signal?: AbortSignal,
): AsyncGenerator<Hit[]> {
  const { text } = normalizeQuery(query);
  if (text.length < 2) return;
  const found = await sources.query(text).catch(() => null);
  if (found === null) {
    yield* lanesStream(query, sources);
    return;
  }
  let answer: Hit[] = [];
  for await (const batch of pictured(found, sources, signal)) {
    answer = batch;
    yield batch;
  }
  if (found.named) return;
  const tmdb = await sources.multi(text).catch((): Hit[] => []);
  const byName = tmdb.filter((hit) =>
    hit.kind === 'person' ? foldedTitle(hit.person.name) === foldedTitle(text) : isExact(hit, text),
  );
  // A person by name leads with their films, then atlas's answer. Otherwise an exact title leads, atlas's answer
  // follows, and TMDB's other titles come last: atlas holds only its corpus, and a title outside it — Greetings
  // from the North, or the same film asked for by its Swedish name — is TMDB's alone. The Apple clients rank it so
  // (`TitleSearchService.searchItems`).
  const rest = byName[0]?.kind === 'person' ? [] : tmdb.filter((hit) => hit.kind === 'title');
  const fused = dedupe([...(await expandTopPerson(byName, sources)), ...answer, ...rest]);
  if (fused.length > answer.length) yield fused;
}

/** The lanes `/index/query` replaced, fused as the TV fuses them: a first paint, then the final list. */
async function* lanesStream(query: string, sources: SearchSources): AsyncGenerator<Hit[]> {
  const { text, year } = normalizeQuery(query);
  // Every source starts at once; the slow ones only stop blocking the first paint.
  const facets = sources.facets(query).catch((): FacetAnswer => ({ facet: null, titles: [] }));
  const index = titleIndexHits(text, sources);
  const tmdb = tmdbHits(text, year, sources).then((hits) => expandTopPerson(hits, sources));
  tmdb.catch(() => {}); // awaited below; this only keeps an early failure from being reported unhandled
  const semantic = sources
    .semantic(text)
    .then((refs) => hydrate(refs, TAIL_LIMIT, sources))
    .catch((): Hit[] => []);

  // A country or decade is a facet; a bare "movies" or "series" is not ("batman movies" is a title search).
  const answer = await facets;
  if (answer.facet && (answer.facet.country || answer.facet.decade)) {
    const lane = await facetLane(answer, sources);
    if (lane.length) {
      yield lane;
      return;
    }
  }

  // The first paint: the title index leads — it forgives typos — then TMDB's answer.
  const local = await index;
  // atlas's embedding index holds no titles, cast or directors, so a query that names a title or a person gets only
  // what merely sounds alike from it ("the matrix" → Marty Supreme). Its tail follows only a query nothing named.
  const named = (hits: Hit[]) =>
    hits.some((hit) => isExact(hit, text)) || hits[0]?.kind === 'person';
  let first: Hit[];
  try {
    first = dedupe([...local, ...(await tmdb)]);
  } catch (error) {
    // Search matters most when TMDB is down: the title index and the semantic tail still answer if they can.
    const tail = dedupe([...local, ...(named(local) ? [] : await semantic)]);
    if (tail.length === 0) throw error;
    yield promoteExact(tail, text);
    return;
  }
  yield promoteExact(first, text);
  yield await anchorExact(
    dedupe([...first, ...(named(first) ? [] : await semantic)]),
    text,
    sources,
  );
}
