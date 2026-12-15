// Browse rows from atlas (`/index/row/<type>.json`): its labels' moods and subgenres, and its plot facets — how a story
// ends, when it is set, how it is told — alone or together. They cut across genre ("slow-burn and bleak" is a
// thriller, a western and a horror film) and say what TMDB's lists can't. Rows only: atlas describes a fraction of
// what it holds, so a row lists what it knows, and nothing here is ever used to hide a title. Subgenres the TMDB
// recipe rows already show (Heist, Zombie, Spy…) aren't repeated here.

import type { RowDef } from './catalog';
import type { ExploreType, MediaType, Title } from './library';
import type { ContentServiceClientPort } from './contentServiceClient';

type Where = Record<string, string>;
interface AtlasRow {
  id: string;
  title: string;
  where: Where;
  genres?: number[];
}

const mood = (label: string): Where => ({ mood: label });
const subgenre = (label: string): Where => ({ subgenre: label });

/**
 * The film rows, strongest first: moods and subgenres from the labels, which know every film, among the plot facets,
 * which know a few thousand — endings, eras and the shape of the telling are the axes they are surest of, pacing only
 * in pairs with a tone.
 */
const FILM_ROWS: AtlasRow[] = [
  {
    id: 'mood-mind-bending',
    title: 'Mind-Bending',
    where: mood('Mind-bending'),
    genres: [878, 53, 9648],
  },
  // atlas's `unhappy` is tragic and bittersweet together.
  { id: 'plot-unhappy', title: 'Not a Happy Ending', where: { ending: 'unhappy' }, genres: [18] },
  {
    id: 'mood-feel-good',
    title: 'Feel-Good Movies',
    where: mood('Feel-good'),
    genres: [35, 10751, 10749],
  },
  {
    id: 'plot-slow-bleak',
    title: 'Slow-Burn and Bleak',
    where: { pacing: 'slow-burn', tone: 'bleak' },
    genres: [18, 53],
  },
  {
    id: 'subgenre-psychological-thriller',
    title: 'Psychological Thrillers',
    where: subgenre('Psychological Thriller'),
    genres: [53, 9648],
  },
  {
    id: 'mood-twist-ending',
    title: 'Twist Endings',
    where: mood('Twist-ending'),
    genres: [53, 9648],
  },
  // atlas's own axes, not the old `structure` it resolves them from: the counts' canonical address names these.
  { id: 'plot-nonlinear', title: 'Told Out of Order', where: { chronology: 'nonlinear' } },
  { id: 'mood-tearjerker', title: 'Tearjerkers', where: mood('Tearjerker'), genres: [18, 10749] },
  {
    id: 'subgenre-supernatural-horror',
    title: 'Supernatural Horror',
    where: subgenre('Supernatural Horror'),
    genres: [27, 9648],
  },
  {
    id: 'plot-ambiguous',
    title: 'Endings Left for You to Decide',
    where: { ending: 'ambiguous' },
    genres: [18, 9648],
  },
  { id: 'mood-quirky', title: 'Quirky and Offbeat', where: mood('Quirky/Offbeat'), genres: [35] },
  {
    id: 'subgenre-dark-comedy',
    title: 'Dark Comedies',
    where: subgenre('Dark Comedy'),
    genres: [35, 80],
  },
  { id: 'plot-framed', title: 'Stories Within Stories', where: { chronology: 'framed' } },
  { id: 'mood-visually-stunning', title: 'Visually Stunning', where: mood('Visually-stunning') },
  {
    id: 'subgenre-whodunit',
    title: 'Whodunits',
    where: subgenre('Whodunit/Murder Mystery'),
    genres: [9648, 80],
  },
  {
    id: 'plot-slow-melancholy',
    title: 'Slow-Burn and Melancholy',
    where: { pacing: 'slow-burn', tone: 'melancholy' },
    genres: [18],
  },
  { id: 'subgenre-art-house', title: 'Art House', where: subgenre('Art House'), genres: [18] },
  { id: 'plot-single-day', title: 'Over a Single Day', where: { timespan: 'single-day' } },
  {
    id: 'mood-thought-provoking',
    title: 'Thought-Provoking',
    where: mood('Thought-provoking'),
    genres: [18, 878],
  },
  {
    id: 'plot-person-vs-nature',
    title: 'Against Nature',
    where: { conflict: 'person-vs-nature' },
    genres: [12, 53],
  },
  { id: 'subgenre-neo-noir', title: 'Neo-Noir', where: subgenre('Neo-Noir'), genres: [80, 53] },
  {
    id: 'plot-19th-century',
    title: 'Set in the 19th Century',
    where: { era: '19th-century' },
    genres: [36, 18],
  },
  { id: 'subgenre-cult', title: 'Cult Classics', where: subgenre('Cult') },
  {
    id: 'plot-near-future',
    title: 'Set in the Near Future',
    where: { era: 'near-future' },
    genres: [878, 53],
  },
  { id: 'subgenre-survival', title: 'Survival', where: subgenre('Survival'), genres: [53, 12] },
  {
    id: 'plot-single-location',
    title: 'All in One Place',
    where: { scope: 'single-location' },
    genres: [53, 9648],
  },
  {
    id: 'subgenre-political',
    title: 'Political Movies',
    where: subgenre('Political'),
    genres: [18, 53, 36],
  },
  { id: 'plot-satirical', title: 'Satire', where: { tone: 'satirical' }, genres: [35] },
  {
    id: 'subgenre-folk-horror',
    title: 'Folk Horror',
    where: subgenre('Folk Horror'),
    genres: [27, 9648],
  },
  { id: 'plot-road', title: 'On the Road', where: { setting: 'road' }, genres: [12, 18] },
  {
    id: 'subgenre-found-footage',
    title: 'Found Footage',
    where: subgenre('Found Footage'),
    genres: [27, 53],
  },
  { id: 'plot-space', title: 'Set in Space', where: { setting: 'space' }, genres: [878, 12] },
  {
    id: 'subgenre-body-horror',
    title: 'Body Horror',
    where: subgenre('Body Horror'),
    genres: [27, 878],
  },
  { id: 'plot-dreamlike', title: 'Dreamlike', where: { tone: 'dreamlike' }, genres: [14, 18] },
  { id: 'subgenre-giallo', title: 'Giallo', where: subgenre('Giallo'), genres: [27, 9648, 53] },
  {
    id: 'plot-medieval',
    title: 'Medieval',
    where: { era: 'medieval' },
    genres: [36, 12, 14],
  },
  { id: 'mood-cozy', title: 'Cozy', where: mood('Cozy'), genres: [35, 10751] },
];

/**
 * The series rows: the labels, and of the plot facets only the combined unhappy ending — the single-value facets
 * still describe too few series to fill a row.
 */
const SERIES_ROWS: AtlasRow[] = [
  { id: 'mood-bingeable', title: 'Bingeable', where: mood('Bingeable') },
  {
    id: 'mood-dark-gritty',
    title: 'Dark and Gritty Series',
    where: mood('Dark & Gritty'),
    genres: [80, 18],
  },
  {
    id: 'mood-feel-good',
    title: 'Feel-Good Series',
    where: mood('Feel-good'),
    genres: [35, 10751],
  },
  {
    id: 'subgenre-whodunit',
    title: 'Whodunits',
    where: subgenre('Whodunit/Murder Mystery'),
    genres: [9648, 80],
  },
  {
    id: 'mood-mind-bending',
    title: 'Mind-Bending',
    where: mood('Mind-bending'),
    genres: [10765, 9648],
  },
  {
    id: 'subgenre-period-drama',
    title: 'Period Dramas',
    where: subgenre('Historical/Period Drama'),
    genres: [18],
  },
  { id: 'mood-quirky', title: 'Quirky and Offbeat', where: mood('Quirky/Offbeat'), genres: [35] },
  {
    id: 'subgenre-psychological-thriller',
    title: 'Psychological Thrillers',
    where: subgenre('Psychological Thriller'),
    genres: [9648, 80, 18],
  },
  {
    id: 'mood-tense',
    title: 'Edge of Your Seat',
    where: mood('Tense/Edge-of-seat'),
    genres: [80, 9648, 10759],
  },
  {
    id: 'subgenre-police-procedural',
    title: 'Police Procedurals',
    where: subgenre('Police Procedural'),
    genres: [80, 9648],
  },
  {
    id: 'mood-comfort-watch',
    title: 'Comfort Watches',
    where: mood('Comfort-watch'),
    genres: [35, 10751],
  },
  {
    id: 'subgenre-dark-comedy',
    title: 'Dark Comedies',
    where: subgenre('Dark Comedy'),
    genres: [35, 80],
  },
  {
    id: 'mood-slow-burn',
    title: 'Slow-Burn Series',
    where: mood('Slow-burn'),
    genres: [18, 9648],
  },
  {
    id: 'subgenre-superhero',
    title: 'Superhero Series',
    where: subgenre('Superhero'),
    genres: [10759, 10765],
  },
  {
    id: 'mood-thought-provoking',
    title: 'Thought-Provoking',
    where: mood('Thought-provoking'),
    genres: [18, 10765],
  },
  {
    id: 'subgenre-spy',
    title: 'Spy and Espionage',
    where: subgenre('Spy/Espionage'),
    genres: [10759, 80, 10768],
  },
  { id: 'mood-wholesome', title: 'Wholesome', where: mood('Wholesome'), genres: [35, 10751] },
  {
    id: 'subgenre-medical-drama',
    title: 'Medical Dramas',
    where: subgenre('Medical Drama'),
    genres: [18],
  },
  {
    id: 'subgenre-coming-of-age',
    title: 'Coming-of-Age',
    where: subgenre('Coming-of-Age'),
    genres: [18, 35],
  },
  {
    id: 'subgenre-time-travel',
    title: 'Time Travel',
    where: subgenre('Time Travel'),
    genres: [10765, 9648],
  },
  { id: 'mood-tearjerker', title: 'Tearjerkers', where: mood('Tearjerker'), genres: [18] },
  { id: 'plot-unhappy', title: 'Not a Happy Ending', where: { ending: 'unhappy' }, genres: [18] },
  {
    id: 'subgenre-serial-killer',
    title: 'Serial Killers',
    where: subgenre('Serial Killer'),
    genres: [80, 9648],
  },
  {
    id: 'subgenre-political',
    title: 'Political Series',
    where: subgenre('Political'),
    genres: [10768, 18],
  },
  {
    id: 'subgenre-legal',
    title: 'Legal Dramas',
    where: subgenre('Legal/Courtroom Drama'),
    genres: [18, 80],
  },
  { id: 'mood-cozy', title: 'Cozy', where: mood('Cozy'), genres: [35, 10751] },
  {
    id: 'subgenre-dystopian',
    title: 'Dystopian',
    where: subgenre('Dystopian/Post-Apocalyptic'),
    genres: [10765, 18],
  },
  { id: 'mood-visually-stunning', title: 'Visually Stunning', where: mood('Visually-stunning') },
  {
    id: 'subgenre-supernatural-horror',
    title: 'Supernatural Horror',
    where: subgenre('Supernatural Horror'),
    genres: [10765, 9648],
  },
  { id: 'subgenre-narco', title: 'Narco Series', where: subgenre('Narco'), genres: [80, 18] },
  {
    id: 'subgenre-mockumentary',
    title: 'Mockumentaries',
    where: subgenre('Mockumentary'),
    genres: [35],
  },
];

/** One of atlas's rows as titles; also the cards its filter's `titles.json` answers with. */
export function titlesOf(body: unknown): Title[] {
  const titles = (body as { titles?: unknown } | null)?.titles;
  if (!Array.isArray(titles)) return [];
  return (titles as Record<string, unknown>[]).flatMap((t): Title[] => {
    const type = t.type === 'series' ? 'tv' : t.type === 'movie' ? 'movie' : null;
    if (!type || typeof t.id !== 'number' || typeof t.title !== 'string') return [];
    return [
      {
        type,
        id: t.id,
        title: t.title,
        posterPath: typeof t.posterPath === 'string' ? t.posterPath : undefined,
        year: typeof t.year === 'number' ? t.year : undefined,
        genreIds: Array.isArray(t.genreIds)
          ? t.genreIds.filter((g): g is number => typeof g === 'number')
          : undefined,
        originalLanguage: typeof t.originalLanguage === 'string' ? t.originalLanguage : undefined,
        imdbId: typeof t.imdbId === 'string' ? t.imdbId : undefined,
        primaryGenreName:
          typeof t.primaryGenre === 'string' && t.primaryGenre ? t.primaryGenre : undefined,
        likely: t.likely === true ? true : undefined,
      },
    ];
  });
}

/**
 * What atlas row `id` (its own id, `mood-feel-good`) asks atlas for: `{ mood: 'Feel-good' }`. Under All, a film row's
 * or else a series row's: one id asks the same of both.
 */
export const atlasWhere = (type: ExploreType, id: string): Where | undefined =>
  type === 'all'
    ? (atlasWhere('movie', id) ?? atlasWhere('tv', id))
    : (type === 'tv' ? SERIES_ROWS : FILM_ROWS).find((row) => row.id === id)?.where;

/** Stable presentation labels for Explore chips; asking provider data still requires `atlasRows`. */
export const atlasRowLabels = (type: MediaType): Array<Pick<AtlasRow, 'id' | 'title'>> =>
  (type === 'tv' ? SERIES_ROWS : FILM_ROWS).map(({ id, title }) => ({ id, title }));

/** atlas's rows for a browse screen of `type`, from atlas at `base`. */
export function atlasRows(content: ContentServiceClientPort, type: MediaType): RowDef[] {
  return (type === 'tv' ? SERIES_ROWS : FILM_ROWS).map(({ id, title, where, genres }) => ({
    id: `atlas-${id}-${type}`,
    title,
    ...(genres ? { affinity: { group: 'atlas', genres: [...genres] } } : {}),
    load: async (page) => {
      const result = await content.query({
        kind: 'atlas.row',
        type,
        where,
        page,
      });
      if (result.titles.state === 'ready') return result.titles.value;
      if (result.titles.state === 'absent' || result.titles.state === 'not-configured') return [];
      throw new Error('atlas browse row is unavailable');
    },
  }));
}
