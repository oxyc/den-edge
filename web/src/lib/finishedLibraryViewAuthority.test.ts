import { expect, it, vi } from 'vitest';
import {
  FINISHED_LIBRARY_POLICY,
  FINISHED_LIBRARY_RECOMMENDATIONS,
  FINISHED_LIBRARY_VIEWS_SCHEMA,
  readFinishedLibraryViews,
  writeFinishedLibraryViews,
  type FinishedLibraryViews,
} from './finishedLibraryViews';
import { LIBRARY_LOCAL_AUTHORITY } from './libraryLocalAuthority';
import { writeEncryptedLibraryValue } from './libraryLocalValue';
import { openFinishedLibraryViewAuthority } from './finishedLibraryViewAuthority';
import { LibraryFactStore } from './libraryFactStore';
import type { Vault, VaultChange } from './localVault';
import { LIBRARY_SERVICE_PROTOCOL, type LibraryServiceHello } from './libraryServiceProtocol';
import type { LibraryServiceAuthority } from './libraryServiceCore';
import { deriveKeys, seal, type DocumentRow, type SettingsRow, type TitleRow } from './wire';
import { libraryMetadataShapeDigest } from './libraryMetadata';
import { RETAINED_PREFERENCE_SEED } from './libraryRetainedViews';
import { ensureSyncPolicy } from './syncLoader';
import { ContinueProjector } from './library';

class MemoryVault implements Vault {
  readonly values = new Map<string, Uint8Array>();
  readonly reads: string[] = [];
  async get(key: string) {
    this.reads.push(key);
    return this.values.get(key)?.slice();
  }
  async entries(prefix: string) {
    return [...this.values].filter(([key]) => key.startsWith(prefix));
  }
  async put(key: string, value: Uint8Array) {
    this.values.set(key, value.slice());
  }
  async delete(key: string) {
    this.values.delete(key);
  }
  async remove(prefix: string) {
    for (const key of this.values.keys()) if (key.startsWith(prefix)) this.values.delete(key);
  }
  async compareAndCommit(
    key: string,
    expected: Uint8Array | undefined,
    changes: readonly VaultChange[],
  ) {
    const current = this.values.get(key);
    if (!(
      current === expected ||
      (!!current &&
        !!expected &&
        current.byteLength === expected.byteLength &&
        current.every((byte, index) => byte === expected[index]))
    ))
      return false;
    const next = new Map(this.values);
    for (const change of changes) {
      if (change.kind === 'put') next.set(change.key, change.value.slice());
      else next.delete(change.key);
    }
    this.values.clear();
    for (const [name, value] of next) this.values.set(name, value);
    return true;
  }
}

class FactVault extends MemoryVault {
  async page(prefix: string, after: string | undefined, limit: number) {
    // IndexedDB orders keys by code unit, as `after` is compared here; `localeCompare` would order them by collation
    // and cost about a tenth of a 2,300-row import test.
    return [...this.values]
      .filter(([key]) => key.startsWith(prefix) && (after === undefined || key > after))
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .slice(0, limit);
  }
  async commit(changes: readonly VaultChange[]) {
    const next = new Map(this.values);
    for (const change of changes) {
      if (change.kind === 'put') next.set(change.key, change.value.slice());
      else next.delete(change.key);
    }
    this.values.clear();
    for (const [key, value] of next) this.values.set(key, value);
  }
}

const raw = Uint8Array.from({ length: 32 }, (_, index) => 100 + index);
const libraryKey = btoa(String.fromCharCode(...raw));
const request: LibraryServiceHello = {
  type: 'hello',
  protocol: LIBRARY_SERVICE_PROTOCOL,
  requestId: 'request',
  clientId: 'client',
  libraryKey,
  wire: 5,
  mode: 'online',
};
const content = { title: vi.fn(async () => ({ kind: 'missing' as const })) };

/**
 * The import tests open a library of a thousand sealed rows: about half a second of decrypting on a quiet machine, and
 * several times that on one running the rest of the suite, so vitest's five seconds measures the machine rather than
 * the code. A test that never reaches its condition still fails, at this bound.
 */
const TEST_TIMEOUT = 30_000;
vi.setConfig({ testTimeout: TEST_TIMEOUT });

/** `vi.waitFor` bounded by the test's timeout, not by its default second, for the same reason. */
const waitFor = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: TEST_TIMEOUT });

const factTitle = (status: TitleRow['status']['value'], at: number): TitleRow => ({
  kind: 'rec',
  schema: 2,
  title: { type: 'movie', id: 77 },
  status: { value: status, at: [at, 0, 'device'] },
  resume: { value: 0, at: [at, 0, 'device'], viewing: 0 },
  reaction: { value: null, at: [at, 0, 'device'] },
  deleted: { value: false, at: [at, 0, 'device'] },
  dismissed: { value: false, at: [0, 0, ''] },
  episodesReset: null,
  addedAt: at,
  watchedAt: status === 'watched' ? at : null,
});

async function cached(vault: Vault): Promise<FinishedLibraryViews> {
  const value: FinishedLibraryViews = {
    schema: FINISHED_LIBRARY_VIEWS_SCHEMA,
    identity: {
      libraryId: (await deriveKeys(raw)).id,
      generation: 'generation-a',
      head: 12,
      authorityRevision: 'revision-a',
      policyVersion: FINISHED_LIBRARY_POLICY,
      rowsVersion: 3,
      layoutVersion: 'layout-a',
      recommendationVersion: FINISHED_LIBRARY_RECOMMENDATIONS,
      reconsiderAt: Date.now() + 60_000,
    },
    pieces: {
      watchlist: { titles: [{ type: 'movie', id: 7 }] },
      recommendations: {
        owned: [{ type: 'movie', id: 7 }],
        watched: [],
        standings: [],
        weighted: [],
        seeds: { watched: [], watchlisted: [{ type: 'movie', id: 7 }] },
      },
      continue: { view: { kind: 'continue', items: [], needsShapes: [] }, layouts: {} },
      settings: {
        kind: 'settings',
        preferences: {
          excludedGenres: [],
          excludedLanguages: [],
          hideAnime: false,
          hideWatched: false,
          shownSubtitleLanguages: [],
          subtitlesPerLanguage: 3,
          autoSkipSegments: false,
          autoplayTrailers: true,
          ratingSources: ['imdb', 'tmdb', 'rottenTomatoes', 'metacritic'],
          shownWarnings: [],
          services: [],
          servicesConfigured: false,
        },
        assistant: { read: false, write: false },
      },
      runtime: { kind: 'runtime', pluginManifestUrls: [], privateRemuxUrl: null },
      devices: {
        kind: 'devices',
        devices: [{ id: 'living-room', name: 'Living Room', kind: 'tv' }],
      },
    },
  } as unknown as FinishedLibraryViews;
  await writeFinishedLibraryViews(libraryKey, vault, value);
  await writeEncryptedLibraryValue(libraryKey, vault, LIBRARY_LOCAL_AUTHORITY, {
    generation: value.identity.generation,
    head: value.identity.head,
    authorityRevision: value.identity.authorityRevision,
    rowsVersion: value.identity.rowsVersion,
  });
  return value;
}

function fullAuthority(): LibraryServiceAuthority {
  return {
    generation: 'generation-a',
    async select(selection) {
      if (selection.kind === 'history')
        return {
          kind: 'history',
          revision: 'history-test',
          filter: {},
          total: 0,
          facets: { all: 0, movie: 0, tv: 0, years: [] },
          items: [],
        };
      if (selection.kind === 'continue') return { kind: 'continue', items: [], needsShapes: [] };
      throw new Error(`unexpected ${selection.kind}`);
    },
    async command() {
      return { outcome: 'unchanged', delivery: 'synced', affected: [] };
    },
    async query(query) {
      if (query.kind === 'relay.membership') return { kind: 'relay.membership', capability: null };
      throw new Error(`unexpected ${query.kind}`);
    },
    async task(task) {
      throw new Error(`unexpected ${task.kind}`);
    },
    async observe() {
      return { outcome: 'unchanged', affected: [] };
    },
  };
}

it('serves capability-selected startup views without opening the document authority', async () => {
  const vault = new MemoryVault();
  const value = await cached(vault);
  vault.reads.length = 0;
  const openFull = vi.fn(async () => fullAuthority());
  const opened = await openFinishedLibraryViewAuthority(request, vault, openFull, content, vi.fn());
  expect(opened).not.toBeNull();
  expect(vault.reads).toHaveLength(2);
  await expect(opened!.authority.select({ kind: 'overview' })).resolves.toEqual({
    kind: 'overview',
    ...value.pieces.recommendations,
    watchlist: value.pieces.watchlist!.titles,
  });
  expect(vault.reads.some((key) => key.endsWith(':continue'))).toBe(false);
  expect(vault.reads.some((key) => key.endsWith(':settings'))).toBe(false);
  expect(vault.reads.some((key) => key.endsWith(':runtime'))).toBe(false);
  expect(vault.reads.some((key) => key.endsWith(':devices'))).toBe(false);
  await expect(opened!.authority.select({ kind: 'continue' })).resolves.toEqual(
    value.pieces.continue!.view,
  );
  await expect(opened!.authority.select({ kind: 'settings' })).resolves.toEqual(
    value.pieces.settings,
  );
  await expect(opened!.authority.select({ kind: 'devices' })).resolves.toEqual(
    value.pieces.devices,
  );
  await expect(opened!.authority.query({ kind: 'relay.membership' })).resolves.toMatchObject({
    kind: 'relay.membership',
    capability: { libraryId: value.identity.libraryId },
  });
  expect(openFull).not.toHaveBeenCalled();
});

it('serves the Watchlist grid without what the kept Continue view shows or still needs a layout for', async () => {
  const vault = new MemoryVault();
  const value = await cached(vault);
  const series = (id: number) => ({ type: 'tv' as const, id });
  value.pieces.watchlist = {
    titles: [{ type: 'movie', id: 7 }, series(20), series(21), series(22)],
  };
  value.pieces.continue = {
    view: {
      kind: 'continue',
      items: [{ title: series(20), fraction: 0, episode: { season: 1, episode: 2 } }],
      needsShapes: [series(22)],
    },
    layouts: {},
  };
  await writeFinishedLibraryViews(libraryKey, vault, value);
  const openFull = vi.fn(async () => fullAuthority());
  const opened = await openFinishedLibraryViewAuthority(request, vault, openFull, content, vi.fn());
  await expect(opened!.authority.select({ kind: 'watchlist' })).resolves.toEqual({
    kind: 'watchlist',
    titles: [{ type: 'movie', id: 7 }, series(21)],
  });
  expect(openFull).not.toHaveBeenCalled();
});

it('opens completed capability facts without a monolithic snapshot or finished-view cache', async () => {
  await ensureSyncPolicy();
  const vault = new FactVault();
  const keys = await deriveKeys(raw);
  const row = factTitle('watchlist', 10);
  const encrypted = await seal(keys, row);
  const facts = (await LibraryFactStore.open(libraryKey, vault))!;
  await facts.commitBatch(
    'generation-a',
    12,
    [{ k: encrypted.k, seq: 12, value: encrypted.v, row }],
    true,
  );
  const openFull = vi.fn(async () => fullAuthority());
  const opened = await openFinishedLibraryViewAuthority(request, vault, openFull, content, vi.fn());

  await expect(opened!.authority.select({ kind: 'overview' })).resolves.toMatchObject({
    kind: 'overview',
    watchlist: [{ type: 'movie', id: 77 }],
  });
  expect(openFull).not.toHaveBeenCalled();
  await expect(opened!.authority.select({ kind: 'history' })).resolves.toMatchObject({
    kind: 'history',
    items: [],
  });
  expect(openFull).not.toHaveBeenCalled();
});

it('serves exact History episode details from bounded checkpoint membership without promotion', async () => {
  await ensureSyncPolicy();
  const vault = new FactVault();
  const keys = await deriveKeys(raw);
  const title = { type: 'tv' as const, id: 88 };
  const documents: DocumentRow[] = [
    {
      format: 4,
      kind: 'title',
      title,
      status: { value: 'watchlist', at: [1, 0, 'device'] },
      addedAt: 1,
    },
    {
      format: 4,
      kind: 'season',
      title,
      season: 1,
      seasonReset: null,
      episodes: {
        1: {
          progress: { value: 1, at: [2_000, 0, 'device'], viewing: 0 },
          imported: false,
          plays: { 0: 2_000 },
          cleared: null,
        },
      },
    },
  ];
  const encrypted = await Promise.all(documents.map((row) => seal(keys, row)));
  const facts = (await LibraryFactStore.open(libraryKey, vault))!;
  await facts.commitBatch(
    'generation-a',
    12,
    encrypted.map(({ k, v }, index) => ({ k, value: v, seq: 11 + index, row: documents[index]! })),
    true,
  );
  const openFull = vi.fn(async () => fullAuthority());
  const opened = await openFinishedLibraryViewAuthority(request, vault, openFull, content, vi.fn());
  const history = await opened!.authority.select({ kind: 'history' });
  expect(history).toMatchObject({
    kind: 'history',
    items: [{ title, episodes: 1 }],
  });
  if (history.kind !== 'history') throw new Error('expected History');

  await expect(
    opened!.authority.query({
      kind: 'history.episodes',
      revision: history.revision,
      titles: [title],
    }),
  ).resolves.toEqual({
    kind: 'history.episodes',
    revision: history.revision,
    stale: false,
    items: [{ title, seen: [{ season: 1, episode: 1 }] }],
  });
  await expect(
    opened!.authority.query({
      kind: 'history.episodes',
      revision: history.revision,
      titles: [{ type: 'tv', id: 999 }],
    }),
  ).resolves.toEqual({
    kind: 'history.episodes',
    revision: history.revision,
    stale: false,
    items: [{ title: { type: 'tv', id: 999 }, seen: [] }],
  });
  expect(openFull).not.toHaveBeenCalled();

  // Losing a member document makes details stale; it must not silently scan/promote the full log. The documents are
  // one journal batch here, lost together, and a store holds what it read: a new open reads them again.
  for (const stored of [...vault.values.keys()])
    if (stored.includes(':journal:')) vault.values.delete(stored);
  const reopened = await openFinishedLibraryViewAuthority(
    request,
    vault,
    openFull,
    content,
    vi.fn(),
  );
  await expect(
    reopened!.authority.query({
      kind: 'history.episodes',
      revision: history.revision,
      titles: [title],
    }),
  ).resolves.toEqual({
    kind: 'history.episodes',
    revision: history.revision,
    stale: true,
    items: [],
  });
  expect(openFull).not.toHaveBeenCalled();
});

/**
 * den-edge's `/changes` over `entries`: oldest first after `since`, and — unless `older`, a den-edge that predates them
 * and reads every request as one from `since=0` — newest first below `before` and the named `keys`. `limit` defaults
 * as den-edge's does; `fail` throws for the requests it names; `counted` reports the library's rows with a
 * newest-first page, as a newer den-edge does.
 */
function changesEdge(
  entries: ReadonlyArray<{ k: string; seq: number; v: string }>,
  generation: string,
  {
    older = false,
    fail,
    counted = false,
  }: { older?: boolean; fail?: (url: URL) => boolean; counted?: boolean } = {},
) {
  const requests: URL[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (input) => {
    const url = new URL(String(input), 'https://den.test');
    if (url.pathname.endsWith('/member')) return new Response(null, { status: 204 });
    requests.push(url);
    if (fail?.(url)) throw new Error('device stopped');
    const limit = Number(url.searchParams.get('limit') ?? 500);
    const head = Math.max(0, ...entries.map((entry) => entry.seq));
    const keys = url.searchParams.get('keys');
    const before = url.searchParams.get('before');
    let body: Record<string, unknown>;
    if (!older && keys !== null) {
      const named = new Set(keys.split(','));
      body = {
        entries: entries.filter((entry) => named.has(entry.k)),
        more: false,
        selected: true,
      };
    } else if (!older && before !== null) {
      const below = entries.filter((entry) => entry.seq < Number(before)).reverse();
      body = {
        entries: below.slice(0, limit),
        more: below.length > limit,
        order: 'desc',
        ...(counted ? { rows: entries.length } : {}),
      };
    } else {
      const since = Number(url.searchParams.get('since') ?? 0);
      const after = entries.filter((entry) => entry.seq > since);
      body = { entries: after.slice(0, limit), more: after.length > limit };
    }
    return new Response(JSON.stringify({ generation, head, ...body }), { status: 200 });
  });
  return { fetchImpl, requests };
}

it('cold-imports bounded pages from an older den-edge and serves the main startup capabilities without full hydration', async () => {
  await ensureSyncPolicy();
  const vault = new FactVault();
  const keys = await deriveKeys(raw);
  const entries = await Promise.all(
    Array.from({ length: 130 }, async (_, index) => {
      const row = { ...factTitle(index % 2 ? 'watchlist' : 'watched', index + 1) };
      row.title = { type: 'movie', id: index + 1 };
      const encrypted = await seal(keys, row);
      return { ...encrypted, seq: index + 1 };
    }),
  );
  const pageSizes: number[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (input) => {
    const url = new URL(String(input), 'https://den.test');
    if (url.pathname.endsWith('/member')) return new Response(null, { status: 204 });
    // An older den-edge reads a newest-first or by-key request as one from `since=0`, unmarked.
    const since = Number(url.searchParams.get('since') ?? 0);
    const limit = Number(url.searchParams.get('limit') ?? 500);
    if (url.searchParams.has('since')) pageSizes.push(limit);
    const page = entries.filter((entry) => entry.seq > since).slice(0, limit);
    return new Response(
      JSON.stringify({
        generation: 'generation-cold',
        head: entries.length,
        more: page.at(-1)?.seq !== entries.length,
        entries: page,
      }),
      { status: 200 },
    );
  });
  const openFull = vi.fn(async () => fullAuthority());
  const commitBatch = vi.spyOn(LibraryFactStore.prototype, 'commitBatch');
  const progress = vi.fn();
  const opened = await openFinishedLibraryViewAuthority(
    request,
    vault,
    openFull,
    content,
    fetchImpl,
    progress,
  );

  // Asked newest first, it answered unmarked: one oldest-first read of the whole history follows, each committed
  // checkpoint bounded and saying how far it is, after a 0 before the first request.
  expect(pageSizes).toEqual([1000]);
  expect(commitBatch.mock.calls.map(([, , batch]) => batch.length)).toEqual([64, 64, 2]);
  commitBatch.mockRestore();
  expect(progress.mock.calls.map(([value]) => value)).toEqual([0, 64 / 130, 128 / 130, 1]);
  await expect(opened!.authority.select({ kind: 'overview' })).resolves.toMatchObject({
    watchlist: expect.arrayContaining([{ type: 'movie', id: 2 }]),
  });
  await expect(opened!.authority.select({ kind: 'settings' })).resolves.toMatchObject({
    kind: 'settings',
    assistant: { read: false, write: false },
  });
  await expect(opened!.authority.select({ kind: 'devices' })).resolves.toEqual({
    kind: 'devices',
    devices: [],
  });
  expect(openFull).not.toHaveBeenCalled();
  expect([...vault.values.keys()].some((key) => /:log\.v[14]$/.test(key))).toBe(false);
  expect(await (await LibraryFactStore.open(libraryKey, vault))!.manifest()).toMatchObject({
    generation: 'generation-cold',
    head: 130,
    complete: true,
  });
});

it('resumes a cold import from an older den-edge from the last atomically committed page', async () => {
  await ensureSyncPolicy();
  const vault = new FactVault();
  const keys = await deriveKeys(raw);
  const entries = await Promise.all(
    Array.from({ length: 90 }, async (_, index) => {
      const value = { ...factTitle('watchlist', index + 1) };
      value.title = { type: 'movie', id: index + 1 };
      return { ...(await seal(keys, value)), seq: index + 1 };
    }),
  );
  const interrupted = vi.fn<typeof fetch>(async (input) => {
    const url = new URL(String(input), 'https://den.test');
    if (url.pathname.endsWith('/member')) return new Response(null, { status: 204 });
    // The device stops once the first page is read; an older den-edge answers every other request as `since=0`.
    if (Number(url.searchParams.get('since') ?? 0) > 0) throw new Error('device stopped');
    return new Response(
      JSON.stringify({
        generation: 'generation-resume',
        head: entries.length,
        more: true,
        entries: entries.slice(0, 64),
      }),
      { status: 200 },
    );
  });
  await expect(
    openFinishedLibraryViewAuthority(request, vault, vi.fn(), content, interrupted),
  ).resolves.toBeNull();
  expect(await (await LibraryFactStore.open(libraryKey, vault))!.manifest()).toMatchObject({
    generation: 'generation-resume',
    head: 64,
    complete: false,
  });

  const resumedSince: number[] = [];
  const resumed = vi.fn<typeof fetch>(async (input) => {
    const url = new URL(String(input), 'https://den.test');
    if (url.pathname.endsWith('/member')) return new Response(null, { status: 204 });
    const since = Number(url.searchParams.get('since'));
    resumedSince.push(since);
    const page = entries.filter((entry) => entry.seq > since).slice(0, 64);
    return new Response(
      JSON.stringify({
        generation: 'generation-resume',
        head: entries.length,
        more: page.at(-1)?.seq !== entries.length,
        entries: page,
      }),
      { status: 200 },
    );
  });
  const opened = await openFinishedLibraryViewAuthority(request, vault, vi.fn(), content, resumed);
  expect(resumedSince).toEqual([64]);
  expect(await (await LibraryFactStore.open(libraryKey, vault))!.manifest()).toMatchObject({
    head: 90,
    complete: true,
  });
  await expect(opened!.authority.select({ kind: 'overview' })).resolves.toMatchObject({
    watchlist: expect.arrayContaining([{ type: 'movie', id: 90 }]),
  });
});

const settledHistories = new Map<number, ReturnType<typeof sealSettledLongAgo>>();

/**
 * A library whose oldest row is its preferences (anime hidden), then `titles` watchlisted titles, newest last. Sealing
 * a thousand rows is most of what these tests cost, so each size is sealed once; callers copy before changing it.
 */
function settledLongAgo(titles: number) {
  let sealed = settledHistories.get(titles);
  if (!sealed) settledHistories.set(titles, (sealed = sealSettledLongAgo(titles)));
  return sealed;
}

// Sealed while the file is collected, so no test spends its own timeout on it.
await settledLongAgo(1_100);
await settledLongAgo(2_300);

async function sealSettledLongAgo(titles: number) {
  const keys = await deriveKeys(raw);
  const prefs: SettingsRow = {
    kind: 'set',
    schema: 2,
    name: 'prefs',
    values: { 'den.hideAnime': { value: { bool: true }, at: [1, 0, 'device'] } },
  };
  const entries = [{ ...(await seal(keys, prefs)), seq: 1 }];
  for (let id = 1; id <= titles; id += 1) {
    const row = { ...factTitle('watchlist', id + 1), title: { type: 'movie' as const, id } };
    entries.push({ ...(await seal(keys, row)), seq: id + 1 });
  }
  return entries;
}

it('draws a first open from its newest page and its settings by key, then reads the rest behind it', async () => {
  await ensureSyncPolicy();
  const vault = new FactVault();
  const entries = await settledLongAgo(1_100);
  const edge = changesEdge(entries, 'generation-newest');
  // The rest of the history waits until the first page has been looked at.
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const before = new URL(String(input), 'https://den.test').searchParams.get('before');
    if (before !== null && Number(before) < Number.MAX_SAFE_INTEGER) await released;
    return edge.fetchImpl(input, init);
  });
  const openFull = vi.fn(async () => fullAuthority());
  const progress = vi.fn();
  const opened = await openFinishedLibraryViewAuthority(
    request,
    vault,
    openFull,
    content,
    fetchImpl,
    progress,
  );

  // Answered after one newest-first page, with the settings read by key beside it.
  expect(edge.requests.map((url) => [...url.searchParams.keys()].sort().join('&'))).toEqual([
    'before&limit',
    'keys',
  ]);
  expect(edge.requests[0]!.searchParams.get('limit')).toBe('128');
  const first = (await opened!.authority.select({ kind: 'overview' })) as { watchlist: unknown[] };
  expect(first.watchlist).toContainEqual({ type: 'movie', id: 1_100 });
  expect(first.watchlist).not.toContainEqual({ type: 'movie', id: 1 });
  // The oldest row of all, yet already applied.
  await expect(opened!.authority.select({ kind: 'settings' })).resolves.toMatchObject({
    preferences: { hideAnime: true },
  });
  expect(await (await LibraryFactStore.open(libraryKey, vault))!.manifest()).toMatchObject({
    head: 1_101,
    complete: false,
    floor: 974,
  });
  expect(progress.mock.calls.at(-1)![0]).toBeLessThan(1);

  const changed = vi.fn();
  opened!.authority.listen?.(changed);
  release();
  await waitFor(async () =>
    expect(await (await LibraryFactStore.open(libraryKey, vault))!.manifest()).toMatchObject({
      head: 1_101,
      complete: true,
    }),
  );
  await waitFor(() =>
    expect(changed).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'changed',
        affected: expect.arrayContaining([{ kind: 'overview' }]),
      }),
    ),
  );
  expect(
    edge.requests
      .filter((url) => url.searchParams.has('before'))
      .map((url) => url.searchParams.get('limit')),
  ).toEqual(['128', '1000']);
  const filled = (await opened!.authority.select({ kind: 'overview' })) as { watchlist: unknown[] };
  expect(filled.watchlist).toContainEqual({ type: 'movie', id: 1 });
  expect(progress.mock.calls.at(-1)![0]).toBe(1);
  expect(openFull).not.toHaveBeenCalled();
}, 10_000);

it('keeps full background pages pipelined and refills after each one until a large first import is complete', async () => {
  await ensureSyncPolicy();
  const vault = new FactVault();
  const entries = await settledLongAgo(2_300);
  const edge = changesEdge(entries, 'generation-many-background-pages', { counted: true });
  const gates = Array.from({ length: 3 }, () => {
    let release!: () => void;
    return { waiting: new Promise<void>((resolve) => (release = resolve)), release };
  });
  let backgroundAsked = 0;
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const before = new URL(String(input), 'https://den.test').searchParams.get('before');
    if (before !== null && Number(before) < Number.MAX_SAFE_INTEGER) {
      const gate = gates[backgroundAsked++];
      if (gate) await gate.waiting;
    }
    return edge.fetchImpl(input, init);
  });
  const progress = vi.fn();
  const opened = await openFinishedLibraryViewAuthority(
    request,
    vault,
    vi.fn(async () => fullAuthority()),
    content,
    fetchImpl,
    progress,
  );
  expect(opened).not.toBeNull();
  expect(backgroundAsked).toBe(1);
  const initial = (await opened!.authority.select({ kind: 'overview' })) as {
    watchlist: unknown[];
  };
  expect(initial.watchlist).toContainEqual({ type: 'movie', id: 2_300 });
  expect(initial.watchlist).not.toContainEqual({ type: 'movie', id: 1 });

  const changed = vi.fn();
  opened!.authority.listen?.(changed);
  gates[0]!.release();
  await waitFor(() => expect(backgroundAsked).toBe(2));
  await waitFor(async () =>
    expect(await (await LibraryFactStore.open(libraryKey, vault))!.manifest()).toMatchObject({
      complete: false,
      floor: 1_174,
    }),
  );
  await waitFor(() => expect(changed).toHaveBeenCalledTimes(1));

  gates[1]!.release();
  await waitFor(() => expect(backgroundAsked).toBe(3));
  await waitFor(async () =>
    expect(await (await LibraryFactStore.open(libraryKey, vault))!.manifest()).toMatchObject({
      complete: false,
      floor: 174,
    }),
  );
  await waitFor(() => expect(changed).toHaveBeenCalledTimes(2));

  gates[2]!.release();
  await waitFor(async () =>
    expect(await (await LibraryFactStore.open(libraryKey, vault))!.manifest()).toMatchObject({
      head: 2_301,
      complete: true,
    }),
  );
  await waitFor(() => expect(changed).toHaveBeenCalledTimes(3));
  expect(
    edge.requests
      .filter((url) => url.searchParams.has('before'))
      .map((url) => url.searchParams.get('limit')),
  ).toEqual(['128', '1000', '1000', '1000']);
  const reported = progress.mock.calls.map(([value]) => value);
  for (const value of [128, 1_128, 2_128])
    expect(reported).toContainEqual(expect.closeTo(value / entries.length, 5));
  expect(reported.at(-1)).toBe(1);
  const filled = (await opened!.authority.select({ kind: 'overview' })) as {
    watchlist: unknown[];
  };
  expect(filled.watchlist).toContainEqual({ type: 'movie', id: 1 });
});

it('waits for a newest-first import before reading a title from the completed facts', async () => {
  await ensureSyncPolicy();
  const vault = new FactVault();
  const entries = await settledLongAgo(1_100);
  const edge = changesEdge(entries, 'generation-title-during-fill');
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const before = new URL(String(input), 'https://den.test').searchParams.get('before');
    if (before !== null && Number(before) < Number.MAX_SAFE_INTEGER) await released;
    return edge.fetchImpl(input, init);
  });
  const openFull = vi.fn(async () => fullAuthority());
  const opened = await openFinishedLibraryViewAuthority(
    request,
    vault,
    openFull,
    content,
    fetchImpl,
  );

  // This title is in the older page that is still being imported. Opening it must join that read rather than start
  // a second, oldest-first read of the whole library.
  let selected = false;
  const selection = opened!.authority.select({
    kind: 'title',
    title: { type: 'movie', id: 1 },
  });
  void selection.then(
    () => (selected = true),
    () => (selected = true),
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(selected).toBe(false);
  expect(openFull).not.toHaveBeenCalled();

  release();
  await expect(selection).resolves.toMatchObject({
    kind: 'title',
    title: { type: 'movie', id: 1 },
  });
  await expect((await LibraryFactStore.open(libraryKey, vault))!.manifest()).resolves.toMatchObject(
    {
      complete: true,
    },
  );
  expect(openFull).not.toHaveBeenCalled();
});

it('counts a first open’s progress in rows, and asks for the second page as the first arrives', async () => {
  await ensureSyncPolicy();
  // Older rows replaced over the years: below the newest 1,000, the history's sequence numbers are ten apart.
  const settled = [...(await settledLongAgo(1_100))].sort((a, b) => a.seq - b.seq);
  const older = settled.length - 1_000;
  const entries = settled.map((entry, at) => ({
    ...entry,
    seq: at < older ? 1 + at * 10 : 1 + older * 10 + (at - older),
  }));
  const top = entries.at(-1)!.seq;
  const firstPageFloor = entries.at(-128)!.seq;
  const progressAfterFirstPage = async (counted: boolean) => {
    const vault = new FactVault();
    const edge = changesEdge(entries, 'generation-rows', { counted });
    const pagesAsked = () => edge.requests.filter((url) => url.searchParams.has('before')).length;
    // How many history pages had been asked for when the first batch was kept.
    let askedAtFirstSave = 0;
    const progress = vi.fn((value: number) => {
      if (value > 0 && !askedAtFirstSave) askedAtFirstSave = pagesAsked();
    });
    const opened = await openFinishedLibraryViewAuthority(
      request,
      vault,
      vi.fn(async () => fullAuthority()),
      content,
      edge.fetchImpl,
      progress,
    );
    expect(opened).not.toBeNull();
    const firstPage = progress.mock.calls.map(([value]) => value).filter((value) => value < 1);
    return { last: firstPage.at(-1)!, askedAtFirstSave };
  };

  const counted = await progressAfterFirstPage(true);
  // 128 of 1,100 rows kept: what the line says, not how far below the head the page reached.
  expect(counted.last).toBeCloseTo(128 / entries.length, 2);
  expect(counted.askedAtFirstSave).toBe(2);
  // An older den-edge says no count: the share of sequence numbers read, as before.
  const uncounted = await progressAfterFirstPage(false);
  expect(uncounted.last).toBeCloseTo(1 - (firstPageFloor - 1) / top, 2);
  expect(uncounted.last).toBeLessThan(counted.last);
}, 10_000);

it('ends a first open’s progress when its read gives up, so the line never outlives it', async () => {
  await ensureSyncPolicy();
  const edge = changesEdge(await settledLongAgo(10), 'generation-gives-up', {
    fail: (url) => url.searchParams.has('before'),
  });
  const progress = vi.fn();
  await openFinishedLibraryViewAuthority(
    request,
    new FactVault(),
    vi.fn(async () => fullAuthority()),
    content,
    edge.fetchImpl,
    progress,
  );
  expect(progress.mock.calls.map(([value]) => value)).toEqual([0, 1]);
});

it('resumes a newest-first import below the last committed page, and opens the log when the rest stops', async () => {
  await ensureSyncPolicy();
  const vault = new FactVault();
  const entries = await settledLongAgo(1_100);
  // The device stops once the first page is kept.
  const interrupted = changesEdge(entries, 'generation-newest', {
    fail: (url) => Number(url.searchParams.get('before') ?? Infinity) < Number.MAX_SAFE_INTEGER,
  });
  const openFull = vi.fn(async () => fullAuthority());
  const opened = await openFinishedLibraryViewAuthority(
    request,
    vault,
    openFull,
    content,
    interrupted.fetchImpl,
  );
  expect(opened).not.toBeNull();
  // The stopped read leaves Home to the full log rather than to half a history.
  await waitFor(() => expect(openFull).toHaveBeenCalledOnce());
  await opened!.authority.close?.();

  const resumed = changesEdge(entries, 'generation-newest');
  let releaseResume!: () => void;
  const resumeReleased = new Promise<void>((resolve) => (releaseResume = resolve));
  let resumeAsked = 0;
  const resumeFetch = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input), 'https://den.test');
    if (url.searchParams.has('before')) {
      resumeAsked++;
      await resumeReleased;
    }
    return resumed.fetchImpl(input, init);
  });
  const resumedFull = vi.fn(async () => fullAuthority());
  const reopened = await openFinishedLibraryViewAuthority(
    request,
    vault,
    resumedFull,
    content,
    resumeFetch,
  );
  // The committed newest page is already a safe Home snapshot. Reopening answers from it while the next page is
  // still on the network, instead of putting the same cold wait on the foreground twice.
  expect(resumeAsked).toBe(1);
  await expect(reopened!.authority.select({ kind: 'overview' })).resolves.toMatchObject({
    watchlist: expect.arrayContaining([{ type: 'movie', id: 1_100 }]),
  });
  expect(resumedFull).not.toHaveBeenCalled();
  releaseResume();
  // Resume below the durable floor in full background pages, without reading the settings again.
  await waitFor(() => expect(resumed.requests).toHaveLength(1));
  expect(
    resumed.requests.map((url) => [url.searchParams.get('before'), url.searchParams.get('limit')]),
  ).toEqual([['974', '1000']]);
  await waitFor(async () =>
    expect(await (await LibraryFactStore.open(libraryKey, vault))!.manifest()).toMatchObject({
      head: 1_101,
      complete: true,
    }),
  );
  await expect(reopened!.authority.select({ kind: 'overview' })).resolves.toMatchObject({
    watchlist: expect.arrayContaining([{ type: 'movie', id: 1 }]),
  });
});

it('stops a resumed import before promotion or close completes', async () => {
  await ensureSyncPolicy();
  const vault = new FactVault();
  const entries = await settledLongAgo(1_100);
  const interrupted = changesEdge(entries, 'generation-promote-resume', {
    fail: (url) => Number(url.searchParams.get('before') ?? Infinity) < Number.MAX_SAFE_INTEGER,
  });
  const first = await openFinishedLibraryViewAuthority(
    request,
    vault,
    vi.fn(async () => fullAuthority()),
    content,
    interrupted.fetchImpl,
  );
  await waitFor(async () =>
    expect(await (await LibraryFactStore.open(libraryKey, vault))!.manifest()).toMatchObject({
      complete: false,
      floor: 974,
    }),
  );
  await first!.authority.close?.();

  let aborted = false;
  let resumeAsked = false;
  const resumeFetch = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input), 'https://den.test');
    if (url.pathname.endsWith('/member')) return new Response(null, { status: 204 });
    resumeAsked = true;
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      const stop = () => {
        aborted = true;
        reject(new DOMException('stopped', 'AbortError'));
      };
      if (signal?.aborted) stop();
      else signal?.addEventListener('abort', stop, { once: true });
    });
  });
  const openFull = vi.fn(async () => {
    expect(aborted).toBe(true);
    return fullAuthority();
  });
  const reopened = await openFinishedLibraryViewAuthority(
    request,
    vault,
    openFull,
    content,
    resumeFetch,
  );
  expect(resumeAsked).toBe(true);

  await expect(
    reopened!.authority.command(
      { kind: 'watchlist.add', title: { type: 'movie', id: 9 } },
      'promote-after-resume',
    ),
  ).resolves.toMatchObject({ outcome: 'unchanged' });
  expect(openFull).toHaveBeenCalledOnce();
  await expect((await LibraryFactStore.open(libraryKey, vault))!.manifest()).resolves.toMatchObject(
    {
      complete: false,
      floor: 974,
    },
  );
  await reopened!.authority.close?.();

  let closeAborted = false;
  const closeFetch = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input), 'https://den.test');
    if (url.pathname.endsWith('/member')) return new Response(null, { status: 204 });
    return new Promise<Response>((_resolve, reject) => {
      const stop = () => {
        closeAborted = true;
        reject(new DOMException('stopped', 'AbortError'));
      };
      if (init?.signal?.aborted) stop();
      else init?.signal?.addEventListener('abort', stop, { once: true });
    });
  });
  const closeFull = vi.fn(async () => fullAuthority());
  const closing = await openFinishedLibraryViewAuthority(
    request,
    vault,
    closeFull,
    content,
    closeFetch,
  );
  await closing!.authority.close?.();
  expect(closeAborted).toBe(true);
  expect(closeFull).not.toHaveBeenCalled();
});

it('applies one changed document to capability facts without opening unrelated documents', async () => {
  vi.useFakeTimers();
  try {
    await ensureSyncPolicy();
    const vault = new FactVault();
    const keys = await deriveKeys(raw);
    const old = factTitle('watchlist', 10);
    const replacement = factTitle('watched', 20);
    const before = await seal(keys, old);
    const after = await seal(keys, replacement);
    expect(after.k).toBe(before.k);
    const facts = (await LibraryFactStore.open(libraryKey, vault))!;
    await facts.commitBatch(
      'generation-a',
      12,
      [{ k: before.k, seq: 12, value: before.v, row: old }],
      true,
    );
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          generation: 'generation-a',
          head: 13,
          more: false,
          entries: [{ k: after.k, seq: 13, v: after.v }],
        }),
        { status: 200 },
      ),
    );
    const openFull = vi.fn(async () => fullAuthority());
    const opened = await openFinishedLibraryViewAuthority(
      request,
      vault,
      openFull,
      content,
      fetchImpl,
    );
    await expect(opened!.authority.select({ kind: 'overview' })).resolves.toMatchObject({
      watchlist: [{ type: 'movie', id: 77 }],
    });
    await opened!.authority.observe({
      kind: 'lifecycle',
      visible: true,
      online: true,
      playbackActive: false,
    });
    await vi.advanceTimersByTimeAsync(0);
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce());
    await waitFor(() => expect(facts.manifest()).resolves.toMatchObject({ head: 13 }));
    await expect(opened!.authority.select({ kind: 'overview' })).resolves.toMatchObject({
      watchlist: [],
      watched: [{ type: 'movie', id: 77 }],
    });
    expect(openFull).not.toHaveBeenCalled();
    expect(await facts.manifest()).toMatchObject({ head: 13, complete: true });
  } finally {
    vi.useRealTimers();
  }
});

/** A series in the fact store as Library v4 documents: its title, and season 1 with episodes 1–2 watched, 3 half. */
/** A series in progress on `device`; `seconds` is where its third episode was left, when given. */
async function seriesFacts(vault: FactVault, seconds?: number) {
  const keys = await deriveKeys(raw);
  const at: [number, number, string] = [Date.now() - 86_400_000, 0, 'device'];
  const episode = (value: number, position?: number) => ({
    // A position is the series' newest mark: Continue's live position comes from that one.
    progress:
      position === undefined
        ? { value, at, viewing: 0 }
        : { value, at: [at[0] + 1_000, 0, 'device'], viewing: 0, seconds: position },
    imported: false,
    plays: { 0: at[0] },
    cleared: null,
  });
  const rows = [
    {
      format: 4,
      kind: 'title',
      title: { type: 'tv', id: 55 },
      status: { value: 'inProgress', at },
      addedAt: at[0],
    },
    {
      format: 4,
      kind: 'season',
      title: { type: 'tv', id: 55 },
      season: 1,
      seasonReset: null,
      episodes: { 1: episode(1), 2: episode(1), 3: episode(0.5, seconds) },
    },
  ] as unknown as Parameters<typeof seal>[1][];
  const entries = await Promise.all(
    rows.map(async (row, index) => {
      const sealed = await seal(keys, row);
      return { k: sealed.k, seq: 10 + index, value: sealed.v, row };
    }),
  );
  const facts = (await LibraryFactStore.open(libraryKey, vault))!;
  await facts.commitBatch('generation-a', 12, entries, true);
}

const seriesShape = {
  kind: 'title-shape' as const,
  title: { type: 'tv' as const, id: 55 },
  seasons: [{ season: 1, episodes: 3 }],
};

it('reads a title’s view from its own documents, as the full log builds it, without opening the log', async () => {
  await ensureSyncPolicy();
  const vault = new FactVault();
  await seriesFacts(vault);
  const openFull = vi.fn(async () => fullAuthority());
  const opened = await openFinishedLibraryViewAuthority(request, vault, openFull, content, vi.fn());

  await expect(opened!.authority.observe(seriesShape)).resolves.toEqual({
    outcome: 'applied',
    affected: [{ kind: 'title', title: { type: 'tv', id: 55 } }],
  });
  const view = await opened!.authority.select({ kind: 'title', title: { type: 'tv', id: 55 } });
  expect(view).toMatchObject({
    kind: 'title',
    listed: true,
    watched: false,
    standing: 'in-progress',
    episodes: [
      { season: 1, episode: 1, watched: true, fraction: 1 },
      { season: 1, episode: 2, watched: true, fraction: 1 },
      { season: 1, episode: 3, watched: false, fraction: 0.5 },
    ],
  });
  expect(openFull).not.toHaveBeenCalled();
});

it('counts a served series’ episodes once naming finds its shape, and hands the log every shape it learnt', async () => {
  await ensureSyncPolicy();
  const vault = new FactVault();
  await seriesFacts(vault);
  const shaped = (id: number) => ({
    kind: 'found' as const,
    value: {
      title: { type: 'tv' as const, id, title: `Series ${id}` },
      shape: { counts: new Map([[1, 3]]) },
    },
  });
  const named = { title: vi.fn(async (ref: { id: number }) => shaped(ref.id)) };
  const full = fullAuthority();
  const observe = vi.spyOn(full, 'observe');
  const openFull = vi.fn(async () => full);
  const opened = await openFinishedLibraryViewAuthority(request, vault, openFull, named, vi.fn());
  const changed: unknown[] = [];
  opened!.authority.listen!((event) => changed.push(event));
  const series = { type: 'tv' as const, id: 55 };

  // The page is open before its shape is known: no episodes yet.
  await expect(opened!.authority.select({ kind: 'title', title: series })).resolves.toMatchObject({
    episodes: [],
  });
  // Naming finds the shape of the series on screen, and of another only named.
  await opened!.authority.query({
    kind: 'library.metadata',
    titles: [series, { type: 'tv', id: 56 }],
  });
  expect(changed).toContainEqual({ kind: 'changed', affected: [{ kind: 'title', title: series }] });
  expect(JSON.stringify(changed)).not.toContain('"id":56');
  await expect(opened!.authority.select({ kind: 'title', title: series })).resolves.toMatchObject({
    episodes: [
      { season: 1, episode: 1, watched: true },
      { season: 1, episode: 2, watched: true },
      { season: 1, episode: 3, watched: false, fraction: 0.5 },
    ],
  });
  // A write opens the log: it is told both shapes. The page names a series once a visit, so a shape the log is not told
  // here is one Continue Watching never has again.
  await opened!.authority.command(
    { kind: 'watchlist.add', title: { type: 'movie', id: 9 } },
    'operation',
  );
  expect(observe.mock.calls.map(([observation]) => observation)).toEqual([
    expect.objectContaining({ kind: 'title-shape', title: series }),
    expect.objectContaining({ kind: 'title-shape', title: { type: 'tv', id: 56 } }),
  ]);
  expect(openFull).toHaveBeenCalledOnce();
});

it('hands the promoted log series shapes whose metadata lookup finished after promotion', async () => {
  await ensureSyncPolicy();
  const vault = new FactVault();
  await seriesFacts(vault);
  const series = { type: 'tv' as const, id: 55 };
  let finishLookup!: (result: {
    kind: 'found';
    value: {
      title: { type: 'tv'; id: number; title: string };
      shape: { counts: Map<number, number> };
    };
  }) => void;
  const named = {
    title: vi.fn(
      () =>
        new Promise<{
          kind: 'found';
          value: {
            title: { type: 'tv'; id: number; title: string };
            shape: { counts: Map<number, number> };
          };
        }>((resolve) => {
          finishLookup = resolve;
        }),
    ),
  };
  const full = fullAuthority();
  const observe = vi.spyOn(full, 'observe').mockResolvedValue({
    outcome: 'applied',
    affected: [{ kind: 'continue' }],
  });
  const openFull = vi.fn(async () => full);
  const opened = await openFinishedLibraryViewAuthority(request, vault, openFull, named, vi.fn());
  const changed: unknown[] = [];
  opened!.authority.listen!((event) => changed.push(event));

  // Start naming before promotion; the lookup stays in flight while promotion hands off to the full log.
  const metadata = opened!.authority.query({ kind: 'library.metadata', titles: [series] });
  await waitFor(() => expect(named.title).toHaveBeenCalledOnce());

  await opened!.authority.command(
    { kind: 'watchlist.add', title: { type: 'movie', id: 9 } },
    'operation',
  );
  expect(openFull).toHaveBeenCalledOnce();
  expect(observe).not.toHaveBeenCalled();

  finishLookup({
    kind: 'found',
    value: {
      title: { type: 'tv', id: 55, title: 'Series 55' },
      shape: { counts: new Map([[1, 3]]) },
    },
  });
  await metadata;

  expect(observe).toHaveBeenCalledWith(
    expect.objectContaining({ kind: 'title-shape', title: series }),
  );
  expect(changed).toContainEqual({ kind: 'changed', affected: [{ kind: 'continue' }] });
});

it('refills Continue from facts when airing dates arrive on a saved-views open', async () => {
  await ensureSyncPolicy();
  const vault = new FactVault();
  const keys = await deriveKeys(raw);
  const at: [number, number, string] = [Date.parse('2026-05-20T02:00:00Z'), 0, 'device'];
  const watched = {
    progress: { value: 1, at, viewing: 0 },
    imported: false,
    plays: { 0: at[0] },
    cleared: null,
  };
  const series = { type: 'tv' as const, id: 55 };
  const rows = [
    {
      format: 4,
      kind: 'title',
      title: series,
      status: { value: 'watched', at },
      addedAt: at[0],
    },
    {
      format: 4,
      kind: 'season',
      title: series,
      season: 1,
      seasonReset: null,
      episodes: { 1: watched, 2: watched, 3: watched },
    },
  ] as unknown as Parameters<typeof seal>[1][];
  const entries = await Promise.all(
    rows.map(async (row, index) => {
      const sealed = await seal(keys, row);
      return { k: sealed.k, seq: 10 + index, value: sealed.v, row };
    }),
  );
  const facts = (await LibraryFactStore.open(libraryKey, vault))!;
  await facts.commitBatch('generation-a', 12, entries, true);

  const named = {
    title: vi.fn(async () => ({
      kind: 'found' as const,
      value: {
        title: { type: 'tv' as const, id: 55, title: 'Series 55' },
        shape: {
          counts: new Map([
            [1, 3],
            [2, 5],
          ]),
          lastAired: { season: 1, episode: 3 },
        },
      },
    })),
  };
  const first = await openFinishedLibraryViewAuthority(
    request,
    vault,
    vi.fn(async () => fullAuthority()),
    named,
    vi.fn(),
  );
  for (const kind of roots) await first!.authority.select({ kind });
  await first!.authority.query({ kind: 'library.metadata', titles: [series] });
  await first!.authority.close?.();

  const openFull = vi.fn(async () => fullAuthority());
  const reopened = await openFinishedLibraryViewAuthority(request, vault, openFull, named, vi.fn());
  expect(reopened?.views).toBe('saved');
  for (const kind of roots) await reopened!.authority.select({ kind });
  await expect(reopened!.authority.select({ kind: 'continue' })).resolves.toMatchObject({
    items: [],
    caughtUp: [series],
  });

  const changed = vi.fn();
  reopened!.authority.listen?.(changed);
  await reopened!.authority.observe({
    kind: 'airing',
    today: '2026-11-01',
    series: [
      { title: series, episodes: [{ season: 2, episode: 1, date: '2026-10-25' }], ended: false },
    ],
  });
  await waitFor(() =>
    expect(changed).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'changed',
        affected: expect.arrayContaining([{ kind: 'continue' }]),
      }),
    ),
  );
  await expect(reopened!.authority.select({ kind: 'continue' })).resolves.toMatchObject({
    items: [expect.objectContaining({ title: series, episode: { season: 2, episode: 1 } })],
  });
  expect(openFull).not.toHaveBeenCalled();
  await reopened!.authority.close?.();

  // Reconnect replays airing observations before binding `continue`: Continue must still project those dates.
  const reconnectedOpenFull = vi.fn(async () => fullAuthority());
  const reconnected = await openFinishedLibraryViewAuthority(
    request,
    vault,
    reconnectedOpenFull,
    named,
    vi.fn(),
  );
  expect(reconnected?.views).toBe('saved');
  await reconnected!.authority.observe({
    kind: 'airing',
    today: '2026-11-01',
    series: [
      { title: series, episodes: [{ season: 2, episode: 1, date: '2026-10-25' }], ended: false },
    ],
  });
  await expect(reconnected!.authority.select({ kind: 'continue' })).resolves.toMatchObject({
    items: [expect.objectContaining({ title: series, episode: { season: 2, episode: 1 } })],
  });
  expect(reconnectedOpenFull).not.toHaveBeenCalled();
  await reconnected!.authority.close?.();
});

it('re-projects Continue when a flagged-only series learns its layout without being in needsShapes', async () => {
  await ensureSyncPolicy();
  const vault = new FactVault();
  const keys = await deriveKeys(raw);
  const at: [number, number, string] = [Date.parse('2026-05-20T02:00:00Z'), 0, 'device'];
  const watched = {
    progress: { value: 1, at, viewing: 0 },
    imported: false,
    plays: {},
    cleared: null,
  };
  const series = { type: 'tv' as const, id: 211288 };
  const rows = [
    {
      format: 4,
      kind: 'title',
      title: series,
      status: { value: 'watched', at },
      addedAt: at[0],
    },
    {
      format: 4,
      kind: 'season',
      title: series,
      season: 3,
      seasonReset: null,
      episodes: { 22: watched },
    },
  ] as unknown as Parameters<typeof seal>[1][];
  const entries = await Promise.all(
    rows.map(async (row, index) => {
      const sealed = await seal(keys, row);
      return { k: sealed.k, seq: 10 + index, value: sealed.v, row };
    }),
  );
  const facts = (await LibraryFactStore.open(libraryKey, vault))!;
  await facts.commitBatch('generation-a', 12, entries, true);

  const named = {
    title: vi.fn(async () => ({
      kind: 'found' as const,
      value: {
        title: { type: 'tv' as const, id: 211288, title: 'Tracker' },
        shape: {
          counts: new Map([
            [3, 22],
            [4, 7],
          ]),
          lastAired: { season: 4, episode: 4 },
        },
      },
    })),
  };
  const openFull = vi.fn(async () => fullAuthority());
  const opened = await openFinishedLibraryViewAuthority(request, vault, openFull, named, vi.fn());
  const changed = vi.fn();
  opened!.authority.listen?.(changed);

  // Loading `continue` without `recommendations` omits flagged-only series from `needsShapes` and `records`.
  await expect(opened!.authority.select({ kind: 'continue' })).resolves.toMatchObject({
    items: [],
    needsShapes: [],
  });

  await opened!.authority.query({ kind: 'library.metadata', titles: [series] });
  expect(changed).toHaveBeenCalledWith({ kind: 'changed', affected: [{ kind: 'continue' }] });
  await expect(opened!.authority.select({ kind: 'continue' })).resolves.toMatchObject({
    items: [expect.objectContaining({ title: series, episode: { season: 4, episode: 1 } })],
  });
  expect(openFull).not.toHaveBeenCalled();
  await opened!.authority.close?.();
});

it('names the device a Continue item was watched on, as the full log does', async () => {
  await ensureSyncPolicy();
  const vault = new FactVault();
  await seriesFacts(vault, 600);
  // The device `seriesFacts` stamps its episodes with.
  const devices = {
    kind: 'set',
    schema: 2,
    name: 'devices',
    values: { 'device.name': { value: { string: 'Living Room' }, at: [1_000, 0, 'device'] } },
  } as unknown as Parameters<typeof seal>[1];
  const sealed = await seal(await deriveKeys(raw), devices);
  const facts = (await LibraryFactStore.open(libraryKey, vault))!;
  await facts.commitBatch(
    'generation-a',
    13,
    [{ k: sealed.k, seq: 13, value: sealed.v, row: devices }],
    true,
  );
  const named = {
    title: vi.fn(async () => ({
      kind: 'found' as const,
      value: {
        title: { type: 'tv' as const, id: 55, title: 'Fifty-five' },
        shape: { counts: new Map([[1, 3]]) },
      },
    })),
  };
  const opened = await openFinishedLibraryViewAuthority(
    request,
    vault,
    vi.fn(async () => fullAuthority()),
    named,
    vi.fn(),
  );
  await opened!.authority.select({ kind: 'continue' });
  await opened!.authority.query({ kind: 'library.metadata', titles: [{ type: 'tv', id: 55 }] });
  await expect(opened!.authority.select({ kind: 'continue' })).resolves.toMatchObject({
    items: [{ title: { type: 'tv', id: 55 }, device: 'Living Room' }],
  });
  await opened!.authority.close?.();
});

/** Every root view a LibraryModel selects (`libraryModel.svelte.ts`). */
const roots = ['overview', 'continue', 'settings', 'runtime', 'devices'] as const;

it('does not save false assistant flags and promotes Settings for live grant/read rows', async () => {
  const vault = new FactVault();
  const keys = await deriveKeys(raw);
  const stamp: [number, number, string] = [10, 0, '0123456789abcdef'];
  const prefs: SettingsRow = {
    kind: 'set',
    schema: 2,
    name: 'prefs',
    values: { 'den.hideAnime': { value: { bool: true }, at: stamp } },
  };
  const grants: SettingsRow = {
    kind: 'set',
    schema: 2,
    name: 'assistant-grants',
    values: {
      '0123456789abcdef0123456789abcdef': {
        value: {
          string: JSON.stringify({
            v: 1,
            client: 'Claude',
            createdAt: Date.now() - 1_000,
            expiresAt: Date.now() + 86_400_000,
            revokedAt: null,
            cap: 100,
            ops: ['seen'],
            pk: 'a'.repeat(43),
          }),
        },
        at: stamp,
      },
    },
  };
  const reads: SettingsRow = {
    kind: 'set',
    schema: 2,
    name: 'assistant-read',
    values: {
      fedcba9876543210fedcba9876543210: {
        value: {
          string: JSON.stringify({
            v: 1,
            client: 'ChatGPT',
            createdAt: Date.now() - 1_000,
            expiresAt: Date.now() + 86_400_000,
            revokedAt: null,
            key: 'b'.repeat(43),
          }),
        },
        at: stamp,
      },
    },
  };
  const entries = await Promise.all(
    [prefs, grants, reads].map(async (row, index) => {
      const encrypted = await seal(keys, row);
      return { k: encrypted.k, seq: index + 1, value: encrypted.v, row };
    }),
  );
  const facts = (await LibraryFactStore.open(libraryKey, vault))!;
  await facts.commitBatch('generation-assistant', 3, entries, true);
  const full = fullAuthority();
  vi.spyOn(full, 'select').mockImplementation(async (selection) => {
    if (selection.kind === 'settings')
      return {
        kind: 'settings',
        preferences: { hideAnime: true },
        assistant: { read: true, write: true },
      } as never;
    throw new Error(`unexpected ${selection.kind}`);
  });
  const openFull = vi.fn(async () => full);
  const opened = await openFinishedLibraryViewAuthority(request, vault, openFull, content, vi.fn());
  // The background writer keeps the assistant-independent Home pieces, but must not turn the live rows into a
  // durable disabled Settings answer before Settings asks.
  await expect(opened!.authority.select({ kind: 'overview' })).resolves.toMatchObject({
    kind: 'overview',
    watchlist: [],
  });
  expect(openFull).not.toHaveBeenCalled();
  await waitFor(() =>
    expect(readFinishedLibraryViews(libraryKey, vault, ['watchlist'])).resolves.toMatchObject({
      pieces: { watchlist: { titles: [] } },
    }),
  );
  await expect(readFinishedLibraryViews(libraryKey, vault, ['settings'])).resolves.toBeNull();
  await expect(opened!.authority.select({ kind: 'settings' })).resolves.toMatchObject({
    preferences: { hideAnime: true },
    assistant: { read: true, write: true },
  });
  expect(openFull).toHaveBeenCalledOnce();
  await opened!.authority.close?.();

  // A later visit must still use the partial Home cache without treating its absent Settings as disabled flags.
  openFull.mockClear();
  const returning = await openFinishedLibraryViewAuthority(
    request,
    vault,
    openFull,
    content,
    vi.fn(),
  );
  await expect(returning!.authority.select({ kind: 'overview' })).resolves.toMatchObject({
    kind: 'overview',
    watchlist: [],
  });
  expect(openFull).not.toHaveBeenCalled();
  await expect(returning!.authority.select({ kind: 'settings' })).resolves.toMatchObject({
    assistant: { read: true, write: true },
  });
  expect(openFull).toHaveBeenCalledOnce();
  await returning!.authority.close?.();
});

it('keeps the views a facts visit read, once Continue has its layouts, and the next visit draws them without den-core', async () => {
  await ensureSyncPolicy();
  const vault = new FactVault();
  await seriesFacts(vault);
  const series = { type: 'tv' as const, id: 55 };
  const named = {
    title: vi.fn(async () => ({
      kind: 'found' as const,
      value: {
        title: { type: 'tv' as const, id: 55, title: 'Fifty-five' },
        shape: { counts: new Map([[1, 3]]) },
      },
    })),
  };
  const first = await openFinishedLibraryViewAuthority(
    request,
    vault,
    vi.fn(async () => fullAuthority()),
    named,
    vi.fn(),
  );
  for (const kind of roots) await first!.authority.select({ kind });
  // Continue still lacks the series' layout: nothing is kept that the next visit would draw differently.
  await new Promise((resolve) => setTimeout(resolve, 300));
  await expect(readFinishedLibraryViews(libraryKey, vault, [])).resolves.toBeNull();
  await first!.authority.query({ kind: 'library.metadata', titles: [series] });
  const drawn = await first!.authority.select({ kind: 'continue' });
  expect(drawn).toMatchObject({ items: [{ title: series }], needsShapes: [] });
  await waitFor(() =>
    expect(readFinishedLibraryViews(libraryKey, vault, ['continue'])).resolves.toMatchObject({
      pieces: { continue: { view: drawn } },
    }),
  );
  await first!.authority.close?.();

  const project = vi.spyOn(ContinueProjector.prototype, 'project');
  try {
    const openFull = vi.fn(async () => fullAuthority());
    const second = await openFinishedLibraryViewAuthority(request, vault, openFull, named, vi.fn());
    await expect(second!.authority.select({ kind: 'continue' })).resolves.toEqual(drawn);
    for (const kind of roots) await second!.authority.select({ kind });
    // The kept layout matches the series' shape: still drawn without the log.
    await second!.authority.query({ kind: 'library.metadata', titles: [series] });
    expect(project).not.toHaveBeenCalled();
    expect(openFull).not.toHaveBeenCalled();
    await second!.authority.close?.();
  } finally {
    project.mockRestore();
  }
});

it('keeps a series offered by its next episode in Continue when another device writes while the page is open', async () => {
  await ensureSyncPolicy();
  const vault = new FactVault();
  const keys = await deriveKeys(raw);
  const series = { type: 'tv' as const, id: 62097 };
  const yesterday: [number, number, string] = [Date.now() - 86_400_000, 0, 'tv'];
  const watched = {
    progress: { value: 1, at: yesterday, viewing: 0 },
    imported: false,
    plays: { 0: yesterday[0] },
    cleared: null,
  };
  const season = (number: number, episodes: Record<number, unknown>) => ({
    format: 4,
    kind: 'season',
    title: series,
    season: number,
    seasonReset: null,
    episodes,
  });
  // S1E10, S2E1 and S2E2 watched: Continue offers S2E3, which needs the series' layout.
  const rows = [
    {
      format: 4,
      kind: 'title',
      title: series,
      status: { value: 'inProgress', at: yesterday },
      addedAt: yesterday[0],
    },
    season(1, { 10: watched }),
    season(2, { 1: watched, 2: watched }),
  ] as unknown as Parameters<typeof seal>[1][];
  const entries = await Promise.all(
    rows.map(async (row, index) => {
      const sealed = await seal(keys, row);
      return { k: sealed.k, seq: 10 + index, value: sealed.v, row };
    }),
  );
  const facts = (await LibraryFactStore.open(libraryKey, vault))!;
  await facts.commitBatch('generation-a', 12, entries, true);
  const named = {
    title: vi.fn(async () => ({
      kind: 'found' as const,
      value: {
        title: { ...series, title: 'Jordskott' },
        shape: {
          counts: new Map([
            [1, 10],
            [2, 6],
          ]),
        },
      },
    })),
  };
  const next = { season: 2, episode: 3 };

  // A first visit learns the layout and keeps views drawn with it.
  const first = await openFinishedLibraryViewAuthority(
    request,
    vault,
    vi.fn(async () => fullAuthority()),
    named,
    vi.fn(),
  );
  for (const kind of roots) await first!.authority.select({ kind });
  await first!.authority.query({ kind: 'library.metadata', titles: [series] });
  await expect(first!.authority.select({ kind: 'continue' })).resolves.toMatchObject({
    items: [{ title: series, episode: next }],
  });
  await waitFor(() =>
    expect(readFinishedLibraryViews(libraryKey, vault, ['continue'])).resolves.toMatchObject({
      pieces: { continue: { view: { items: [{ title: series }] } } },
    }),
  );
  await first!.authority.close?.();

  // The TV rewatches S2E1 to the end: Continue moves on to S2E2, which again needs the layout.
  const rewatch = season(2, {
    1: {
      progress: { value: 1, at: [Date.now(), 0, 'tv'], viewing: 1 },
      imported: false,
      plays: { 0: yesterday[0], 1: Date.now() },
      cleared: null,
    },
    2: watched,
  }) as unknown as Parameters<typeof seal>[1];
  const written = await seal(keys, rewatch);
  expect(written.k).toBe(entries[2]!.k);
  let served = false;
  const fetchImpl = vi.fn<typeof fetch>(async () => {
    const page = served
      ? { generation: 'generation-a', head: 13, more: false, entries: [] }
      : {
          generation: 'generation-a',
          head: 13,
          more: false,
          entries: [{ k: written.k, seq: 13, v: written.v }],
        };
    served = true;
    return new Response(JSON.stringify(page), { status: 200 });
  });

  // The next visit draws the kept views, names the row (its layout matches what was kept), then pulls the TV's write.
  const openFull = vi.fn(async () => fullAuthority());
  const second = await openFinishedLibraryViewAuthority(request, vault, openFull, named, fetchImpl);
  for (const kind of roots) await second!.authority.select({ kind });
  await second!.authority.query({ kind: 'library.metadata', titles: [series] });
  const changed = vi.fn();
  second!.authority.listen?.(changed);
  await second!.authority.observe({
    kind: 'lifecycle',
    visible: true,
    online: true,
    playbackActive: false,
  });
  await waitFor(() =>
    expect(changed).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'changed',
        affected: expect.arrayContaining([{ kind: 'continue' }]),
      }),
    ),
  );
  // The page already holds this series' name and layout, so it does not ask again: the authority must keep them.
  await expect(second!.authority.select({ kind: 'continue' })).resolves.toMatchObject({
    items: [{ title: series, episode: { season: 2, episode: 2 } }],
    needsShapes: [],
  });
  expect(openFull).not.toHaveBeenCalled();
  await second!.authority.close?.();
});

it('keeps no views while the history is still read, and keeps them once it is whole', async () => {
  await ensureSyncPolicy();
  const vault = new FactVault();
  const edge = changesEdge(await settledLongAgo(1_100), 'generation-kept-after-fill');
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const before = new URL(String(input), 'https://den.test').searchParams.get('before');
    if (before !== null && Number(before) < Number.MAX_SAFE_INTEGER) await released;
    return edge.fetchImpl(input, init);
  });
  const opened = await openFinishedLibraryViewAuthority(
    request,
    vault,
    vi.fn(async () => fullAuthority()),
    content,
    fetchImpl,
  );
  for (const kind of roots) await opened!.authority.select({ kind });
  await new Promise((resolve) => setTimeout(resolve, 300));
  await expect(readFinishedLibraryViews(libraryKey, vault, [])).resolves.toBeNull();
  release();
  await waitFor(() =>
    expect(readFinishedLibraryViews(libraryKey, vault, ['watchlist'])).resolves.toMatchObject({
      identity: { generation: 'generation-kept-after-fill', head: 1_101 },
      pieces: { watchlist: { titles: expect.arrayContaining([{ type: 'movie', id: 1 }]) } },
    }),
  );
  await opened!.authority.close?.();
});

it('catches kept views up from facts when den-edge moved on, and keeps the new ones', async () => {
  await ensureSyncPolicy();
  const vault = new FactVault();
  const keys = await deriveKeys(raw);
  const old = factTitle('watchlist', 10);
  const before = await seal(keys, old);
  const after = await seal(keys, factTitle('watched', 20));
  const facts = (await LibraryFactStore.open(libraryKey, vault))!;
  await facts.commitBatch(
    'generation-a',
    12,
    [{ k: before.k, seq: 12, value: before.v, row: old }],
    true,
  );
  const first = await openFinishedLibraryViewAuthority(
    request,
    vault,
    vi.fn(async () => fullAuthority()),
    content,
    vi.fn(),
  );
  for (const kind of roots) await first!.authority.select({ kind });
  await first!.authority.close?.();
  await expect(readFinishedLibraryViews(libraryKey, vault, [])).resolves.toMatchObject({
    identity: { head: 12 },
  });

  const fetchImpl = vi.fn<typeof fetch>().mockImplementation(
    async () =>
      new Response(
        JSON.stringify({
          generation: 'generation-a',
          head: 13,
          more: false,
          entries: [{ k: after.k, seq: 13, v: after.v }],
        }),
        { status: 200 },
      ),
  );
  const project = vi.spyOn(ContinueProjector.prototype, 'project');
  try {
    const openFull = vi.fn(async () => fullAuthority());
    const second = await openFinishedLibraryViewAuthority(
      request,
      vault,
      openFull,
      content,
      fetchImpl,
    );
    for (const kind of roots) await second!.authority.select({ kind });
    await expect(second!.authority.select({ kind: 'overview' })).resolves.toMatchObject({
      watchlist: [{ type: 'movie', id: 77 }],
    });
    // Drawn from the kept views: den-core has not projected Continue.
    expect(project).not.toHaveBeenCalled();
    const changed = vi.fn();
    second!.authority.listen?.(changed);
    await second!.authority.observe({
      kind: 'lifecycle',
      visible: true,
      online: true,
      playbackActive: false,
    });
    await waitFor(() =>
      expect(changed).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'changed',
          affected: expect.arrayContaining([{ kind: 'continue' }, { kind: 'overview' }]),
        }),
      ),
    );
    expect(project).toHaveBeenCalled();
    await expect(second!.authority.select({ kind: 'overview' })).resolves.toMatchObject({
      watchlist: [],
      watched: [{ type: 'movie', id: 77 }],
    });
    await waitFor(() =>
      expect(readFinishedLibraryViews(libraryKey, vault, ['watchlist'])).resolves.toMatchObject({
        identity: { head: 13 },
        pieces: { watchlist: { titles: [] } },
      }),
    );
    expect(openFull).not.toHaveBeenCalled();
    await second!.authority.close?.();
  } finally {
    project.mockRestore();
  }
});

it('draws kept views before catching up when facts committed past them on the previous visit', async () => {
  await ensureSyncPolicy();
  const vault = new FactVault();
  const keys = await deriveKeys(raw);
  const old = factTitle('watchlist', 10);
  const before = await seal(keys, old);
  const changed = factTitle('watched', 20);
  const after = await seal(keys, changed);
  const facts = (await LibraryFactStore.open(libraryKey, vault))!;
  await facts.commitBatch(
    'generation-a',
    12,
    [{ k: before.k, seq: 12, value: before.v, row: old }],
    true,
  );
  const first = await openFinishedLibraryViewAuthority(
    request,
    vault,
    vi.fn(async () => fullAuthority()),
    content,
    vi.fn(),
  );
  for (const kind of roots) await first!.authority.select({ kind });
  await first!.authority.close?.();
  await expect(readFinishedLibraryViews(libraryKey, vault, [])).resolves.toMatchObject({
    identity: { head: 12 },
  });

  // The previous Worker received and committed the remote write, then was killed before its delayed view writer
  // published. This was the physical-TV restart case: the exact fact revision is newer, but the old view and its
  // authority marker are still an atomic, usable base.
  await facts.commitBatch(
    'generation-a',
    13,
    [{ k: after.k, seq: 13, value: after.v, row: changed }],
    true,
  );
  const fetchImpl = vi.fn<typeof fetch>(
    async () =>
      new Response(
        JSON.stringify({
          generation: 'generation-a',
          head: 13,
          more: false,
          entries: [{ k: after.k, seq: 13, v: after.v }],
        }),
        { status: 200 },
      ),
  );
  const project = vi.spyOn(ContinueProjector.prototype, 'project');
  try {
    const openFull = vi.fn(async () => fullAuthority());
    const reopened = await openFinishedLibraryViewAuthority(
      request,
      vault,
      openFull,
      content,
      fetchImpl,
    );
    expect(reopened?.views).toBe('saved');
    for (const kind of roots) await reopened!.authority.select({ kind });
    await expect(reopened!.authority.select({ kind: 'overview' })).resolves.toMatchObject({
      watchlist: [{ type: 'movie', id: 77 }],
    });
    expect(project).not.toHaveBeenCalled();

    const events = vi.fn();
    reopened!.authority.listen?.(events);
    await reopened!.authority.observe({
      kind: 'lifecycle',
      visible: true,
      online: true,
      playbackActive: false,
    });
    await waitFor(() =>
      expect(events).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'changed',
          affected: expect.arrayContaining([{ kind: 'continue' }, { kind: 'overview' }]),
        }),
      ),
    );
    await expect(reopened!.authority.select({ kind: 'overview' })).resolves.toMatchObject({
      watchlist: [],
      watched: [{ type: 'movie', id: 77 }],
    });
    expect(openFull).not.toHaveBeenCalled();
    await reopened!.authority.close?.();
  } finally {
    project.mockRestore();
  }
});

it('hands a library more than a page behind its kept views to the whole log', async () => {
  await ensureSyncPolicy();
  const vault = new FactVault();
  const keys = await deriveKeys(raw);
  const kept = factTitle('watchlist', 10);
  const before = await seal(keys, kept);
  const facts = (await LibraryFactStore.open(libraryKey, vault))!;
  await facts.commitBatch(
    'generation-a',
    1,
    [{ k: before.k, seq: 1, value: before.v, row: kept }],
    true,
  );
  const first = await openFinishedLibraryViewAuthority(
    request,
    vault,
    vi.fn(async () => fullAuthority()),
    content,
    vi.fn(),
  );
  for (const kind of roots) await first!.authority.select({ kind });
  await first!.authority.close?.();

  // A move wrote the library's rows through another authority: den-edge is thousands of rows past the kept views.
  const moved = await seal(keys, factTitle('watched', 20));
  const fetchImpl = vi.fn<typeof fetch>(
    async () =>
      new Response(
        JSON.stringify({
          generation: 'generation-a',
          head: 6_133,
          more: true,
          entries: [{ k: moved.k, seq: 2, v: moved.v }],
        }),
        { status: 200 },
      ),
  );
  const openFull = vi.fn(async () => fullAuthority());
  const commitBatch = vi.spyOn(LibraryFactStore.prototype, 'commitBatch');
  try {
    const reopened = await openFinishedLibraryViewAuthority(
      request,
      vault,
      openFull,
      content,
      fetchImpl,
    );
    expect(reopened?.views).toBe('saved');
    await reopened!.authority.observe({
      kind: 'lifecycle',
      visible: true,
      online: true,
      playbackActive: false,
    });
    await waitFor(() => expect(openFull).toHaveBeenCalledOnce());
    // One page was asked for, and none of it was read into the facts here.
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(commitBatch).not.toHaveBeenCalled();
    await reopened!.authority.close?.();
  } finally {
    commitBatch.mockRestore();
  }
});

it('reads Continue again from facts at the same head when the kept one is past its reconsider time', async () => {
  await ensureSyncPolicy();
  const vault = new FactVault();
  const value = await cached(vault);
  value.identity.reconsiderAt = Date.now() - 1;
  await writeFinishedLibraryViews(libraryKey, vault, value);
  const keys = await deriveKeys(raw);
  const row = factTitle('watchlist', 10);
  const encrypted = await seal(keys, row);
  await (await LibraryFactStore.open(libraryKey, vault))!.commitBatch(
    'generation-a',
    12,
    [{ k: encrypted.k, seq: 12, value: encrypted.v, row }],
    true,
  );
  const openFull = vi.fn(async () => fullAuthority());
  const opened = await openFinishedLibraryViewAuthority(request, vault, openFull, content, vi.fn());
  await expect(opened!.authority.select({ kind: 'continue' })).resolves.toEqual({
    kind: 'continue',
    items: [],
    needsShapes: [],
    caughtUp: [],
    dismissed: [],
  });
  expect(openFull).not.toHaveBeenCalled();
  await opened!.authority.close?.();
});

it('tells the log the shapes it was given when a write opens it', async () => {
  await ensureSyncPolicy();
  const vault = new FactVault();
  await seriesFacts(vault);
  const full = fullAuthority();
  const observe = vi.spyOn(full, 'observe');
  const openFull = vi.fn(async () => full);
  const opened = await openFinishedLibraryViewAuthority(request, vault, openFull, content, vi.fn());

  await opened!.authority.observe(seriesShape);
  await opened!.authority.command(
    { kind: 'watchlist.add', title: { type: 'movie', id: 9 } },
    'operation',
  );
  expect(openFull).toHaveBeenCalledOnce();
  expect(observe).toHaveBeenCalledWith(seriesShape);
});

it.each([
  ['not yet due, publishes nothing without opening the log', 60_000, 0],
  ['due, opens the log to decide', -1, 1],
])('an assistant publication %s', async (_, dueIn, opens) => {
  const vault = new MemoryVault();
  await cached(vault);
  await writeEncryptedLibraryValue(libraryKey, vault, 'assistant.records.v1', {
    revoked: [],
    applied: {},
    renewedAt: 0,
    dropped: [],
    publication: { key: 'built-from', dueAt: Date.now() + dueIn, sent: {}, layouts: {} },
  });
  const full = fullAuthority();
  vi.spyOn(full, 'task').mockResolvedValue({
    result: { kind: 'assistant.publish', published: 0 },
    affected: [],
  });
  const openFull = vi.fn(async () => full);
  const opened = await openFinishedLibraryViewAuthority(request, vault, openFull, content, vi.fn());

  await expect(
    opened!.authority.task({ kind: 'assistant.publish' }, 'publish'),
  ).resolves.toMatchObject({ result: { kind: 'assistant.publish', published: 0 } });
  expect(openFull).toHaveBeenCalledTimes(opens);
});

it('answers a drain that found nothing from the drop-box row, without opening the log', async () => {
  await ensureSyncPolicy();
  const vault = new FactVault();
  await seriesFacts(vault);
  const openFull = vi.fn(async () => fullAuthority());
  const opened = await openFinishedLibraryViewAuthority(request, vault, openFull, content, vi.fn());

  await expect(
    opened!.authority.task({ kind: 'assistant.apply', messages: [] }, 'drain'),
  ).resolves.toEqual({
    result: { kind: 'assistant.apply', results: [], ack: null, dropbox: null },
    affected: [],
  });
  expect(openFull).not.toHaveBeenCalled();
});

it('promotes an assistant renewal so live grant rows are renewed by the document authority', async () => {
  const vault = new MemoryVault();
  await cached(vault);
  const full = fullAuthority();
  vi.spyOn(full, 'task').mockResolvedValue({
    result: { kind: 'assistant.renew', renewed: 2 },
    affected: [],
  });
  const openFull = vi.fn(async () => full);
  const opened = await openFinishedLibraryViewAuthority(request, vault, openFull, content, vi.fn());

  await expect(
    opened!.authority.task(
      {
        kind: 'assistant.renew',
        grants: ['0123456789abcdef0123456789abcdef', 'fedcba9876543210fedcba9876543210'],
      },
      'renew',
    ),
  ).resolves.toEqual({
    result: { kind: 'assistant.renew', renewed: 2 },
    affected: [],
  });
  expect(openFull).toHaveBeenCalledOnce();
});

it('promotes an unsupported view to the authoritative document path', async () => {
  const vault = new MemoryVault();
  await cached(vault);
  const openFull = vi.fn(async () => fullAuthority());
  const opened = await openFinishedLibraryViewAuthority(request, vault, openFull, content, vi.fn());
  await expect(opened!.authority.select({ kind: 'history' })).resolves.toEqual({
    kind: 'history',
    revision: 'history-test',
    filter: {},
    total: 0,
    facets: { all: 0, movie: 0, tv: 0, years: [] },
    items: [],
  });
  expect(openFull).toHaveBeenCalledOnce();
});

it('names cached shelves through content without opening library documents', async () => {
  const vault = new MemoryVault();
  await cached(vault);
  const openFull = vi.fn(async () => fullAuthority());
  const named = {
    title: vi.fn(async () => ({
      kind: 'found' as const,
      value: { title: { type: 'movie' as const, id: 7, title: 'Seven' } },
    })),
  };
  const opened = await openFinishedLibraryViewAuthority(request, vault, openFull, named, vi.fn());
  await expect(
    opened!.authority.query({ kind: 'library.metadata', titles: [{ type: 'movie', id: 7 }] }),
  ).resolves.toMatchObject({
    kind: 'library.metadata',
    titles: [{ type: 'movie', id: 7, title: 'Seven' }],
    shapes: [],
  });
  expect(openFull).not.toHaveBeenCalled();
});

it('promotes when uncached metadata needs credentials from the document authority', async () => {
  const vault = new MemoryVault();
  await cached(vault);
  const openFull = vi.fn(async () => fullAuthority());
  const unavailable = { title: vi.fn(async () => ({ kind: 'not-configured' as const })) };
  const opened = await openFinishedLibraryViewAuthority(
    request,
    vault,
    openFull,
    unavailable,
    vi.fn(),
  );
  await expect(
    opened!.authority.query({ kind: 'library.metadata', titles: [{ type: 'movie', id: 7 }] }),
  ).resolves.toMatchObject({
    kind: 'library.metadata',
    retryable: [{ type: 'movie', id: 7 }],
  });
  await waitFor(() => expect(openFull).toHaveBeenCalledOnce());
});

it('keeps retained presentation hints without opening library documents', async () => {
  const vault = new MemoryVault();
  await cached(vault);
  const openFull = vi.fn(async () => fullAuthority());
  const opened = await openFinishedLibraryViewAuthority(request, vault, openFull, content, vi.fn());
  await expect(
    opened!.authority.command(
      { kind: 'retained.home-continue.set', present: true },
      'continue-hint',
    ),
  ).resolves.toEqual({ outcome: 'applied', delivery: 'local', affected: [] });
  await expect(opened!.authority.query({ kind: 'retained.home-continue.get' })).resolves.toEqual({
    kind: 'retained.home-continue',
    present: true,
  });
  await writeEncryptedLibraryValue(libraryKey, vault, RETAINED_PREFERENCE_SEED, {});
  await expect(
    opened!.authority.command({ kind: 'preferences.seed', household: {} }, 'preference-seed'),
  ).resolves.toEqual({ outcome: 'unchanged', delivery: 'synced', affected: [] });
  expect(openFull).not.toHaveBeenCalled();
});

it('decides a first open’s preference seed from its settings facts, opening the log only to write one', async () => {
  await ensureSyncPolicy();
  const vault = new FactVault();
  const edge = changesEdge(await settledLongAgo(10), 'generation-seed');
  const openFull = vi.fn(async () => fullAuthority());
  const opened = await openFinishedLibraryViewAuthority(
    request,
    vault,
    openFull,
    content,
    edge.fetchImpl,
  );
  // The profile has decided the one preference the household holds: nothing to write, and nothing kept said so.
  const decided = { 'den.hideAnime': { value: { bool: false }, at: [1, 0, 'household'] } };
  await expect(
    opened!.authority.command({ kind: 'preferences.seed', household: decided }, 'seed-1'),
  ).resolves.toEqual({ outcome: 'unchanged', delivery: 'synced', affected: [] });
  expect(openFull).not.toHaveBeenCalled();
  // One it has not decided is written, by the log.
  const undecided = { 'den.hideWatched': { value: { bool: true }, at: [1, 0, 'household'] } };
  await opened!.authority.command({ kind: 'preferences.seed', household: undecided }, 'seed-2');
  expect(openFull).toHaveBeenCalledOnce();
});

it('decides a preference seed from its settings facts on an open drawn from saved views', async () => {
  await ensureSyncPolicy();
  const vault = new FactVault();
  const keys = await deriveKeys(raw);
  const title = factTitle('watchlist', 10);
  const sealed = await seal(keys, title);
  const facts = (await LibraryFactStore.open(libraryKey, vault))!;
  await facts.commitBatch(
    'generation-a',
    12,
    [{ k: sealed.k, seq: 12, value: sealed.v, row: title }],
    true,
  );
  const first = await openFinishedLibraryViewAuthority(
    request,
    vault,
    vi.fn(async () => fullAuthority()),
    content,
    vi.fn(),
  );
  for (const kind of roots) await first!.authority.select({ kind });
  await first!.authority.close?.();

  // The seed the previous page sent failed, so nothing kept says it was made.
  const openFull = vi.fn(async () => fullAuthority());
  const reopened = await openFinishedLibraryViewAuthority(
    request,
    vault,
    openFull,
    content,
    vi.fn(),
  );
  expect(reopened?.views).toBe('saved');
  await expect(
    reopened!.authority.command({ kind: 'preferences.seed', household: {} }, 'seed-1'),
  ).resolves.toEqual({ outcome: 'unchanged', delivery: 'synced', affected: [] });
  expect(openFull).not.toHaveBeenCalled();
  const undecided = { 'den.hideWatched': { value: { bool: true }, at: [1, 0, 'household'] } };
  await reopened!.authority.command({ kind: 'preferences.seed', household: undecided }, 'seed-2');
  expect(openFull).toHaveBeenCalledOnce();
  await reopened!.authority.close?.();
});

it('keeps matching TV layouts lazy and promotes a changed layout', async () => {
  const vault = new MemoryVault();
  const value = await cached(vault);
  const oldShape = {
    title: { type: 'tv' as const, id: 8 },
    seasons: [{ season: 1, episodes: 10 }],
  };
  value.pieces.continue!.layouts['tv:8'] = libraryMetadataShapeDigest(oldShape);
  await writeFinishedLibraryViews(libraryKey, vault, value);
  const openFull = vi.fn(async () => fullAuthority());
  const layouts = {
    title: vi
      .fn()
      .mockResolvedValueOnce({
        kind: 'found',
        value: {
          title: { type: 'tv', id: 8, title: 'Eight' },
          shape: { counts: new Map([[1, 10]]) },
        },
      })
      .mockResolvedValueOnce({
        kind: 'found',
        value: {
          title: { type: 'tv', id: 8, title: 'Eight' },
          shape: { counts: new Map([[1, 11]]) },
        },
      }),
  };
  const opened = await openFinishedLibraryViewAuthority(request, vault, openFull, layouts, vi.fn());
  const query = { kind: 'library.metadata' as const, titles: [{ type: 'tv' as const, id: 8 }] };
  await opened!.authority.query(query);
  expect(openFull).not.toHaveBeenCalled();
  await opened!.authority.query(query);
  await waitFor(() => expect(openFull).toHaveBeenCalledOnce());
});

it('keeps the cache on an unchanged head and promotes when reconciliation finds a change', async () => {
  vi.useFakeTimers();
  try {
    const vault = new MemoryVault();
    const value = await cached(vault);
    const openFull = vi.fn(async () => fullAuthority());
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ generation: value.identity.generation, head: 12, entries: [] }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            generation: value.identity.generation,
            head: 13,
            entries: [{ k: 'changed' }],
          }),
          { status: 200 },
        ),
      );
    const opened = await openFinishedLibraryViewAuthority(
      request,
      vault,
      openFull,
      content,
      fetchImpl,
    );
    await opened!.authority.observe({
      kind: 'lifecycle',
      visible: true,
      online: true,
      playbackActive: false,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(openFull).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(openFull).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it('returns from reconnecting to ready after an unchanged reconciliation succeeds', async () => {
  vi.useFakeTimers();
  try {
    const vault = new MemoryVault();
    const value = await cached(vault);
    const openFull = vi.fn(async () => fullAuthority());
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ generation: value.identity.generation, head: 12, entries: [] }),
          { status: 200 },
        ),
      );
    const opened = await openFinishedLibraryViewAuthority(
      request,
      vault,
      openFull,
      content,
      fetchImpl,
    );
    const events: unknown[] = [];
    opened!.authority.listen?.((event) => events.push(event));
    await opened!.authority.observe({
      kind: 'lifecycle',
      visible: true,
      online: true,
      playbackActive: false,
    });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(events).toEqual([
      { kind: 'status', status: { kind: 'reconnecting' } },
      { kind: 'status', status: { kind: 'ready' } },
    ]);
    expect(openFull).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it('does not promote a changed reconciliation after the cached authority closes', async () => {
  vi.useFakeTimers();
  try {
    const vault = new MemoryVault();
    const value = await cached(vault);
    let answer!: (response: Response) => void;
    const fetchImpl = vi.fn<typeof fetch>(
      () => new Promise<Response>((resolve) => (answer = resolve)),
    );
    const openFull = vi.fn(async () => fullAuthority());
    const opened = await openFinishedLibraryViewAuthority(
      request,
      vault,
      openFull,
      content,
      fetchImpl,
    );
    await opened!.authority.observe({
      kind: 'lifecycle',
      visible: true,
      online: true,
      playbackActive: false,
    });
    await vi.advanceTimersByTimeAsync(0);
    await opened!.authority.close?.();
    answer(
      new Response(
        JSON.stringify({ generation: value.identity.generation, head: 13, entries: [{}] }),
        { status: 200 },
      ),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(openFull).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it('misses before reading views when durable pending work exists', async () => {
  const vault = new MemoryVault();
  const value = await cached(vault);
  await vault.put(`${value.identity.libraryId}:runtime:pending:one`, Uint8Array.of(1));
  await expect(
    openFinishedLibraryViewAuthority(request, vault, async () => fullAuthority(), content, vi.fn()),
  ).resolves.toBeNull();
});

it('keeps unrelated capabilities lazy and promotes Continue after its reconsideration time', async () => {
  const vault = new MemoryVault();
  const value = await cached(vault);
  value.identity.reconsiderAt = Date.now() - 1;
  await writeFinishedLibraryViews(libraryKey, vault, value);
  const openFull = vi.fn(async () => fullAuthority());
  const opened = await openFinishedLibraryViewAuthority(request, vault, openFull, content, vi.fn());
  expect(opened).not.toBeNull();
  await expect(opened!.authority.select({ kind: 'settings' })).resolves.toEqual(
    value.pieces.settings,
  );
  expect(openFull).not.toHaveBeenCalled();
  await expect(opened!.authority.select({ kind: 'continue' })).resolves.toEqual({
    kind: 'continue',
    items: [],
    needsShapes: [],
  });
  expect(openFull).toHaveBeenCalledOnce();
});

it('promotes an open cached Continue authority when its reconsideration deadline arrives', async () => {
  vi.useFakeTimers();
  try {
    const vault = new MemoryVault();
    const value = await cached(vault);
    value.identity.reconsiderAt = Date.now() + 1_000;
    await writeFinishedLibraryViews(libraryKey, vault, value);
    const openFull = vi.fn(async () => fullAuthority());
    const opened = await openFinishedLibraryViewAuthority(
      request,
      vault,
      openFull,
      content,
      vi.fn(),
    );
    await opened!.authority.select({ kind: 'continue' });
    expect(openFull).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(999);
    expect(openFull).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(openFull).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it('misses after a policy or recommendation version changes', async () => {
  const vault = new MemoryVault();
  const value = await cached(vault);
  value.identity.policyVersion++;
  value.identity.recommendationVersion++;
  await writeFinishedLibraryViews(libraryKey, vault, value);
  await expect(
    openFinishedLibraryViewAuthority(request, vault, async () => fullAuthority(), content, vi.fn()),
  ).resolves.toBeNull();
});

it('promotes when the remote generation changes at the same head', async () => {
  vi.useFakeTimers();
  try {
    const vault = new MemoryVault();
    const value = await cached(vault);
    const openFull = vi.fn(async () => fullAuthority());
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response(
          JSON.stringify({ generation: 'generation-b', head: value.identity.head, entries: [] }),
          { status: 200 },
        ),
      );
    const opened = await openFinishedLibraryViewAuthority(
      request,
      vault,
      openFull,
      content,
      fetchImpl,
    );
    await opened!.authority.observe({
      kind: 'lifecycle',
      visible: true,
      online: true,
      playbackActive: false,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(openFull).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it('promotes without reconciling facts from contradictory generation evidence', async () => {
  vi.useFakeTimers();
  try {
    const vault = new MemoryVault();
    const value = await cached(vault);
    const openFull = vi.fn(async () => fullAuthority());
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          generation: value.identity.generation,
          head: value.identity.head,
          entries: [],
        }),
        { status: 200, headers: { 'x-den-generation': 'contradictory-generation' } },
      ),
    );
    const opened = await openFinishedLibraryViewAuthority(
      request,
      vault,
      openFull,
      content,
      fetchImpl,
    );
    await opened!.authority.observe({
      kind: 'lifecycle',
      visible: true,
      online: true,
      playbackActive: false,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(openFull).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it('misses when the locally saved authority has advanced beyond the finished views', async () => {
  const vault = new MemoryVault();
  const value = await cached(vault);
  await writeEncryptedLibraryValue(libraryKey, vault, LIBRARY_LOCAL_AUTHORITY, {
    generation: value.identity.generation,
    head: value.identity.head + 1,
    authorityRevision: 'newer-local-authority',
    rowsVersion: value.identity.rowsVersion,
  });
  await expect(
    openFinishedLibraryViewAuthority(request, vault, async () => fullAuthority(), content, vi.fn()),
  ).resolves.toBeNull();
});
