// The library as the web shows it — the record log's rows (`applyLog`), named from TMDB — and the TV's own rules
// for its Watchlist and Continue Watching rows (LibraryStore, EpisodeProgressStore and ContinueWatchingRow.list),
// so the web shows the same rows in the same order.

import { WATCHED } from './actions';
import { inPolicySlices, syncPolicy, type PolicySliceOptions } from './syncCore';
import { ensureDeferredSyncPolicy } from './syncLoader';
import { isDocument, wellFormed, type EpisodeRow, type Row } from './wire';

export type MediaType = 'movie' | 'tv';
/** What Explore browses and atlas's filter answers for: one type, or films and series together. */
export type ExploreType = MediaType | 'all';
export type PosterRatingSource = 'tmdb' | 'justwatch-imdb';

export interface Title {
  type: MediaType;
  id: number;
  title: string;
  posterPath?: string;
  /**
   * Art for a title TMDB has no poster path for here, as a whole URL: atlas's service catalogs carry one per title,
   * keyed by IMDb id, which reaches titles its own dataset does not hold. Only ever set from such a catalog, and only
   * ever used when `posterPath` is absent, so TMDB stays the art everywhere it can be.
   */
  posterUrl?: string;
  /** Available in discovery results, before the full detail request finishes. */
  backdropPath?: string;
  year?: number;
  /** The full release date (`YYYY-MM-DD`) where TMDB gave one: a year can't tell last month from last January. */
  releaseDate?: string;
  rating?: number;
  /** Provenance for the score on this card. Atlas carries JustWatch's IMDb score; TMDB carries its own. */
  ratingSource?: PosterRatingSource;
  /** How many votes that rating rests on — a 9.4 from eleven people is not a recommendation. */
  votes?: number;
  /** TMDB's popularity: how much attention it is getting now, which an unreleased title can have and a rating
      can't measure. The billboard uses it to tell an awaited film from an untracked micro-release. */
  popularity?: number;
  /** Where it was made (ISO-3166 alpha-2). A better reading of "Nordic" than the language is: the region's
      co-productions are routinely in two or three languages, and often in English. */
  countries?: string[];
  /** Its director and the top of its billing, by TMDB person id: the people a household follows are a taste of
      their own, and the one signal that crosses genres. */
  people?: number[];
  /** The TMDB collection a movie belongs to (from a detail fetch), so search can group a franchise. */
  collectionId?: number;
  /** What the TV's hide rules look at (`prefs.ts`): TMDB genre ids, original language, the adult flag. */
  genreIds?: number[];
  /**
   * The corpus's narrative primary genre ("Crime", "Coming-of-Age"), when the row that supplied this card
   * knew it — an atlas row or query does, TMDB does not. It answers what TMDB's `genreIds` cannot: which of
   * a title's genres it actually IS, rather than which it merely carries. Undefined is normal and means
   * "fall back to the rarity heuristic", not "no genre" — atlas describes 47,618 titles and TMDB has
   * millions, so anything outside the corpus has none.
   */
  primaryGenreName?: string;
  /** Atlas's tentative plot-facet tier: the card matches, but not through a publication-gated confident value. */
  likely?: boolean;
  originalLanguage?: string;
  adult?: boolean;
  /** Its IMDb id where whatever named it said so — scout keys availability by it, so no lookup is needed. */
  imdbId?: string;
  /**
   * When it arrives on a streaming service, or leaves one — epoch milliseconds, from atlas's chart (`denAt`, which
   * is in seconds). Only its leaving and coming charts carry one, and nothing else can: TMDB has no arrival date,
   * so without this a row of what is coming can be ordered only by the order it was sent in.
   */
  arrivesAt?: number;
  /** Which services a pooled row found it on, named for the card's caption ("Netflix", "Max"). */
  services?: string[];
}

/**
 * A poster's year line, which also says a series is one: "2019 · 4 seasons", "2019 · 12 episodes" for a single
 * season, or "2019 · Series" where its season layout is not known here. A film's is its year alone. Specials
 * (season 0) and seasons TMDB lists with no episodes yet are not counted.
 *
 * `lead` stands in for the year where a row says something more useful in its place — the service a pooled row
 * found the title on: "Netflix · 4 seasons", "Netflix · Series", a film's "Netflix".
 */
export function yearCaption(title: Title, shape?: Shape, lead?: string): string | undefined {
  const year = lead ?? (title.year ? String(title.year) : undefined);
  if (title.type !== 'tv') return year;
  const seasons = shape ? [...shape.counts].filter(([season, n]) => season > 0 && n > 0) : [];
  const episodes = seasons.length === 1 ? seasons[0]![1] : 0;
  const size =
    seasons.length > 1
      ? `${seasons.length} seasons`
      : episodes
        ? `${episodes} episode${episodes === 1 ? '' : 's'}`
        : 'Series';
  return year ? `${year} · ${size}` : size;
}

/** A poster's short second line, including Atlas's confidence tier when the card came from a plot-facet answer. */
export function titleCaption(
  title: Title,
  caption?: string,
  shape?: Shape,
  lead?: string,
): string | undefined {
  const ordinary = caption ?? yearCaption(title, shape, lead);
  return (
    [ordinary, title.likely ? 'Likely match' : undefined].filter(Boolean).join(' · ') || undefined
  );
}

type Status = 'none' | 'watchlist' | 'inProgress' | 'watched';

export interface LibraryRecord {
  title: Title;
  status: Status;
  progress: number;
  progressAt: number;
  /** The resume point in seconds, where the device that wrote it knew it. */
  seconds?: number;
  playing?: boolean;
  /** The stamp device id of the device that wrote the resume point. */
  progressBy?: string;
  addedAt: number;
  deleted: boolean;
}

export interface Mark {
  type: string;
  id: number;
  season: number;
  episode: number;
  fraction: number;
  updatedAt: number;
  seconds?: number;
  playing?: boolean;
  /** The stamp device id of the device that wrote it. */
  updatedBy?: string;
  /** Which viewing of the episode the mark sits in (its progress's `viewing`); above 0 it was watched and started again. */
  viewing?: number;
  title: string;
  posterPath?: string;
  voteAverage: number;
}

/** A series' season layout, which Continue Watching needs to find the next episode. */
export interface Shape {
  /** Episode count per season. */
  counts: Map<number, number>;
  lastAired?: { season: number; episode: number };
}

export interface Library {
  records: LibraryRecord[];
  marks: Mark[];
  /**
   * Episodes known to be watched with no time behind it — a tracker import, written with the zero stamp.
   *
   * Apart from `marks` deliberately, and the TV keeps them apart for the same reason: such a bit says only
   * "this was watched". It is not a resume position and it carries no stamp to compare, so storing it as a
   * mark would put a fraction of 1 at the epoch into the history, where every later comparison reads real
   * progress as the older side. By `markKey`. Optional, so a library built before this stays valid.
   */
  flags?: Map<string, { type: string; id: number; season: number; episode: number }>;
  /** By `type:id`. */
  shapes: Map<string, Shape>;
  dismissed: Map<string, number>;
}

/**
 * What the shared policy says one episode row means for what we already hold (`episode_mark`).
 *
 * An action rather than a mark, because the TV and the web store watch state differently and neither shape
 * belongs in the policy: `clear` hold nothing, `keep` what is held still wins, `flag` watched but timeless,
 * `replace` take the row's figures.
 */
type EpisodeAction =
  | { action: 'clear' | 'keep' | 'flag' }
  | { action: 'replace'; fraction: number; at: number; seconds?: number };

/**
 * What Continue Watching should do with one series (`continue_entry`).
 *
 * `code` is what to branch on; `reason` is prose for whoever reads a log. Matching the prose is how a
 * dismissed series was once put back on the row. `episode` is null exactly when the action is `none`.
 */
type ContinueAnswer = {
  action: 'resume' | 'next' | 'start' | 'upcoming' | 'none';
  code: string;
  episode: { season: number; episode: number } | null;
  fraction: number;
  /** For `upcoming`: the calendar day (`YYYY-MM-DD`) the episode comes out. */
  date?: string;
  reason: string;
};

/**
 * When the followed series' episodes come out, as `continue_entry` weighs them for a series caught up to its newest
 * aired episode: den-atlas's dated episodes by series key (`tv:1399`), and the viewer's calendar day they are
 * counted from.
 */
export interface ContinueAiring {
  today: string;
  series: ReadonlyMap<
    string,
    { episodes: ReadonlyArray<{ season: number; episode: number; date: string }>; ended: boolean }
  >;
}

export interface ContinueEntry {
  title: Title;
  /** 0…1 into the movie or episode. */
  fraction: number;
  /** The episode to resume or start next, for a series. */
  episode?: { season: number; episode: number };
  /** Where it was last playing, in seconds, and when that was written (epoch ms): `livePosition`. */
  seconds?: number;
  /** Explicit state at `at`; absent for legacy rows whose movement is inferred. */
  playing?: boolean;
  at?: number;
  /** The episode and fraction that supplied a live position, when Continue Watching offers another episode. */
  liveEpisode?: { season: number; episode: number };
  liveFraction?: number;
  /** The name the device that wrote `seconds` gives itself in `set:devices`. */
  device?: string;
  /** The stable id of the device that wrote `seconds`; transport controls use identity, never its label. */
  deviceId?: string;
  /** This device wrote `seconds`: its own playback, never a reason to pull the library faster. */
  here?: true;
  /** The series has a new episode out (`withNewEpisodes`): drawn first, with a "New" badge. */
  isNew?: true;
  /** Caught up, waiting for `episode`: the calendar day (`YYYY-MM-DD`) it comes out. */
  upcoming?: string;
}

/** A Continue Watching decision before the title's late TMDB display fields are laid over it. */
export interface ContinueCandidate extends Omit<
  ContinueEntry,
  'title' | 'device' | 'deviceId' | 'here'
> {
  ref: Pick<Title, 'type' | 'id'>;
  /** The stamp device id that wrote `seconds`, which the library service names (`device`). */
  by?: string;
  /** A started series takes its display from its latest mark; a bare flag and a film take it from the record. */
  display: 'mark' | 'record';
}

/** An `airing` observation as `ContinueProjector.setAiring` takes it. */
export function continueAiring(observed: {
  today: string;
  series: ReadonlyArray<{
    title: { type: string; id: number };
    episodes: ReadonlyArray<{ season: number; episode: number; date: string }>;
    ended: boolean;
  }>;
}): ContinueAiring {
  return {
    today: observed.today,
    series: new Map(
      observed.series.map(({ title, episodes, ended }) => [titleKey(title), { episodes, ended }]),
    ),
  };
}

export function emptyLibrary(): Library {
  return { records: [], marks: [], flags: new Map(), shapes: new Map(), dismissed: new Map() };
}

export const titleKey = (t: { type: string; id: number }) => `${t.type}:${t.id}`;

/**
 * The record log's rows applied to `library`; the log's state wins. Rows carry no display, so a title arrives
 * unnamed until `untitled` and `withDisplay` fill it in from TMDB.
 *
 * **Requires an initialised sync core**, because it asks the shared policy what each row means. That holds in
 * the app by construction rather than by care: `LibraryLog.open()` awaits `ensureSyncPolicy()`, so a log
 * cannot exist before the core does, and this is only ever called with one. Anything that builds a log by
 * hand — a test fixture — must await it first, or every call here throws "Sync core is not initialized".
 * It is called from a `$derived`, which cannot await, so there is nowhere to fix this further down.
 */
export function applyLog(library: Library, rows: Row[]): Library {
  const fold = new LibraryFold(library);
  for (const row of rows) fold.add(row);
  return fold.finish();
}

/** The same fold as `applyLog`, staged across browser tasks and published only after it is complete. */
export async function applyLogInSlices(
  library: Library,
  rows: Row[],
  options?: PolicySliceOptions,
): Promise<Library | null> {
  if (options?.shouldContinue && !options.shouldContinue()) return null;
  const { applyRowsInWorker } = await import('./libraryWorkerClient');
  const projected = await applyRowsInWorker(library, rows);
  if (projected) return options?.shouldContinue?.() === false ? null : projected;
  const fold = new LibraryFold(library);
  function* steps() {
    for (const row of rows) {
      if (!wellFormed(row)) continue;
      yield () => fold.add(row);
    }
  }
  const completed = await inPolicySlices(steps(), (step) => step(), options);
  return completed ? fold.finish() : null;
}

class LibraryFold {
  private readonly records: Map<string, LibraryRecord>;
  private readonly dismissed: Map<string, number>;
  private readonly marks: Map<string, Mark>;
  // A mark of each series, for the display a new episode mark borrows: scanning every mark per episode row was
  // quadratic in a long watch history.
  private readonly seriesMarks: Map<string, Mark>;
  private readonly flags: Map<
    string,
    { type: string; id: number; season: number; episode: number }
  >;
  private readonly resets = new Map<string, number>();

  constructor(private readonly library: Library) {
    this.records = new Map(library.records.map((r) => [titleKey(r.title), r]));
    this.dismissed = new Map(library.dismissed);
    this.marks = new Map(library.marks.map((m) => [markKey(m), m]));
    this.seriesMarks = new Map(library.marks.map((m) => [titleKey(m), m]));
    this.flags = new Map(library.flags ?? []);
  }

  add(row: Row): void {
    const { records, dismissed, marks, seriesMarks, flags, resets } = this;
    if (row.kind === 'set' || isDocument(row) || !wellFormed(row)) return;
    if (row.title.type !== 'movie' && row.title.type !== 'tv') return;
    const key = titleKey(row.title);
    if (row.kind === 'ep') {
      const episode = episodeRef(row);
      // What a row means for what we hold is the shared policy's to decide, so the TV and the web cannot
      // drift on it — above all on the zero stamp, which says "watched, time unknown". Written here as a
      // mark it became a fraction of 1 stamped at the epoch, and every later comparison then read real
      // progress as the older side, which is the opposite of what the stamp is for (wire/library-v2.md §3).
      //
      // Authoritative: `rows()` hands us one merged row per name out of the log's own store, so a row IS the
      // record rather than a claim about it, and there is nothing for it to outrank.
      const held = marks.get(markKey(episode));
      const decided = episodeAction(row, held);
      if (decided.action === 'clear') {
        marks.delete(markKey(episode));
        flags.delete(markKey(episode));
      } else if (decided.action === 'flag') {
        flags.set(markKey(episode), episode);
      } else if (decided.action === 'replace') {
        const mark = markFromEpisode(row, decided, held ?? seriesMarks.get(key));
        marks.set(markKey(episode), mark);
        seriesMarks.set(key, mark);
        // Real progress supersedes a timeless bit for the same episode.
        flags.delete(markKey(episode));
      }
      return;
    }
    if (row.kind !== 'rec') return;
    if (row.episodesReset) resets.set(key, row.episodesReset[0]);
    records.set(key, {
      title: records.get(key)?.title ?? { type: row.title.type, id: row.title.id, title: '' },
      status: row.status.value,
      progress: row.resume.value,
      progressAt: row.resume.at[0],
      ...(row.resume.seconds !== undefined ? { seconds: row.resume.seconds } : {}),
      ...(row.resume.playing !== undefined ? { playing: row.resume.playing } : {}),
      ...(row.resume.at[2] ? { progressBy: row.resume.at[2] } : {}),
      addedAt: row.addedAt,
      deleted: row.deleted.value,
    });
    if (row.dismissed.value)
      dismissed.set(key, Math.max(dismissed.get(key) ?? -Infinity, row.dismissed.at[0]));
  }

  finish(): Library {
    // A whole series un-watched: every episode progress from before it goes.
    for (const [key, mark] of this.marks) {
      const reset = this.resets.get(titleKey(mark));
      if (reset !== undefined && mark.updatedAt <= reset) this.marks.delete(key);
    }
    // And every timeless bit for it, whenever it was learned. A flag has no stamp to compare, so it can never
    // lose the test above — and a series un-watched while fabricated "watched" bits survive would offer them
    // again on the next pull, and go on doing so forever.
    for (const [key, flag] of this.flags) {
      if (this.resets.has(titleKey(flag))) this.flags.delete(key);
    }
    return {
      ...this.library,
      records: [...this.records.values()],
      marks: [...this.marks.values()],
      flags: this.flags,
      dismissed: this.dismissed,
    };
  }
}

export const markKey = (m: { type: string; id: number; season: number; episode: number }) =>
  `${m.type}:${m.id}:${m.season}:${m.episode}`;

const ahead = (a: { season: number; episode: number }, b: { season: number; episode: number }) =>
  a.season > b.season || (a.season === b.season && a.episode > b.episode);

const episodeRef = (row: EpisodeRow) => ({
  type: row.title.type,
  id: row.title.id,
  season: row.season,
  episode: row.episode,
});

// What the policy said of a row held against no mark, by row. A projected row is never changed, and a held document
// hands the same row objects to every fold, so a repeat Home read asks den-core once per episode, not once per read
// (a call each through the wasm2js core on the slowest TVs). A row changes by being replaced, which is a new key.
const unheld = new WeakMap<EpisodeRow, EpisodeAction>();

function episodeAction(row: EpisodeRow, held?: Mark): EpisodeAction {
  const known = held ? undefined : unheld.get(row);
  if (known) return known;
  const decided = syncPolicy<EpisodeAction>({
    op: 'episode_mark',
    row,
    mark: held ? { fraction: held.fraction, at: held.updatedAt } : null,
    authoritative: true,
  });
  if (!held) unheld.set(row, decided);
  return decided;
}

function markFromEpisode(
  row: EpisodeRow,
  decided: Extract<EpisodeAction, { action: 'replace' }>,
  display?: Mark,
): Mark {
  return {
    type: row.title.type,
    id: row.title.id,
    season: row.season,
    episode: row.episode,
    fraction: decided.fraction,
    updatedAt: decided.at,
    ...(decided.seconds !== undefined ? { seconds: decided.seconds } : {}),
    ...(row.progress.playing !== undefined ? { playing: row.progress.playing } : {}),
    ...(row.progress.at[2] ? { updatedBy: row.progress.at[2] } : {}),
    ...(row.progress.viewing ? { viewing: row.progress.viewing } : {}),
    title: display?.title ?? '',
    posterPath: display?.posterPath,
    voteAverage: display?.voteAverage ?? 0,
  };
}

type Flag = NonNullable<Library['flags']> extends Map<string, infer F> ? F : never;

/**
 * Three summaries per series, because the policy asks three different questions of them and conflating any
 * two is a defect one of the clients actually shipped: where a resume would go (the mark touched last), where
 * the viewer last finished (the latest FINISHED mark, which is not the same episode, nor the furthest: a rewatch
 * continues from itself), and how far a timeless bit says it was watched. Watching E1–E4 and then opening E5 for
 * two seconds leaves the newest mark on E5 below the floor, and reading that alone drops a series being actively
 * watched.
 *
 * Maps keep first-insertion order, which is the order series first appeared in.
 */
export class ContinueSummaries {
  readonly latest = new Map<string, Mark>();
  readonly finished = new Map<string, Mark>();
  readonly flagged = new Map<string, Flag>();

  constructor(library?: Library) {
    for (const mark of library?.marks ?? []) this.addMark(mark);
    for (const flag of library?.flags?.values() ?? []) this.addFlag(flag);
  }

  addMark(mark: Mark): void {
    if (mark.type !== 'tv') return;
    const key = titleKey(mark);
    const current = this.latest.get(key);
    if (!current || mark.updatedAt > current.updatedAt) this.latest.set(key, mark);
    const front = this.finished.get(key);
    if (
      mark.fraction >= WATCHED &&
      (!front ||
        mark.updatedAt > front.updatedAt ||
        (mark.updatedAt === front.updatedAt && ahead(mark, front)))
    )
      this.finished.set(key, mark);
  }

  addFlag(flag: Flag): void {
    if (flag.type !== 'tv') return;
    const key = titleKey(flag);
    const front = this.flagged.get(key);
    if (!front || ahead(flag, front)) this.flagged.set(key, flag);
  }

  /**
   * Fold one episode row, as the shared policy decides it. A season document's rows are authoritative and unique
   * by episode, so a season streams straight into the summaries without ever being a `Library` of every mark. A
   * series reset (`resetAt`) drops what `applyLog` would: marks at or before it, and every timeless flag.
   */
  addEpisode(row: EpisodeRow, resetAt?: number): void {
    const decided = episodeAction(row);
    if (decided.action === 'replace' && decided.at > (resetAt ?? -Infinity))
      this.addMark(markFromEpisode(row, decided));
    else if (decided.action === 'flag' && resetAt === undefined) this.addFlag(episodeRef(row));
  }

  /** The smallest ordinary `Library` on which Continue's shared policy makes the same decisions. */
  compact(records: LibraryRecord[] = [], dismissed: Library['dismissed'] = new Map()): Library {
    const { latest, finished, flagged } = this;
    const active = new Set([...latest.keys(), ...flagged.keys()]);
    const kept = records.filter((record) => {
      if (record.deleted) return false;
      const key = titleKey(record.title);
      if (record.title.type === 'movie') return record.status === 'inProgress';
      return (
        record.title.type === 'tv' &&
        active.has(key) &&
        (record.status === 'watched' || flagged.has(key))
      );
    });
    const live = new Set([...kept.map((record) => titleKey(record.title)), ...active]);
    // A series marked Seen as a whole is followed with no episode of it watched (den-core `new_episodes`): its
    // dismissal is what takes it off Coming up.
    for (const record of records)
      if (!record.deleted && record.title.type === 'tv' && record.status === 'watched')
        live.add(titleKey(record.title));
    return {
      records: kept,
      marks: [...latest].flatMap(([key, newest]) => {
        const front = finished.get(key);
        return front && markKey(front) !== markKey(newest) ? [newest, front] : [newest];
      }),
      flags: new Map([...flagged.values()].map((flag) => [markKey(flag), flag] as const)),
      shapes: new Map(),
      dismissed: new Map([...dismissed].filter(([key]) => live.has(key))),
    };
  }
}

/**
 * Titles with no display yet: the ones the rows would show, and series that only episode progress names.
 *
 * Watched titles are named too, though no row lists them. What has been watched is the only record of what this
 * viewer likes — its genres and its language are the whole taste signal — and an unnamed record carries neither.
 * Leaving them out let the billboard fill with horror and action for a household that watches Nordic crime.
 */
export function untitled(library: Library): { type: MediaType; id: number }[] {
  const refs = new Map<string, { type: MediaType; id: number }>();
  for (const r of library.records) {
    const wanted = r.status === 'watchlist' || r.status === 'inProgress' || r.status === 'watched';
    if (!r.deleted && r.title.title === '' && wanted) {
      refs.set(titleKey(r.title), { type: r.title.type, id: r.title.id });
    }
  }
  for (const m of library.marks) {
    if (m.title === '' && (m.type === 'movie' || m.type === 'tv'))
      refs.set(titleKey(m), { type: m.type, id: m.id });
  }
  return [...refs.values()];
}

/** Whether one exact title would be returned by `untitled`, without enumerating the whole library. */
export function hasUntitledTitle(library: Library, ref: { type: MediaType; id: number }): boolean {
  for (const record of library.records) {
    if (
      record.title.type === ref.type &&
      record.title.id === ref.id &&
      !record.deleted &&
      record.title.title === '' &&
      (record.status === 'watchlist' ||
        record.status === 'inProgress' ||
        record.status === 'watched')
    )
      return true;
  }
  return library.marks.some(
    (mark) =>
      mark.type === ref.type &&
      mark.id === ref.id &&
      mark.title === '' &&
      (mark.type === 'movie' || mark.type === 'tv'),
  );
}

export function withDisplay(library: Library, titles: Title[]): Library {
  const byKey = new Map(titles.map((t) => [titleKey(t), t]));
  return {
    ...library,
    records: library.records.map((r) => ({ ...r, title: byKey.get(titleKey(r.title)) ?? r.title })),
    marks: library.marks.map((m) => {
      const t = m.title === '' ? byKey.get(titleKey(m)) : undefined;
      return t ? { ...m, title: t.title, posterPath: t.posterPath, voteAverage: t.rating ?? 0 } : m;
    }),
  };
}

/** Newest additions first, as the TV lists them. A title with no display yet waits, as on the TV. */
export function watchlist(library: Library): Title[] {
  return library.records
    .filter((r) => !r.deleted && r.status === 'watchlist' && r.title.title !== '')
    .sort((a, b) => b.addedAt - a.addedAt)
    .map((r) => r.title);
}

/**
 * The Watchlist page's billboard: what the page lists under Watchlist, newest addition first. A series with an
 * episode seen (`seen`, by `type:id`) is under way, so it is in Continue Watching rather than here.
 */
export function watchlistSlides(
  library: Library,
  seen: ReadonlyMap<string, readonly unknown[]>,
): Title[] {
  return watchlist(library).filter((title) => !seen.get(titleKey(title))?.length);
}

/** What the library says of a title, for the mark in its poster's corner. */
export type Standing = 'watched' | 'watchlist' | 'inProgress';

/**
 * Every title the library has a standing for, by `titleKey`: its record's status, and a series with episode
 * progress as in progress unless the series is watched. The TV's PosterCard marks the same three.
 */
export function standings(library: Library): Map<string, Standing> {
  const out = new Map<string, Standing>();
  for (const mark of library.marks) out.set(titleKey(mark), 'inProgress');
  for (const record of library.records) {
    if (record.deleted || record.status === 'none') continue;
    const key = titleKey(record.title);
    // A watchlisted series already being watched reads as in progress.
    if (record.status === 'watchlist' && out.has(key)) continue;
    out.set(key, record.status);
  }
  return out;
}

/**
 * Whether this exact film or episode has been watched, by its own mark — never the series' standing
 * (`standings`), which is a whole-series record and says nothing about one episode still downloading. What
 * `download_prune`'s `watched` input (den-spec library-v4 §17) must be built from, so a series finished last
 * season doesn't prune this season's downloads before anyone has watched them.
 */
export function contentWatched(
  library: Library,
  content: { type: MediaType; id: number; season?: number; episode?: number },
): boolean {
  if (content.type === 'tv' && content.season !== undefined && content.episode !== undefined) {
    const key = markKey({
      type: content.type,
      id: content.id,
      season: content.season,
      episode: content.episode,
    });
    if (library.marks.some((m) => m.fraction >= WATCHED && markKey(m) === key)) return true;
    return [...(library.flags?.values() ?? [])].some((f) => markKey(f) === key);
  }
  const record = library.records.find((r) => !r.deleted && titleKey(r.title) === titleKey(content));
  return record?.status === 'watched';
}

/** A series' seasons with their episode counts, in watching order: Specials last. */
const seasonsInOrder = (shape: Shape) =>
  [...shape.counts.entries()].sort(
    ([a], [b]) => (a === 0 ? Infinity : a) - (b === 0 ? Infinity : b),
  );

/**
 * The episode after `at` in the layout and whether it has aired, as den-core's `episode_after` decides it for every
 * client: Specials are never next, so a finale has none, and a listed episode not yet out is `next` with `aired`
 * false. The rule is in the deferred module, which the page loads here on first use.
 */
export async function episodeAfter(
  at: { season: number; episode: number },
  shape: Shape,
  lastAired: Shape['lastAired'],
): Promise<{ next: { season: number; episode: number } | null; aired: boolean }> {
  await ensureDeferredSyncPolicy();
  return syncPolicy({
    op: 'episode_after',
    seasons: [...shape.counts].map(([season, episodes]) => ({ season, episodes })),
    last_aired: lastAired ?? null,
    at: { season: at.season, episode: at.episode },
  });
}

export function isAired(
  at: { season: number; episode: number },
  lastAired: Shape['lastAired'],
): boolean {
  if (!lastAired || lastAired.season <= 0) return true;
  return (
    at.season < lastAired.season ||
    (at.season === lastAired.season && at.episode <= lastAired.episode)
  );
}

/** Each season with episodes, Specials last, and how many of them have aired through `lastAired`. */
export function airedSeasons(
  shape: Shape,
  lastAired: Shape['lastAired'],
): { number: number; aired: number }[] {
  return seasonsInOrder(shape)
    .filter(([, count]) => count > 0)
    .map(([number, count]) => ({
      number,
      aired:
        !lastAired || lastAired.season <= 0 || number < lastAired.season
          ? count
          : number === lastAired.season
            ? Math.min(count, lastAired.episode)
            : 0,
    }));
}

/** `continue_entries`: each series' `continue_entry` input, answered in order in one call. */
type ContinueDecision = (series: Record<string, unknown>[]) => ContinueAnswer[];

/** The series a projection asks about, by key, each answered once (`ContinueProjector`'s memo). */
type ContinueDecide = (
  asked: ReadonlyArray<readonly [string, Record<string, unknown>]>,
) => ContinueAnswer[];

export type SeriesRef = { type: 'tv'; id: number };
/** A series' ref from its `titleKey` (`tv:1399`). */
const seriesRef = (key: string): SeriesRef => ({ type: 'tv', id: Number(key.slice(3)) });

/**
 * The policy half of Continue Watching. Title names arrive in small TMDB batches, but they cannot change which
 * episode den-core chooses. Keeping these decisions by series means one late name or shape does not replay the
 * policy for every series in the library during Svelte's next flush.
 */
export class ContinueProjector {
  private decisions = new Map<string, { input: string; answer: ContinueAnswer }>();
  private library?: Library;
  /** A value snapshot: callers often rebuild the Map, and metadata code is allowed to mutate its Shape objects. */
  private shapes = new Map<string, Shape>();
  private series = new Map<string, Omit<Library, 'shapes' | 'dismissed'>>();
  private seriesOrder: string[] = [];
  private seriesCandidates = new Map<string, ContinueCandidate>();
  private movies: ContinueCandidate[] = [];
  /** Each entry's time in the row's newest-first order: a series' latest mark, a film's resume. */
  private activity = new Map<string, number>();
  private candidates: ContinueCandidate[] = [];
  /** The release dates `continue_entry` weighs (`setAiring`), and the series whose dates changed since last asked. */
  private airing?: ContinueAiring;
  private airingChanged = new Set<string>();

  constructor(
    private readonly decide: ContinueDecision = (series) =>
      syncPolicy<ContinueAnswer[]>({ op: 'continue_entries', series }),
  ) {}

  /**
   * Each asked series' answer: the one kept for it when its input is unchanged, else den-core's, every changed series
   * in one `continue_entries` call.
   */
  private answers(
    asked: ReadonlyArray<readonly [string, Record<string, unknown>]>,
    live?: Set<string>,
  ): ContinueAnswer[] {
    const answers: (ContinueAnswer | undefined)[] = [];
    const missing: { at: number; key: string; input: string; request: Record<string, unknown> }[] =
      [];
    asked.forEach(([key, request], at) => {
      live?.add(key);
      const input = JSON.stringify(request);
      const known = this.decisions.get(key);
      if (known?.input === input) answers.push(known.answer);
      else {
        answers.push(undefined);
        missing.push({ at, key, input, request });
      }
    });
    if (missing.length) {
      const decided = this.decide(missing.map(({ request }) => request));
      missing.forEach(({ at, key, input }, i) => {
        const answer = decided[i]!;
        this.decisions.set(key, { input, answer });
        answers[at] = answer;
      });
    }
    return answers as ContinueAnswer[];
  }

  /**
   * The followed series' release dates from now on. Returns whether any series' dates, or the day they are counted
   * from, changed: those series are decided again on the next projection.
   */
  setAiring(airing: ContinueAiring): boolean {
    const previous = this.airing;
    const keys = new Set([...airing.series.keys(), ...(previous?.series.keys() ?? [])]);
    for (const key of keys) {
      const before = previous?.series.get(key);
      const after = airing.series.get(key);
      if (
        (before || after) &&
        (previous?.today !== airing.today || JSON.stringify(before) !== JSON.stringify(after))
      )
        this.airingChanged.add(key);
    }
    this.airing = airing;
    return this.airingChanged.size > 0;
  }

  project(library: Library): ContinueCandidate[] {
    const previous = this.library;
    if (
      previous &&
      previous.records === library.records &&
      previous.marks === library.marks &&
      previous.flags === library.flags &&
      previous.dismissed === library.dismissed
    ) {
      const changes = changedShapes(this.shapes, library.shapes);
      for (const key of this.airingChanged) changes.add(key);
      this.airingChanged.clear();
      return this.projectKnownShapeChanges(library, changes);
    }
    this.airingChanged.clear();

    const live = new Set<string>();
    const candidates = continueCandidates(
      library,
      (asked) => this.answers(asked, live),
      this.airing,
    );
    for (const key of this.decisions.keys()) if (!live.has(key)) this.decisions.delete(key);
    this.rememberProjection(library, candidates);
    return candidates;
  }

  /**
   * The series watched up to their newest aired episode, as den-core last answered them (`continue_entry` code
   * `finished` or `not_aired`): off the row with nothing to offer yet, and caught up. What following a series off
   * the row rests on (den-core `new_episodes`).
   */
  caughtUp(): SeriesRef[] {
    const out: SeriesRef[] = [];
    for (const [key, { answer }] of this.decisions)
      if (key.startsWith('tv:') && (answer.code === 'finished' || answer.code === 'not_aired'))
        out.push(seriesRef(key));
    return out;
  }

  /**
   * The series taken off Continue Watching since last watched (`dismissed_at` at or after the latest mark, as
   * den-core weighs it): not followed until they are watched again.
   */
  dismissed(): SeriesRef[] {
    const out: SeriesRef[] = [];
    for (const [key, at] of this.library?.dismissed ?? []) {
      if (!key.startsWith('tv:')) continue;
      let latest = -Infinity;
      for (const mark of this.series.get(key)?.marks ?? [])
        latest = Math.max(latest, mark.updatedAt);
      if (at >= latest) out.push(seriesRef(key));
    }
    return out;
  }

  /**
   * Re-project only series whose episode layout changed. Records and watch state are immutable between ordinary
   * metadata batches, so rebuilding their summaries (and every unrelated den-core request) would be pure overhead.
   * `project` selects this path for production callers; the explicit change set remains useful to callers that
   * already know what arrived, and is checked against the snapshot so an omitted removal cannot leave stale output.
   */
  projectShapeChanges(library: Library, changed: ReadonlySet<string>): ContinueCandidate[] {
    const previous = this.library;
    if (
      !previous ||
      previous.records !== library.records ||
      previous.marks !== library.marks ||
      previous.flags !== library.flags ||
      previous.dismissed !== library.dismissed
    )
      return this.project(library);
    const changes = new Set([
      ...changed,
      ...changedShapes(this.shapes, library.shapes),
      ...this.airingChanged,
    ]);
    this.airingChanged.clear();
    return this.projectKnownShapeChanges(library, changes);
  }

  private projectKnownShapeChanges(
    library: Library,
    changes: ReadonlySet<string>,
  ): ContinueCandidate[] {
    if (!changes.size) {
      this.library = library;
      return this.candidates;
    }
    // Every changed series' plan first, so their decisions are one `continue_entries` call.
    const plans: { key: string; plan: ReturnType<typeof continuePlan> }[] = [];
    for (const key of changes) {
      const current = library.shapes.get(key);
      if (current) this.shapes.set(key, copyShape(current));
      else this.shapes.delete(key);
      const held = this.series.get(key);
      if (!held) continue;
      const dismissed = library.dismissed.get(key);
      const one: Library = {
        ...held,
        shapes: current ? new Map([[key, current]]) : new Map(),
        dismissed: dismissed === undefined ? new Map() : new Map([[key, dismissed]]),
      };
      plans.push({ key, plan: continuePlan(one, this.airing) });
    }
    const answers = this.answers(plans.flatMap(({ plan }) => plan.asked));
    let at = 0;
    for (const { key, plan } of plans) {
      const candidate = plan.finish(answers.slice(at, (at += plan.asked.length)))[0];
      if (candidate) this.seriesCandidates.set(key, candidate);
      else this.seriesCandidates.delete(key);
    }
    this.library = library;
    this.candidates = newestFirst(
      [...this.seriesOrder.flatMap((key) => this.seriesCandidates.get(key) ?? []), ...this.movies],
      this.activity,
    );
    return this.candidates;
  }

  private rememberProjection(library: Library, candidates: ContinueCandidate[]): void {
    const buckets = new Map<string, Omit<Library, 'shapes' | 'dismissed'>>();
    const bucket = (key: string) => {
      let found = buckets.get(key);
      if (!found) {
        found = { records: [], marks: [], flags: new Map() };
        buckets.set(key, found);
      }
      return found;
    };
    for (const record of library.records) bucket(titleKey(record.title)).records.push(record);
    const latest = new Map<string, number>();
    for (const mark of library.marks) {
      const key = titleKey(mark);
      bucket(key).marks.push(mark);
      if (mark.type !== 'tv') continue;
      latest.set(key, Math.max(latest.get(key) ?? -Infinity, mark.updatedAt));
    }
    const flagged = new Set<string>();
    for (const [mark, flag] of library.flags ?? []) {
      const key = titleKey(flag);
      bucket(key).flags!.set(mark, flag);
      if (flag.type === 'tv') flagged.add(key);
    }
    this.seriesOrder = [...new Set([...latest.keys(), ...flagged])].sort(
      (a, b) => (latest.get(b) ?? -Infinity) - (latest.get(a) ?? -Infinity),
    );
    this.series = new Map(this.seriesOrder.map((key) => [key, bucket(key)]));
    const seriesKeys = new Set(this.seriesOrder);
    this.seriesCandidates = new Map(
      candidates.flatMap((candidate) => {
        const key = titleKey(candidate.ref);
        return seriesKeys.has(key) ? [[key, candidate] as const] : [];
      }),
    );
    this.movies = candidates.filter((candidate) => !seriesKeys.has(titleKey(candidate.ref)));
    const progressAt = new Map(
      library.records.map((record) => [titleKey(record.title), record.progressAt]),
    );
    this.activity = new Map([
      ...this.movies.map((movie) => {
        const key = titleKey(movie.ref);
        return [key, progressAt.get(key) ?? -Infinity] as const;
      }),
      ...this.seriesOrder.map((key) => [key, latest.get(key) ?? -Infinity] as const),
    ]);
    this.library = library;
    this.shapes = copyShapes(library.shapes);
    this.candidates = candidates;
  }
}

function copyShape(shape: Shape): Shape {
  return {
    counts: new Map(shape.counts),
    ...(shape.lastAired ? { lastAired: { ...shape.lastAired } } : {}),
  };
}

function copyShapes(shapes: ReadonlyMap<string, Shape>): Map<string, Shape> {
  return new Map([...shapes].map(([key, shape]) => [key, copyShape(shape)]));
}

function sameShape(left: Shape | undefined, right: Shape | undefined): boolean {
  if (!left || !right) return left === right;
  if (
    left.lastAired?.season !== right.lastAired?.season ||
    left.lastAired?.episode !== right.lastAired?.episode ||
    left.counts.size !== right.counts.size
  )
    return false;
  for (const [season, episodes] of left.counts)
    if (right.counts.get(season) !== episodes) return false;
  return true;
}

function changedShapes(
  previous: ReadonlyMap<string, Shape>,
  current: ReadonlyMap<string, Shape>,
): Set<string> {
  const changed = new Set<string>();
  for (const [key, shape] of current) if (!sameShape(previous.get(key), shape)) changed.add(key);
  for (const key of previous.keys()) if (!current.has(key)) changed.add(key);
  return changed;
}

/** Started series (the episode to resume or start next), then in-progress movies, before display fields arrive. */
function continueCandidates(
  library: Library,
  decide: ContinueDecide,
  airing?: ContinueAiring,
): ContinueCandidate[] {
  const plan = continuePlan(library, airing);
  return plan.finish(decide(plan.asked));
}

/**
 * `continueCandidates` in two halves: the series to ask den-core about (`asked`, each by key), and the candidates from
 * its answers in the same order (`finish`). Several plans' asks go to den-core in one call.
 */
function continuePlan(
  library: Library,
  airing?: ContinueAiring,
): {
  asked: (readonly [string, Record<string, unknown>])[];
  finish: (answers: readonly ContinueAnswer[]) => ContinueCandidate[];
} {
  const dismissedSince = (key: string, activity: number) =>
    (library.dismissed.get(key) ?? -Infinity) >= activity;
  const records = new Map(
    library.records
      .filter((record) => !record.deleted)
      .map((record) => [titleKey(record.title), record]),
  );
  const watchedTitles = new Set(
    [...records].flatMap(([key, record]) => (record.status === 'watched' ? [key] : [])),
  );
  const { latest, finished, flagged } = new ContinueSummaries(library);
  const position = (at?: { season: number; episode: number }) =>
    at ? { season: at.season, episode: at.episode } : null;
  const finishedAt = (at?: Mark) =>
    at ? { season: at.season, episode: at.episode, at: at.updatedAt } : null;

  // A series known only through a flag has no time behind it, so it has no place in an order built on when
  // things were watched: it sorts last among the series rather than claiming the top.
  const series = [...new Set([...latest.keys(), ...flagged.keys()])].sort(
    (a, b) => (latest.get(b)?.updatedAt ?? -Infinity) - (latest.get(a)?.updatedAt ?? -Infinity),
  );
  const pending: { key: string; ref: Pick<Title, 'type' | 'id'>; mark?: Mark }[] = [];
  const asked: (readonly [string, Record<string, unknown>])[] = [];
  for (const key of series) {
    const mark = latest.get(key);
    const flag = flagged.get(key);
    // A series known only through a bare watched flag has no mark to identify it, so the flag itself (or its record)
    // does. Display fields are deliberately not inspected here: a late name changes presentation, not this policy decision.
    const ref = mark
      ? { type: mark.type as MediaType, id: mark.id }
      : flag
        ? { type: flag.type as MediaType, id: flag.id }
        : records.get(key)?.title;
    if (!ref || (ref.type !== 'movie' && ref.type !== 'tv')) continue;
    const shape = library.shapes.get(key);
    const dated = airing?.series.get(key);
    pending.push({ key, ref, mark });
    asked.push([
      key,
      {
        mark: mark
          ? {
              season: mark.season,
              episode: mark.episode,
              fraction: mark.fraction,
              at: mark.updatedAt,
              viewing: mark.viewing ?? 0,
            }
          : null,
        finished: finishedAt(finished.get(key)),
        flag: position(flagged.get(key)),
        seasons: [...(shape?.counts ?? new Map())].map(([season, episodes]) => ({
          season,
          episodes,
        })),
        last_aired: shape?.lastAired ?? null,
        dismissed_at: library.dismissed.get(key) ?? null,
        title_watched: watchedTitles.has(key),
        ...(dated && airing
          ? { airing: dated.episodes, today: airing.today, ended: dated.ended }
          : {}),
      },
    ]);
  }

  const finish = (answers: readonly ContinueAnswer[]): ContinueCandidate[] => {
    const seen = new Set<string>();
    const entries: ContinueCandidate[] = [];
    const activity = new Map<string, number>();
    pending.forEach(({ key, ref, mark }, i) => {
      // Branch on `code`, never on `reason`: matching the prose swallowed "dismissed" once and put a dismissed
      // series back on the row.
      const answer = answers[i]!;
      if (answer.action === 'none' || !answer.episode || seen.has(key)) return;
      seen.add(key);
      activity.set(key, mark?.updatedAt ?? -Infinity);
      // Continue Watching may already offer the next episode while the TV is still playing the opening or ending
      // of this one. Keep that policy answer in `episode`/`fraction`, but carry the latest physical position beside
      // it so the live clock never disappears merely because the resume policy crossed one of its thresholds.
      const positioned = mark?.seconds !== undefined;
      entries.push({
        ref,
        display: mark ? 'mark' : 'record',
        fraction: answer.fraction,
        episode: answer.episode,
        ...(answer.action === 'upcoming' && answer.date ? { upcoming: answer.date } : {}),
        ...(positioned
          ? {
              seconds: mark.seconds,
              ...(mark.playing !== undefined ? { playing: mark.playing } : {}),
              at: mark.updatedAt,
              liveEpisode: { season: mark.season, episode: mark.episode },
              liveFraction: mark.fraction,
              ...(mark.updatedBy ? { by: mark.updatedBy } : {}),
            }
          : {}),
      });
    });

    const movies = library.records
      .filter((r) => !r.deleted && r.status === 'inProgress' && r.title.type === 'movie')
      .sort((a, b) => b.progressAt - a.progressAt);
    for (const record of movies) {
      const key = titleKey(record.title);
      if (dismissedSince(key, record.progressAt) || seen.has(key)) continue;
      seen.add(key);
      activity.set(key, record.progressAt);
      entries.push({
        ref: record.title,
        display: 'record',
        fraction: record.progress,
        ...(record.seconds !== undefined
          ? {
              seconds: record.seconds,
              ...(record.playing !== undefined ? { playing: record.playing } : {}),
              at: record.progressAt,
              ...(record.progressBy ? { by: record.progressBy } : {}),
            }
          : {}),
      });
    }
    return newestFirst(entries, activity);
  };
  return { asked, finish };
}

/**
 * Series and films in one order, latest first (den-spec assistant-v1 §15 `continue`): a series at its latest mark, a
 * film at its resume. A series known only by a flag has no time and comes last. The sort is stable, so a tie keeps the
 * order the entries came in.
 */
function newestFirst(
  entries: ContinueCandidate[],
  activity: ReadonlyMap<string, number>,
): ContinueCandidate[] {
  const at = (entry: ContinueCandidate) => activity.get(titleKey(entry.ref)) ?? -Infinity;
  return entries.sort((a, b) => (at(a) === at(b) ? 0 : at(a) > at(b) ? -1 : 1));
}

/** Lay late title names and artwork over policy decisions, dropping entries that are not named yet. */
export function nameContinueCandidates(
  candidates: readonly ContinueCandidate[],
  library: Library,
): ContinueEntry[] {
  const records = new Map(library.records.map((record) => [titleKey(record.title), record.title]));
  const marks = new Map<string, { title: Title; updatedAt: number }>();
  for (const mark of library.marks) {
    const key = titleKey(mark);
    const current = marks.get(key);
    if (!current || mark.updatedAt > current.updatedAt)
      marks.set(key, {
        title: {
          type: mark.type as MediaType,
          id: mark.id,
          title: mark.title,
          posterPath: mark.posterPath,
          rating: mark.voteAverage,
        },
        updatedAt: mark.updatedAt,
      });
  }
  return candidates.flatMap(({ ref, display, by, ...entry }) => {
    const title = display === 'mark' ? marks.get(titleKey(ref))?.title : records.get(titleKey(ref));
    return title?.title ? [{ ...entry, title, ...(by ? { deviceId: by } : {}) }] : [];
  });
}

/** Started series (the episode to resume or start next), then in-progress movies, newest first. */
export function continueWatching(library: Library): ContinueEntry[] {
  return nameContinueCandidates(new ContinueProjector().project(library), library);
}
