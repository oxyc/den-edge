import { beforeAll, expect, it, vi } from 'vitest';
import { LibraryColumns } from '../vendor/den-core/startup.js';
import { applyLog, emptyLibrary, ContinueProjector, type Library } from './library';
import { continueItems, isDislikedWeight, selectHomeLibraryView } from './homeLibraryView';
import { homeFromColumns } from './libraryColumns';
import { applyOps, projectDocument } from './libraryV4';
import { syncPolicy } from './syncCore';
import { ensureSyncPolicy } from './syncLoader';
import { isDocument, type DocumentRow, type Row, type SettingsRow, type TitleRow } from './wire';

const legacyDownloadRow = (
  name: string,
  url: string,
  at: [number, number, string],
): SettingsRow => ({
  kind: 'set',
  schema: 2,
  name: `download:${name}`,
  values: {
    release: { value: { string: JSON.stringify({ identity: name, label: name, url }) }, at },
  },
});

beforeAll(async () => ensureSyncPolicy());

const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

const titleRow = (
  id: number,
  status: TitleRow['status']['value'],
  reaction: TitleRow['reaction']['value'],
  at: number,
  deleted = false,
): TitleRow => ({
  kind: 'rec',
  schema: 2,
  title: { type: id % 2 ? 'movie' : 'tv', id },
  status: { value: status, at: [at, 0, 'test'] },
  resume: { value: status === 'inProgress' ? 0.4 : 0, at: [at, 0, 'test'], viewing: 0 },
  reaction: { value: reaction, at: [at + 1, 0, 'test'] },
  deleted: { value: deleted, at: [at, 0, 'test'] },
  dismissed: { value: false, at: [0, 0, ''] },
  episodesReset: null,
  addedAt: at - 2,
  watchedAt: status === 'watched' ? at : null,
});

function foldFor(rows: TitleRow[]): Library {
  return {
    records: rows.map((row) => ({
      title: { ...row.title, title: '' },
      status: row.status.value,
      progress: row.resume.value,
      progressAt: row.resume.at[0],
      addedAt: row.addedAt,
      deleted: row.deleted.value,
    })),
    marks: [
      {
        type: 'tv',
        id: 8,
        season: 1,
        episode: 2,
        fraction: 0.3,
        updatedAt: 90,
        title: '',
        voteAverage: 0,
      },
    ],
    flags: new Map(),
    shapes: new Map(),
    dismissed: new Map(),
  };
}

it('selects the fixed Home view from rows once', () => {
  const rows: TitleRow[] = [
    titleRow(1, 'watched', 'love', 10),
    titleRow(2, 'watchlist', null, 20),
    titleRow(3, 'inProgress', 'dislike', 30),
    titleRow(4, 'watched', null, 40, true),
  ];
  const library = foldFor(rows);
  const worker = selectHomeLibraryView(library, rows);
  expect(worker).toMatchObject({
    owned: ['movie:1', 'tv:2', 'movie:3'],
    watched: ['movie:1'],
    watchlist: ['tv:2'],
    standings: [
      ['movie:1', 'watched'],
      ['movie:3', 'inProgress'],
      ['tv:2', 'watchlist'],
      ['tv:8', 'inProgress'],
    ],
    weighted: [
      ['movie:1', 2, 10],
      ['tv:2', 0.6, 20],
      ['movie:3', -1.5, 30],
    ],
    seeds: { watched: ['movie:1'], watchlisted: ['tv:2'] },
  });
  expect(worker).not.toHaveProperty('continue');
});

it('marks every disliked title, and only those, with the dislike weight a page reads', () => {
  const rows: TitleRow[] = [
    titleRow(1, 'watched', 'dislike', 10),
    titleRow(2, 'watchlist', 'dislike', 20),
    titleRow(3, 'watched', null, 30),
    titleRow(5, 'watchlist', 'seen', 40),
  ];
  const disliked = selectHomeLibraryView(foldFor(rows), rows)
    .weighted.filter(([, weight]) => isDislikedWeight(weight))
    .map(([key]) => key);
  expect(disliked).toEqual(['movie:1', 'tv:2']);
});

it('does not retain raw download rows or release capabilities in the Home view', () => {
  const stamp = (value: number): [number, number, string] => [value, 0, 'aaaaaaaaaaaaaaaa'];
  const downloads = Array.from({ length: 100 }, (_, index) =>
    legacyDownloadRow(
      `movie:${index + 1}:-1:-1`,
      `https://private.example/download/${index}?token=secret-${index}`,
      stamp(index + 1),
    ),
  );

  const view = selectHomeLibraryView(emptyLibrary(), downloads);
  expect(view).not.toHaveProperty('downloads');
  expect(JSON.stringify(view)).not.toContain('private.example');
  expect(selectHomeLibraryView(emptyLibrary(), [])).toEqual(view);
});

it('reads the exact full-fold Home view from the held v4 documents', () => {
  const now = 1_800_000_000_000;
  const stamp = (value: number): [number, number, string] => [value, 0, 'aaaaaaaaaaaaaaaa'];
  const resetAt = now - 2500;
  const titleDocuments = applyOps(
    [
      {
        target: { type: 'tv', id: 40 },
        write: {
          kind: 'title',
          fields: { status: 'watched', reaction: 'love', dismissed: true },
          added_at: now - 10_000,
          at: stamp(now - 5000),
        },
      },
      { target: { type: 'tv', id: 40 }, write: { kind: 'series_reset', at: stamp(resetAt) } },
    ],
    () => undefined,
    now,
  );
  const stored: Row[] = [
    ...titleDocuments,
    {
      format: 4,
      kind: 'title',
      title: { type: 'movie', id: 41 },
      status: { value: 'watchlist', at: stamp(now - 3000) },
      addedAt: now - 20_000,
    } satisfies DocumentRow,
    {
      format: 4,
      kind: 'season',
      title: { type: 'tv', id: 40 },
      season: 2,
      seasonReset: null,
      episodes: {
        20: {
          progress: null,
          imported: true,
          plays: {},
          cleared: null,
        },
        10: {
          progress: { value: 1, at: stamp(now - 3000), viewing: 1 },
          imported: false,
          plays: { 0: now - 3000 },
          cleared: null,
        },
      },
    } satisfies DocumentRow,
    {
      format: 4,
      kind: 'season',
      title: { type: 'tv', id: 40 },
      season: 1,
      seasonReset: null,
      episodes: {
        2: {
          progress: { value: 1, at: stamp(now - 1500), viewing: 1 },
          imported: false,
          plays: { 0: now - 1500 },
          cleared: null,
        },
        5: {
          progress: {
            value: 0.4,
            at: stamp(now - 1000),
            viewing: 2,
            seconds: 500,
          },
          imported: false,
          plays: { 0: now - 1000 },
          cleared: null,
        },
      },
    } satisfies DocumentRow,
    ...[43, 42].map(
      (id) =>
        ({
          format: 4,
          kind: 'season',
          title: { type: 'tv', id },
          season: 1,
          seasonReset: null,
          episodes: {
            1: {
              progress: { value: 0.5, at: stamp(now - 900), viewing: 1 },
              imported: false,
              plays: { 0: now - 900 },
              cleared: null,
            },
          },
        }) satisfies DocumentRow,
    ),
    {
      format: 4,
      kind: 'season',
      title: { type: 'tv', id: 44 },
      season: 3,
      seasonReset: null,
      episodes: {
        7: { progress: null, imported: true, plays: {}, cleared: null },
      },
    } satisfies DocumentRow,
  ];
  stored.push(legacyDownloadRow('tv:40:1:5', 'https://example.invalid/r', stamp(now - 100)));
  const projected = (held: Row[]) =>
    held.flatMap((row) => (isDocument(row) ? projectDocument(row, now) : [row]));
  const fullFold = (rows: Row[]) => selectHomeLibraryView(applyLog(emptyLibrary(), rows), rows);
  const held = (documents: Row[]) => {
    const index = new LibraryColumns();
    try {
      index.upsert(JSON.stringify(documents.filter(isDocument)));
      return homeFromColumns(index, now);
    } finally {
      index.free();
    }
  };
  const direct = held(stored);

  expect(direct).toEqual(fullFold(projected(stored)));
  // Season documents held before their series' title document: the reset still drops their stale inputs.
  const seasonsFirst = [...stored].reverse();
  expect(held(seasonsFirst)).toEqual(fullFold(projected(seasonsFirst)));
  expect(direct.owned).toEqual(['tv:40', 'movie:41']);
  expect(direct.watchlist).toEqual(['movie:41']);
  expect(direct).not.toHaveProperty('downloads');
  expect(
    direct.continueLibrary.records.map(({ title, status }) => [title.type, title.id, status]),
  ).toEqual([['tv', 40, 'watched']]);
  expect(
    direct.continueLibrary.marks.map(({ id, season, episode, fraction }) => [
      id,
      season,
      episode,
      fraction,
    ]),
  ).toEqual([
    [40, 1, 5, 0.4],
    [40, 1, 2, 1],
    [43, 1, 1, 0.5],
    [42, 1, 1, 0.5],
  ]);
  expect([...(direct.continueLibrary.flags?.values() ?? [])]).toEqual([
    { type: 'tv', id: 44, season: 3, episode: 7 },
  ]);
  expect(direct.continueLibrary.dismissed).toEqual(new Map([['tv:40', now - 5000]]));
});

it('resumes a watched episode started again from the held v4 documents, as the full fold does', () => {
  const now = 1_800_000_000_000;
  const stamp = (value: number): [number, number, string] => [value, 0, 'aaaaaaaaaaaaaaaa'];
  // Season 1 was watched with no dates (a tracker import): a flag per episode, the furthest on the last one.
  const episodes: Record<string, unknown> = {};
  for (let episode = 1; episode <= 8; episode++)
    episodes[episode] = { progress: null, imported: true, plays: {}, cleared: null };
  // S1E1 is then started again: a part-watched mark in its second viewing.
  episodes[1] = {
    progress: { value: 0.4, at: stamp(now - 1000), viewing: 1 },
    imported: true,
    plays: { 0: now - 1000 },
    cleared: null,
  };
  const stored: Row[] = [
    {
      format: 4,
      kind: 'season',
      title: { type: 'tv', id: 7 },
      season: 1,
      seasonReset: null,
      episodes,
    } satisfies DocumentRow,
  ];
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
  const resumed = (library: Library) =>
    continueItems(new ContinueProjector(), { ...library, shapes }, undefined).map(
      ({ title, episode }) => [title.type, title.id, episode?.season, episode?.episode],
    );

  const index = new LibraryColumns();
  try {
    index.upsert(JSON.stringify(stored));
    const direct = homeFromColumns(index, now);
    const projected = stored.flatMap((row) =>
      isDocument(row) ? projectDocument(row, now) : [row],
    );
    const folded = selectHomeLibraryView(applyLog(emptyLibrary(), projected), projected);

    expect(direct.continueLibrary.marks.map(({ viewing }) => viewing)).toEqual([1]);
    expect(direct).toEqual(folded);
    expect(resumed(direct.continueLibrary)).toEqual([['tv', 7, 1, 1]]);
    expect(resumed(folded.continueLibrary)).toEqual([['tv', 7, 1, 1]]);
  } finally {
    index.free();
  }
});

it('asks for the layouts of the series watched most recently first', () => {
  const mark = (id: number, updatedAt: number) => ({
    type: 'tv',
    id,
    season: 1,
    episode: 1,
    fraction: 1,
    updatedAt,
    title: '',
    voteAverage: 0,
  });
  const library = foldFor([]);
  // Stored oldest first, as a library written over years is; Home shows the newest.
  library.marks = [mark(10, 100), mark(12, 300), mark(14, 200), mark(12, 50)];
  expect(selectHomeLibraryView(library, []).requiredShapeRefs).toEqual(['tv:12', 'tv:14', 'tv:10']);
});

it('scopes production Continue work to changed layouts and reuses policy for presentation changes', () => {
  const mark = (id: number, updatedAt: number, by: string) => ({
    type: 'tv' as const,
    id,
    season: 1,
    episode: 1,
    fraction: 0.5,
    seconds: id * 100,
    updatedAt,
    updatedBy: by,
    title: '',
    voteAverage: 0,
  });
  const shapes = new Map(
    [1, 2, 3].map((id) => [`tv:${id}`, { counts: new Map([[1, 3]]) }] as const),
  );
  const library: Library = {
    records: [],
    marks: [mark(1, 1_000, 'one'), mark(2, 1_000, 'two'), mark(3, 900, 'three')],
    flags: new Map(),
    shapes,
    dismissed: new Map(),
  };
  const devices = (name: string): SettingsRow => ({
    kind: 'set',
    schema: 2,
    name: 'devices',
    values: { 'one.name': { value: { string: name }, at: [1, 0, 'test'] } },
  });
  let decisions = 0;
  const projector = new ContinueProjector((series) => {
    decisions += series.length;
    return syncPolicy({ op: 'continue_entries', series });
  });
  const stringify = vi.spyOn(JSON, 'stringify');
  // A series' projector cache key (its `continue_entry` input), and one `continue_entries` request per decision call.
  const requestStrings = () =>
    stringify.mock.calls.filter(
      ([value]) =>
        typeof value === 'object' &&
        value !== null &&
        (('op' in value && value.op === 'continue_entries') ||
          (!('op' in value) && 'title_watched' in value)),
    ).length;

  try {
    const initial = continueItems(projector, library, devices('Living Room'));
    expect(initial.map(({ title }) => title.id)).toEqual([1, 2, 3]);
    expect(initial[0]).toMatchObject({ seconds: 100, device: 'Living Room' });
    expect({ decisions, requestStrings: requestStrings() }).toEqual({
      decisions: 3,
      // Three cache keys and one request, rather than a request per series.
      requestStrings: 4,
    });

    decisions = 0;
    stringify.mockClear();
    const equalShapes = new Map(
      [...library.shapes].map(([key, shape]) => [
        key,
        {
          counts: new Map(shape.counts),
          ...(shape.lastAired ? { lastAired: { ...shape.lastAired } } : {}),
        },
      ]),
    );
    const unchanged = continueItems(
      projector,
      { ...library, shapes: equalShapes },
      devices('Bedroom'),
    );
    expect(unchanged).toEqual(
      initial.map((item) => (item.title.id === 1 ? { ...item, device: 'Bedroom' } : item)),
    );
    expect({ decisions, requestStrings: requestStrings() }).toEqual({
      decisions: 0,
      requestStrings: 0,
    });

    const changedShapes = equalShapes;
    changedShapes.get('tv:2')!.counts.set(1, 4);
    decisions = 0;
    stringify.mockClear();
    const incremented = { ...library, shapes: changedShapes };
    const changed = continueItems(projector, incremented, devices('Bedroom'));
    const changedWork = { decisions, requestStrings: requestStrings() };
    expect(changed.map(({ title }) => title.id)).toEqual([1, 2, 3]);
    expect(changed).toEqual(
      continueItems(new ContinueProjector(), incremented, devices('Bedroom')),
    );
    expect(changedWork).toEqual({
      decisions: 1,
      // One projector cache key and one syncPolicy request, rather than three of each.
      requestStrings: 2,
    });

    changedShapes.get('tv:2')!.lastAired = { season: 1, episode: 2 };
    decisions = 0;
    stringify.mockClear();
    const lastAiredChanged = continueItems(projector, incremented, devices('Bedroom'));
    const lastAiredWork = { decisions, requestStrings: requestStrings() };
    expect(lastAiredChanged).toEqual(
      continueItems(new ContinueProjector(), incremented, devices('Bedroom')),
    );
    expect(lastAiredWork).toEqual({ decisions: 1, requestStrings: 2 });

    changedShapes.delete('tv:2');
    decisions = 0;
    stringify.mockClear();
    const withoutLayout = { ...library, shapes: changedShapes };
    const removed = continueItems(projector, withoutLayout, devices('Bedroom'));
    const removedWork = { decisions, requestStrings: requestStrings() };
    expect(removed).toEqual(
      continueItems(new ContinueProjector(), withoutLayout, devices('Bedroom')),
    );
    expect(removedWork).toEqual({
      decisions: 1,
      requestStrings: 2,
    });

    const repositioned = {
      ...withoutLayout,
      marks: withoutLayout.marks.map((held) =>
        held.id === 1 ? { ...held, seconds: 777, updatedBy: 'one' } : held,
      ),
    };
    decisions = 0;
    stringify.mockClear();
    expect(continueItems(projector, repositioned, devices('Bedroom'))[0]).toMatchObject({
      title: { id: 1 },
      seconds: 777,
      device: 'Bedroom',
    });
    expect({ decisions, requestStrings: requestStrings() }).toEqual({
      decisions: 0,
      // Physical position is presentation, but a new marks array still takes the safe full invalidation path.
      requestStrings: 3,
    });

    const watched = {
      title: { type: 'tv' as const, id: 1, title: '' },
      status: 'watched' as const,
      progress: 1,
      progressAt: 1_100,
      addedAt: 1,
      deleted: false,
    };
    decisions = 0;
    stringify.mockClear();
    continueItems(projector, { ...repositioned, records: [watched] }, devices('Bedroom'));
    expect({ decisions, requestStrings: requestStrings() }).toEqual({
      decisions: 1,
      requestStrings: 4,
    });

    const deleted = { ...repositioned, records: [{ ...watched, deleted: true }] };
    decisions = 0;
    stringify.mockClear();
    const afterDelete = continueItems(projector, deleted, devices('Bedroom'));
    const deleteWork = { decisions, requestStrings: requestStrings() };
    expect(afterDelete).toEqual(
      continueItems(new ContinueProjector(), deleted, devices('Bedroom')),
    );
    expect(deleteWork).toEqual({ decisions: 1, requestStrings: 4 });

    const removedSeries = { ...deleted, marks: deleted.marks.slice(0, 2) };
    decisions = 0;
    stringify.mockClear();
    const afterRemoval = continueItems(projector, removedSeries, devices('Bedroom'));
    expect(afterRemoval.map(({ title }) => title.id)).toEqual([1, 2]);
    expect({ decisions, requestStrings: requestStrings() }).toEqual({
      decisions: 0,
      requestStrings: 2,
    });
  } finally {
    stringify.mockRestore();
  }
});

it('says the same standings when an episode mark moves a series already in progress', () => {
  const mark = (id: number, episode: number, updatedAt: number) => ({
    type: 'tv',
    id,
    season: 1,
    episode,
    fraction: 1,
    updatedAt,
    title: '',
    voteAverage: 0,
  });
  const before = foldFor([]);
  before.marks = [mark(10, 1, 100), mark(12, 1, 200)];
  const after = foldFor([]);
  // Series 10's next episode, marked last: its marks now come after series 12's.
  after.marks = [mark(12, 1, 200), mark(10, 1, 100), mark(10, 2, 300)];
  expect(selectHomeLibraryView(after, []).standings).toEqual(
    selectHomeLibraryView(before, []).standings,
  );
});

it('is materially smaller than the representative projection graph it describes', () => {
  const rows = Array.from({ length: 5_000 }, (_, id) =>
    titleRow(
      id,
      id % 3 === 0 ? 'watched' : id % 3 === 1 ? 'watchlist' : 'inProgress',
      id % 11 === 0 ? 'like' : null,
      id + 100,
    ),
  );
  const library = foldFor(rows);
  expect(bytes(selectHomeLibraryView(library, rows))).toBeLessThan(bytes({ rows, library }) / 4);
});

it('marks the Continue items this device wrote, so its own playback is not read as another device’s', () => {
  const mark = (id: number, by: string) => ({
    type: 'tv' as const,
    id,
    season: 1,
    episode: 1,
    fraction: 0.5,
    seconds: 60,
    updatedAt: 1_000 + id,
    updatedBy: by,
    title: '',
    voteAverage: 0,
  });
  const library: Library = {
    records: [],
    marks: [mark(1, 'aaaaaaaaaaaaaaaa'), mark(2, 'bbbbbbbbbbbbbbbb')],
    flags: new Map(),
    shapes: new Map([1, 2].map((id) => [`tv:${id}`, { counts: new Map([[1, 3]]) }] as const)),
    dismissed: new Map(),
  };
  const items = continueItems(new ContinueProjector(), library, undefined, 'bbbbbbbbbbbbbbbb');
  expect(items.map(({ title, deviceId, here }) => ({ id: title.id, deviceId, here }))).toEqual([
    { id: 2, deviceId: 'bbbbbbbbbbbbbbbb', here: true },
    { id: 1, deviceId: 'aaaaaaaaaaaaaaaa', here: undefined },
  ]);
});
