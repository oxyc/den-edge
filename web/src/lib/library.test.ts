import { describe, expect, it } from 'vitest';
import { blankTitle, RESUME_FLOOR, WATCHED } from './actions';
import {
  airedSeasons,
  applyLog,
  applyLogInSlices,
  continueAiring,
  ContinueProjector,
  ContinueSummaries,
  continueWatching,
  contentWatched,
  emptyLibrary,
  episodeAfter,
  nameContinueCandidates,
  standings,
  titleCaption,
  watchlist,
  watchlistSlides,
  withDisplay,
  yearCaption,
  type Library,
} from './library';
import { syncPolicy } from './syncCore';
import type { Row } from './wire';

describe('poster captions', () => {
  const title = { type: 'movie' as const, id: 1, title: 'One', year: 2020 };

  it('labels a likely Atlas match beside its year or a row-specific caption', () => {
    expect(titleCaption(title)).toBe('2020');
    expect(titleCaption({ ...title, likely: true })).toBe('2020 · Likely match');
    expect(titleCaption({ ...title, likely: true }, 'Netflix')).toBe('Netflix · Likely match');
  });

  describe('a series says it is one', () => {
    const series = { type: 'tv' as const, id: 2, title: 'Two', year: 2019 };
    const shape = (counts: [number, number][]) => ({ counts: new Map(counts) });

    it('leaves a film its year alone, even when handed a layout', () => {
      expect(yearCaption(title, shape([[1, 8]]))).toBe('2020');
      expect(yearCaption({ ...title, year: undefined })).toBeUndefined();
    });

    it('counts seasons, or the episodes of its only season', () => {
      expect(
        yearCaption(
          series,
          shape([
            [1, 8],
            [2, 10],
            [3, 6],
            [4, 9],
          ]),
        ),
      ).toBe('2019 · 4 seasons');
      expect(yearCaption(series, shape([[1, 12]]))).toBe('2019 · 12 episodes');
      expect(yearCaption(series, shape([[1, 1]]))).toBe('2019 · 1 episode');
    });

    it('counts neither specials nor a season listed with no episodes yet', () => {
      expect(
        yearCaption(
          series,
          shape([
            [0, 3],
            [1, 8],
            [2, 0],
          ]),
        ),
      ).toBe('2019 · 8 episodes');
      expect(
        yearCaption(
          series,
          shape([
            [0, 3],
            [1, 8],
            [2, 10],
          ]),
        ),
      ).toBe('2019 · 2 seasons');
    });

    it('says only "Series" where no layout is known', () => {
      expect(yearCaption(series)).toBe('2019 · Series');
      expect(yearCaption(series, shape([]))).toBe('2019 · Series');
      expect(yearCaption({ ...series, year: undefined })).toBe('Series');
    });

    it('is what a poster draws without a row caption, beside a likely match', () => {
      expect(
        titleCaption(
          { ...series, likely: true },
          undefined,
          shape([
            [1, 5],
            [2, 5],
          ]),
        ),
      ).toBe('2019 · 2 seasons · Likely match');
      // A row's own caption replaces the whole line.
      expect(
        titleCaption(
          series,
          '2019 · Remake',
          shape([
            [1, 5],
            [2, 5],
          ]),
        ),
      ).toBe('2019 · Remake');
    });

    it('keeps saying so where a service name takes the year’s place', () => {
      const two = shape([
        [1, 5],
        [2, 5],
      ]);
      expect(titleCaption(series, undefined, undefined, 'Netflix')).toBe('Netflix · Series');
      expect(titleCaption(series, undefined, two, 'Netflix')).toBe('Netflix · 2 seasons');
      expect(titleCaption(series, undefined, shape([[1, 5]]), 'Netflix · Max')).toBe(
        'Netflix · Max · 5 episodes',
      );
      expect(titleCaption(title, undefined, undefined, 'Netflix')).toBe('Netflix');
      // A row with nothing to say of a title leaves its year line as it is.
      expect(titleCaption(series, undefined, undefined, undefined)).toBe('2019 · Series');
    });
  });
});

function record(
  type: 'movie' | 'tv',
  id: number,
  status: 'watchlist' | 'inProgress' | 'watched',
  opts: { progress?: number; t?: number; deleted?: boolean } = {},
) {
  const t = opts.t ?? 100;
  return {
    title: { type, id, title: `${type} ${id}`, posterPath: `/${id}.jpg`, year: 2020, rating: 7.5 },
    status,
    progress: opts.progress ?? 0,
    progressAt: t,
    addedAt: t,
    deleted: opts.deleted ?? false,
  };
}

function mark(id: number, season: number, episode: number, fraction: number, updatedAt: number) {
  return {
    type: 'tv',
    id,
    season,
    episode,
    fraction,
    updatedAt,
    title: `tv ${id}`,
    voteAverage: 8,
  };
}

const library: Library = {
  records: [
    record('movie', 10, 'watchlist', { t: 200 }),
    record('tv', 11, 'watchlist', { t: 300 }),
    record('movie', 13, 'watchlist', { t: 400, deleted: true }),
    record('movie', 12, 'inProgress', { progress: 0.3, t: 100 }),
    record('movie', 14, 'inProgress', { progress: 0.6, t: 250 }),
    record('tv', 5, 'watched'),
  ],
  marks: [
    mark(1, 1, 3, 0.4, 500), // resume S1E3
    mark(1, 1, 2, 1, 400), // older, superseded
    mark(2, 1, 10, 1, 600), // finished → next is S2E1
    mark(3, 2, 3, 1, 700), // finished the newest aired episode → drops out
    mark(4, 1, 1, 0.5, 800), // dismissed since
    mark(5, 1, 1, 0.5, 900), // the series is marked watched in the library
  ],
  shapes: new Map([
    [
      'tv:2',
      {
        counts: new Map([
          [1, 10],
          [2, 8],
        ]),
        lastAired: { season: 2, episode: 3 },
      },
    ],
    [
      'tv:3',
      {
        counts: new Map([
          [1, 10],
          [2, 3],
        ]),
        lastAired: { season: 2, episode: 3 },
      },
    ],
  ]),
  dismissed: new Map([
    ['tv:4', 850],
    ['movie:12', 150],
  ]),
};

function epRow(season: number, episode: number, value: number, at: number) {
  return {
    kind: 'ep' as const,
    schema: 2,
    title: { type: 'tv' as const, id: 7 },
    season,
    episode,
    // The zero stamp is `[0, 0, ""]`: a watched bit learned without a time (wire/library-v2.md §3).
    progress: {
      value,
      at: [at, 0, at === 0 ? '' : 'aaaa'] as [number, number, string],
      viewing: 0,
    },
  };
}

/** A folded library's marks named, as `withDisplay` would: Continue Watching lists no unnamed title. */
const withTitle = (folded: Library): Library => ({
  ...folded,
  marks: folded.marks.map((m) => ({ ...m, title: `tv ${m.id}` })),
});

describe('what each poster marks', () => {
  it('seen, on the watchlist, or being watched, by the record and by episode progress', () => {
    const marked = standings(library);
    expect(marked.get('movie:10')).toBe('watchlist');
    expect(marked.get('movie:12')).toBe('inProgress');
    expect(marked.get('tv:1')).toBe('inProgress');
    expect(marked.get('tv:5')).toBe('watched');
    expect(marked.has('movie:13'), 'a deleted record marks nothing').toBe(false);
    expect(marked.has('movie:99')).toBe(false);
  });

  it('marks a watchlisted series already being watched as in progress', () => {
    const both = { ...library, marks: [...library.marks, mark(11, 1, 1, 0.3, 950)] };
    expect(standings(both).get('tv:11')).toBe('inProgress');
  });
});

describe('a download row’s own watched state, never the series’', () => {
  it('reads false for an episode whose series record says "watched" but whose own mark does not', () => {
    // tv:5's record is `watched` (a series finished earlier reads this way), but its only mark
    // (S1E1, fraction 0.5) is a resume, not a finish — the series' standing must not leak into a download of
    // a specific, still-unwatched episode.
    expect(contentWatched(library, { type: 'tv', id: 5, season: 1, episode: 1 })).toBe(false);
  });

  it('reads true once that exact episode’s own mark crosses the watched threshold', () => {
    // mark(3, 2, 3, 1, 700): S2E3 itself finished.
    expect(contentWatched(library, { type: 'tv', id: 3, season: 2, episode: 3 })).toBe(true);
  });

  it('reads a film by its own record — there is no series to conflate it with', () => {
    const withFilm = { ...library, records: [...library.records, record('movie', 99, 'watched')] };
    expect(contentWatched(withFilm, { type: 'movie', id: 99 })).toBe(true);
    expect(contentWatched(library, { type: 'movie', id: 12 }), 'in progress, not watched').toBe(
      false,
    );
  });
});

describe('folding episode rows in', () => {
  it('discards reset episode inputs before compact winner reduction', () => {
    const summaries = new ContinueSummaries();
    // The furthest finished episode is stale; choosing it before applying the reset would lose episode 2.
    summaries.addEpisode(epRow(1, 10, 1, 1000), 2000);
    summaries.addEpisode(epRow(1, 2, 1, 3000), 2000);
    // A reset removes timeless watched bits regardless of where the episode is in the season.
    summaries.addEpisode(epRow(1, 20, 1, 0), 2000);
    const compact = summaries.compact();
    const reset: Row = {
      ...blankTitle({ type: 'tv', id: 7 }, 0),
      episodesReset: [2000, 0, 'aaaa'],
    };
    const full = applyLog(emptyLibrary(), [
      reset,
      epRow(1, 10, 1, 1000),
      epRow(1, 2, 1, 3000),
      epRow(1, 20, 1, 0),
    ]);

    expect(compact.marks.map(({ episode, updatedAt }) => [episode, updatedAt])).toEqual([
      [2, 3000],
    ]);
    expect([...(compact.flags?.values() ?? [])]).toEqual([]);
    // The full fold drops the same inputs.
    expect(full.marks.map(({ episode, updatedAt }) => [episode, updatedAt])).toEqual([[2, 3000]]);
    expect(full.flags?.size).toBe(0);
  });

  it('matches the synchronous fold across yields, including a reset before one large season', async () => {
    const reset: Row = {
      kind: 'rec' as const,
      schema: 2,
      title: { type: 'tv' as const, id: 7 },
      status: { value: 'inProgress', at: [2000, 0, 'aaaaaaaaaaaaaaaa'] },
      resume: { value: 0, viewing: 0, at: [2000, 0, 'aaaaaaaaaaaaaaaa'] },
      reaction: { value: null, at: [0, 0, ''] },
      deleted: { value: false, at: [0, 0, ''] },
      dismissed: { value: false, at: [0, 0, ''] },
      episodesReset: [2000, 0, 'aaaaaaaaaaaaaaaa'] as [number, number, string],
      addedAt: 2000,
      watchedAt: null,
    };
    const rows = [
      reset,
      ...Array.from({ length: 500 }, (_, index) => epRow(1, index + 1, 0.4, 1000)),
    ];
    const expected = applyLog(emptyLibrary(), rows);
    let clock = 0;
    let yields = 0;
    const staged = await applyLogInSlices(emptyLibrary(), rows, {
      budgetMs: 4,
      now: () => clock++,
      yieldTask: async () => {
        yields++;
      },
    });
    expect(staged).not.toBeNull();
    expect(staged).toEqual(expected);
    expect(staged!.marks).toEqual([]);
    expect(yields).toBeGreaterThan(100);
  });

  /**
   * den-core defines the watched threshold once — `crates/den-sync/src/series.rs:6`, "One definition, so a
   * client cannot hold a different opinion about what 'watched' means" — and this app restated it in eight
   * places, two of them rival named constants. They agree today; nothing made them keep agreeing.
   *
   * So this asks the POLICY where the line is rather than comparing two numbers, which would only prove the
   * web consistent with itself. A timeless bit at or above the threshold is held as a flag; below it says
   * nothing at all (`episodes.rs`). Move `WATCHED` on either side without the other and this fails.
   */
  it('agrees with the shared policy about where watched begins', () => {
    const flags = (value: number) =>
      [...(applyLog(emptyLibrary(), [epRow(1, 2, value, 0)]).flags?.values() ?? [])].length;
    expect(flags(WATCHED), 'at the threshold').toBe(1);
    expect(flags(WATCHED - 0.01), 'just below it').toBe(0);
  });

  it('holds a timeless watched bit as a flag, never as progress stamped at the epoch', () => {
    const folded = applyLog(emptyLibrary(), [epRow(1, 2, 1, 0)]);
    // Written as a mark it became fraction 1 at updatedAt 0, and every later comparison then read real
    // progress as the older side — the opposite of what the zero stamp is for.
    expect(folded.marks).toEqual([]);
    expect([...(folded.flags?.values() ?? [])]).toEqual([
      { type: 'tv', id: 7, season: 1, episode: 2 },
    ]);
  });

  it('lets a timeless bit neither displace nor restamp real progress', () => {
    const started = applyLog(emptyLibrary(), [epRow(1, 2, 0.4, 1700000000000)]);
    const then = applyLog(started, [epRow(1, 2, 1, 0)]);
    expect(then.marks).toMatchObject([
      { season: 1, episode: 2, fraction: 0.4, updatedAt: 1700000000000 },
    ]);
    expect([...(then.flags?.values() ?? [])]).toEqual([]);
  });

  it("keeps a row's position in seconds, which a playing device's card counts on from", () => {
    const row = epRow(1, 2, 0.4, 1700000000000);
    const playing = applyLog(emptyLibrary(), [
      { ...row, progress: { ...row.progress, seconds: 1390 } },
    ]);
    expect(playing.marks).toMatchObject([{ seconds: 1390, updatedAt: 1700000000000 }]);
    expect(continueWatching(withTitle(playing))).toMatchObject([
      { episode: { season: 1, episode: 2 }, seconds: 1390, at: 1700000000000 },
    ]);
  });

  it('resumes a watched episode started again, though a timeless watched flag sits ahead of it', () => {
    // Season 1 was watched with no dates (a tracker import): a flag per episode, the furthest on the last one.
    const imported = Array.from({ length: 8 }, (_, index) => epRow(1, index + 1, 1, 0));
    // S1E1 is then started again: a part-watched mark in its second viewing.
    const again = epRow(1, 1, 0.4, 1700000000000);
    const folded = applyLog(emptyLibrary(), [
      ...imported,
      { ...again, progress: { ...again.progress, viewing: 1 } },
    ]);
    const shapes = new Map([
      [
        'tv:7',
        {
          counts: new Map([
            [1, 8],
            [2, 8],
          ]),
        },
      ],
    ]);
    expect(folded.marks).toMatchObject([{ season: 1, episode: 1, fraction: 0.4 }]);
    expect(continueWatching({ ...withTitle(folded), shapes })).toMatchObject([
      { episode: { season: 1, episode: 1 } },
    ]);
  });

  it('takes a stamped row, and an un-watch clears what was held', () => {
    const watched = applyLog(emptyLibrary(), [epRow(1, 2, 1, 1700000000000)]);
    expect(watched.marks).toMatchObject([{ fraction: 1, updatedAt: 1700000000000 }]);
    const cleared = applyLog(watched, [epRow(1, 2, 0, 1700000001000)]);
    expect(cleared.marks).toEqual([]);
    expect([...(cleared.flags?.values() ?? [])]).toEqual([]);
  });
});

describe("the TV's rows", () => {
  it('keeps per-series policy decisions across late display and unrelated shape batches', () => {
    const base: Library = {
      records: [],
      marks: [
        { ...mark(1, 1, 2, 0.5, 1000), title: '' },
        { ...mark(2, 1, 3, 0.6, 900), title: '' },
      ],
      flags: new Map(),
      shapes: new Map([
        ['tv:1', { counts: new Map([[1, 8]]) }],
        ['tv:2', { counts: new Map([[1, 8]]) }],
      ]),
      dismissed: new Map(),
    };
    let decisions = 0;
    let calls = 0;
    const projector = new ContinueProjector((series) => {
      decisions += series.length;
      calls++;
      return syncPolicy({ op: 'continue_entries', series });
    });

    const candidates = projector.project(base);
    expect(decisions).toBe(2);
    expect(calls, 'every series is decided in one call').toBe(1);
    expect(nameContinueCandidates(candidates, withDisplay(base, []))).toEqual([]);
    expect(
      nameContinueCandidates(
        candidates,
        withDisplay(base, [{ type: 'tv', id: 1, title: 'One' }]),
      ).map((entry) => entry.title.title),
    ).toEqual(['One']);
    expect(decisions, 'display fields never ask policy again').toBe(2);

    const unrelatedShape = {
      ...base,
      shapes: new Map([...base.shapes, ['tv:99', { counts: new Map([[1, 12]]) }]]),
    };
    projector.project(unrelatedShape);
    expect(decisions, 'an unrelated shape changes no series input').toBe(2);

    const changedShapes = new Map(base.shapes);
    changedShapes.set('tv:1', { counts: new Map([[1, 9]]) });
    const shapeChanged = { ...base, shapes: changedShapes };
    projector.project(shapeChanged);
    expect(decisions, 'only the series whose shape changed is decided again').toBe(3);

    const changedMarks = [...base.marks];
    changedMarks[1] = { ...changedMarks[1]!, fraction: 0.7 };
    const markChanged = { ...shapeChanged, marks: changedMarks };
    projector.project(markChanged);
    expect(decisions, 'only the series whose live position changed is decided again').toBe(4);

    const secondsChanged = [...changedMarks];
    secondsChanged[1] = { ...secondsChanged[1]!, seconds: 70 };
    const withSeconds = projector.project({ ...markChanged, marks: secondsChanged });
    expect(decisions, "seconds change the card, not den-core's episode decision").toBe(4);
    expect(withSeconds.find((entry) => entry.ref.id === 2)?.seconds).toBe(70);
  });

  it('bounds projected decisions to the series that remain in the library', () => {
    let decisions = 0;
    const projector = new ContinueProjector((series) => {
      decisions += series.length;
      return syncPolicy({ op: 'continue_entries', series });
    });
    const two: Library = {
      records: [],
      marks: [mark(1, 1, 2, 0.5, 1000), mark(2, 1, 3, 0.6, 900)],
      flags: new Map(),
      shapes: new Map(),
      dismissed: new Map(),
    };
    projector.project(two);
    projector.project({ ...two, marks: [two.marks[0]!] });
    projector.project(two);
    expect(decisions, 'a removed series is evicted and decided if it returns').toBe(3);
  });

  it('keeps one newest-first order of films and series when a shape-only update reassembles candidates', () => {
    const base: Library = {
      records: [record('movie', 9, 'inProgress', { progress: 0.4, t: 2000 })],
      marks: [
        mark(1, 1, 1, 0.5, 1000),
        // A malformed old episode row for a film must not turn that film into a series bucket.
        { ...mark(9, 1, 1, 0.5, 3000), type: 'movie' },
      ],
      flags: new Map(),
      shapes: new Map([['tv:1', { counts: new Map([[1, 8]]) }]]),
      dismissed: new Map(),
    };
    const projector = new ContinueProjector();
    const initial = projector.project(base);
    const movie = initial.find((candidate) => candidate.ref.type === 'movie');
    // The film's resume (2000) is newer than the series' mark (1000).
    expect(initial.map((candidate) => candidate.ref.type)).toEqual(['movie', 'tv']);

    const shapes = new Map(base.shapes);
    shapes.set('tv:1', { counts: new Map([[1, 9]]) });
    const changed = projector.projectShapeChanges({ ...base, shapes }, new Set(['tv:1']));

    expect(changed.map((candidate) => candidate.ref.type)).toEqual(['movie', 'tv']);
    expect(changed[0]).toBe(movie);
  });

  it('lists the watchlist newest first, without deleted titles', () => {
    expect(watchlist(library).map((t) => `${t.type}:${t.id}`)).toEqual(['tv:11', 'movie:10']);
    expect(watchlist(library)[0]).toMatchObject({
      title: 'tv 11',
      posterPath: '/11.jpg',
      rating: 7.5,
    });
  });

  it('leads the Watchlist billboard with the newest addition, less a series already under way', () => {
    expect(watchlistSlides(library, new Map()).map((t) => `${t.type}:${t.id}`)).toEqual([
      'tv:11',
      'movie:10',
    ]);
    const started = new Map([['tv:11', [{ season: 1, episode: 1 }]]]);
    expect(watchlistSlides(library, started).map((t) => `${t.type}:${t.id}`)).toEqual(['movie:10']);
    expect(watchlistSlides(emptyLibrary(), new Map())).toEqual([]);
  });

  it('continues series then movies, newest first, the way the TV does', () => {
    expect(
      continueWatching(library).map((e) => [
        `${e.title.type}:${e.title.id}`,
        e.episode,
        e.fraction,
      ]),
    ).toEqual([
      ['tv:2', { season: 2, episode: 1 }, 0],
      ['tv:1', { season: 1, episode: 3 }, 0.4],
      // movie 12 was dismissed after its last activity
      ['movie:14', undefined, 0.6],
    ]);
  });

  it('offers the next episode of a series known only through a bare watched flag', () => {
    // A tracker pull writes no progress at all, so this series has no mark: without the flag counting, a show
    // watched through SIMKL was watched everywhere except the row whose job is to offer its next episode.
    const flagged: Library = {
      records: [record('tv', 9, 'watched')],
      marks: [],
      flags: new Map([['tv:9:1:4', { type: 'tv', id: 9, season: 1, episode: 4 }]]),
      shapes: new Map([['tv:9', { counts: new Map([[1, 6]]) }]]),
      dismissed: new Map(),
    };
    expect(
      continueWatching(flagged).map((e) => [`${e.title.type}:${e.title.id}`, e.episode]),
    ).toEqual([['tv:9', { season: 1, episode: 5 }]]);
  });

  it('continues a rewatch from itself, not from a later episode an autoplay finished', () => {
    // An autoplay ran on through S2E2 unwatched; the viewer went back to S2E1.
    const jordskott = (rewatch: number): Library => ({
      records: [record('tv', 9, 'inProgress')],
      marks: [mark(9, 2, 2, 1, 2_000), mark(9, 2, 1, rewatch, 3_000)],
      flags: new Map(),
      shapes: new Map([
        [
          'tv:9',
          {
            counts: new Map([
              [1, 10],
              [2, 6],
            ]),
          },
        ],
      ]),
      dismissed: new Map(),
    });
    expect(
      continueWatching(jordskott(0.3)).map((e) => [e.episode, e.fraction]),
      'the rewatch in progress resumes',
    ).toEqual([[{ season: 2, episode: 1 }, 0.3]]);
    expect(
      continueWatching(jordskott(1)).map((e) => e.episode),
      'then the episode after it',
    ).toEqual([{ season: 2, episode: 2 }]);
  });

  it('keeps a TV live position when Continue Watching already offers another episode', () => {
    const finished = mark(9, 1, 4, 1, 1_700_000_000_000);
    const playing: Library = {
      records: [record('tv', 9, 'inProgress')],
      marks: [{ ...finished, seconds: 2_690, updatedBy: 'living-room' }],
      flags: new Map(),
      shapes: new Map([['tv:9', { counts: new Map([[1, 6]]) }]]),
      dismissed: new Map(),
    };

    expect(continueWatching(playing)).toEqual([
      expect.objectContaining({
        episode: { season: 1, episode: 5 },
        fraction: 0,
        seconds: 2_690,
        at: 1_700_000_000_000,
        liveEpisode: { season: 1, episode: 4 },
        liveFraction: 1,
      }),
    ]);
  });

  it('lets a flag ahead of the newest mark decide where the series is', () => {
    // The newest mark is E2; the flag says E4 was watched. The front is the further of the two, so the row
    // offers E5 rather than resuming E2.
    const both: Library = {
      records: [record('tv', 9, 'inProgress')],
      marks: [mark(9, 1, 2, 0.5, 1000)],
      flags: new Map([['tv:9:1:4', { type: 'tv', id: 9, season: 1, episode: 4 }]]),
      shapes: new Map([['tv:9', { counts: new Map([[1, 6]]) }]]),
      dismissed: new Map(),
    };
    expect(continueWatching(both).map((e) => [e.episode, e.fraction])).toEqual([
      [{ season: 1, episode: 5 }, 0],
    ]);
  });

  /**
   * The floor is den-core's (`crates/den-sync/src/series.rs:141`), and `continue_entry` is what applies it:
   * a mark resumes only above it. Asked of the policy rather than by comparing two numbers, for the same
   * reason as the watched threshold — comparing constants would only prove the web consistent with itself.
   */
  it('agrees with the shared policy about where a resume begins', () => {
    const above = RESUME_FLOOR + 0.01;
    const below = RESUME_FLOOR - 0.01;
    const started = (fraction: number): Library => ({
      records: [record('tv', 9, 'inProgress')],
      marks: [mark(9, 1, 2, fraction, 1000)],
      flags: new Map(),
      shapes: new Map([['tv:9', { counts: new Map([[1, 6]]) }]]),
      dismissed: new Map(),
    });
    expect(
      continueWatching(started(above)).map((e) => [e.episode, e.fraction]),
      'above the floor, the mark is where to resume',
    ).toEqual([[{ season: 1, episode: 2 }, above]]);
    // Below it the play has barely begun: whatever the row offers, it is not that position.
    expect(
      continueWatching(started(below)).map((e) => e.fraction),
      'below the floor, not a resume point',
    ).not.toEqual([below]);
  });

  /**
   * A mark with no season shape is NOT lost. `continue_entry` answers it from the mark itself, because a
   * resume needs no layout to reason about (den-core `crates/den-sync/src/series.rs:210`). den-edge#14
   * supposed the opposite — that every started series vanished until shapes arrived — and the first version
   * of this test asserted that drop and failed, which is the only reason anyone knows otherwise.
   *
   * The layout is needed to know what comes NEXT, and there are three ways to end up needing it. The resume
   * branch is `mark.fraction > RESUME_FLOOR && mark.fraction < WATCHED && ahead`, so `no_layout` is reached
   * when the mark is finished, when it sits at or below the floor, or when `ahead` is false — an in-progress
   * mark at or behind the furthest finished episode. The last is the one worth fearing: it drops a series
   * holding a live resume position, not merely one waiting to advance. All are the web's half of the TV's
   * symptom, where the same state drew the finished episode at 100%.
   *
   * No viewer meets either state. Home's row and the Watchlist page both wait for `shelvesReady`, set only
   * after the naming pass has fetched every `needsShapes` ref supplied by the Continue view, and a `tv` ref with no
   * shape is deliberately not skipped.
   *
   * Both halves are pinned because that safety is load order rather than logic, and load order is not
   * something a test can watch. A surface drawing this row before the shapes arrive would lose finished-mark
   * series silently; it fails this instead.
   */
  it('resumes a started series with no shape, and holds back the three that need the layout', () => {
    const shapeless = (fraction: number, flags = new Map()): Library => ({
      records: [record('tv', 9, 'inProgress')],
      marks: [mark(9, 1, 2, fraction, 1000)],
      flags,
      shapes: new Map(),
      dismissed: new Map(),
    });
    expect(
      continueWatching(shapeless(0.5)).map((e) => [e.episode, e.fraction]),
      'in progress and ahead: the mark is the answer, no layout needed',
    ).toEqual([[{ season: 1, episode: 2 }, 0.5]]);
    expect(
      continueWatching(shapeless(1)),
      'finished: nothing to offer until the layout lands',
    ).toEqual([]);
    expect(
      continueWatching(shapeless(RESUME_FLOOR)),
      'at the floor: not a resume point, so it needs the layout too',
    ).toEqual([]);
    // `ahead` is false: E4 is flagged watched, so the E2 mark is behind the front. This one loses a real
    // resume position rather than merely waiting to advance, which is why it is the worst of the three.
    expect(
      continueWatching(
        shapeless(0.5, new Map([['tv:9:1:4', { type: 'tv', id: 9, season: 1, episode: 4 }]])),
      ),
      'behind the front: a live resume position, dropped',
    ).toEqual([]);
  });

  it('shows nothing for an empty library', () => {
    expect(watchlist(emptyLibrary())).toEqual([]);
    expect(continueWatching(emptyLibrary())).toEqual([]);
  });
});

/**
 * Dexter: Resurrection on Saturday 31 October 2026: S2E1, the only aired episode of season 2, finished yesterday; atlas
 * dates S2E2 Friday 6 November. Another series is part-way through, watched before it.
 */
describe('a caught-up series waiting for its next episode', () => {
  const dexter: Library = {
    records: [],
    marks: [mark(7, 2, 1, 1, 2000), mark(8, 1, 3, 0.4, 1000)],
    flags: new Map(),
    shapes: new Map([
      [
        'tv:7',
        {
          counts: new Map([
            [1, 10],
            [2, 10],
          ]),
          lastAired: { season: 2, episode: 1 },
        },
      ],
      ['tv:8', { counts: new Map([[1, 8]]), lastAired: { season: 1, episode: 8 } }],
    ]),
    dismissed: new Map(),
  };
  const airing = (date: string, ended = false, today = '2026-10-31') =>
    continueAiring({
      today,
      series: [
        {
          title: { type: 'tv', id: 7 },
          episodes: [
            { season: 2, episode: 1, date: '2026-10-30' },
            { season: 2, episode: 2, date },
          ],
          ended,
        },
      ],
    });
  const row = (projector: ContinueProjector) =>
    projector
      .project(dexter)
      .map(({ ref, episode, upcoming }) => ({ id: ref.id, episode, upcoming }));

  it('stays on the row, first by when it was watched, waiting for S2E2', () => {
    const projector = new ContinueProjector();
    expect(projector.setAiring(airing('2026-11-06'))).toBe(true);
    expect(row(projector)).toEqual([
      { id: 7, episode: { season: 2, episode: 2 }, upcoming: '2026-11-06' },
      { id: 8, episode: { season: 1, episode: 3 }, upcoming: undefined },
    ]);
  });

  it('drops 20 days out, once ended, and with no dates at all', () => {
    for (const dates of [airing('2026-11-20'), airing('2026-11-06', true)]) {
      const projector = new ContinueProjector();
      projector.setAiring(dates);
      expect(row(projector).map(({ id }) => id)).toEqual([8]);
    }
    expect(row(new ContinueProjector()).map(({ id }) => id)).toEqual([8]);
  });

  it('decides the series again when its dates or the day change, and only then', () => {
    let decisions = 0;
    const projector = new ContinueProjector((series) => {
      decisions += series.length;
      return syncPolicy({ op: 'continue_entries', series });
    });
    projector.setAiring(airing('2026-11-20'));
    expect(row(projector).map(({ id }) => id)).toEqual([8]);
    expect(decisions).toBe(2);
    expect(projector.setAiring(airing('2026-11-20')), 'the same dates change nothing').toBe(false);
    expect(projector.setAiring(airing('2026-11-06'))).toBe(true);
    expect(row(projector)[0]).toMatchObject({ id: 7, upcoming: '2026-11-06' });
    expect(decisions, 'only the series whose dates changed').toBe(3);
    // The day it comes out: offered as the next episode, no longer waiting.
    expect(projector.setAiring(airing('2026-11-06', false, '2026-11-06'))).toBe(true);
    expect(row(projector)[0]).toEqual({
      id: 7,
      episode: { season: 2, episode: 2 },
      upcoming: undefined,
    });
  });

  it('names a series dropped for being watched up to its newest episode as caught up, and only that one', () => {
    const projector = new ContinueProjector();
    projector.setAiring(airing('2026-11-20'));
    row(projector);
    // Dexter waits 20 days out (`not_aired`); the other series is mid-season, on the row.
    expect(projector.caughtUp()).toEqual([{ type: 'tv', id: 7 }]);
    projector.setAiring(airing('2026-11-06'));
    row(projector);
    expect(projector.caughtUp(), 'waiting on the row now').toEqual([]);
  });

  it('names a series taken off the row since last watched as dismissed, until it is watched again', () => {
    const dismissed = (at: number): Library => ({ ...dexter, dismissed: new Map([['tv:7', at]]) });
    const projector = new ContinueProjector();
    projector.project(dismissed(2500));
    expect(projector.dismissed()).toEqual([{ type: 'tv', id: 7 }]);
    expect(projector.caughtUp(), 'a dismissed series is not caught up').toEqual([]);
    // Watched again after it was taken off: no longer dismissed.
    projector.project(dismissed(1500));
    expect(projector.dismissed()).toEqual([]);
  });

  it('keeps the dismissal of a series marked Seen as a whole, with no episode watched', () => {
    const seen: Library = {
      ...emptyLibrary(),
      records: [
        {
          title: { type: 'tv', id: 9, title: 'Seen' },
          status: 'watched',
          progress: 0,
          progressAt: 0,
          addedAt: 0,
          deleted: false,
        },
      ],
      dismissed: new Map([['tv:9', 3000]]),
    };
    const compact = new ContinueSummaries(seen).compact(seen.records, seen.dismissed);
    const projector = new ContinueProjector();
    projector.project(compact);
    expect(projector.dismissed()).toEqual([{ type: 'tv', id: 9 }]);
  });

  it('offers the next aired episode of a flagged-only series even when records are absent', () => {
    const flaggedOnly: Library = {
      ...emptyLibrary(),
      flags: new Map([['tv:211288:3:22', { type: 'tv', id: 211288, season: 3, episode: 22 }]]),
      shapes: new Map([
        [
          'tv:211288',
          {
            counts: new Map([
              [1, 13],
              [2, 20],
              [3, 22],
              [4, 7],
            ]),
            lastAired: { season: 4, episode: 4 },
          },
        ],
      ]),
    };
    const candidates = new ContinueProjector().project(flaggedOnly);
    expect(candidates).toEqual([
      expect.objectContaining({
        ref: { type: 'tv', id: 211288 },
        episode: { season: 4, episode: 1 },
      }),
    ]);
  });
});

describe('episodeAfter (den-core episode_after)', () => {
  const shape = {
    counts: new Map([
      [0, 3],
      [1, 6],
      [2, 8],
    ]),
  };

  it('has no next episode after the last season’s finale, never rolling into a Special', async () => {
    expect(await episodeAfter({ season: 2, episode: 8 }, shape, undefined)).toEqual({
      next: null,
      aired: false,
    });
  });

  it('goes from a season finale to the next regular season, not to Specials', async () => {
    expect(await episodeAfter({ season: 1, episode: 6 }, shape, undefined)).toEqual({
      next: { season: 2, episode: 1 },
      aired: true,
    });
  });

  it('goes to the next regular episode mid-season', async () => {
    expect(await episodeAfter({ season: 1, episode: 2 }, shape, undefined)).toEqual({
      next: { season: 1, episode: 3 },
      aired: true,
    });
  });

  it('reports a listed episode that is not out yet as next but unaired', async () => {
    const lastAired = { season: 1, episode: 6 };
    expect(await episodeAfter({ season: 1, episode: 6 }, shape, lastAired)).toEqual({
      next: { season: 2, episode: 1 },
      aired: false,
    });
  });
});

describe('airedSeasons', () => {
  const shape = {
    counts: new Map([
      [0, 2],
      [1, 8],
      [2, 10],
      [3, 0],
    ]),
  };

  it('lists seasons with episodes, Specials last, each as far as it has aired', () => {
    expect(airedSeasons(shape, { season: 2, episode: 4 })).toEqual([
      { number: 1, aired: 8 },
      { number: 2, aired: 4 },
      { number: 0, aired: 2 },
    ]);
  });

  it('counts every episode aired when nothing says otherwise', () => {
    expect(airedSeasons(shape, undefined).map(({ aired }) => aired)).toEqual([8, 10, 2]);
  });

  it('counts a season after the last aired one as not aired at all', () => {
    expect(airedSeasons(shape, { season: 1, episode: 3 })).toEqual([
      { number: 1, aired: 3 },
      { number: 2, aired: 0 },
      { number: 0, aired: 2 },
    ]);
  });
});
