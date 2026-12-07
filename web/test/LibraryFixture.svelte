<script lang="ts">
  // Home and the Watchlist page on a library that already holds something, with writes that land where the
  // page reads them back from. Without them, pressing Remove or Mark watched threw and the page said
  // "Couldn't save that" — so the actions a test most wants to press were the ones it could not.
  import { onMount, tick } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import Library from '../src/Library.svelte';
  import LibraryStatus from '../src/components/LibraryStatus.svelte';
  import '../src/app.css';
  import {
    blankEpisode,
    blankTitle,
    addToWatchlist,
    markEpisode,
    markWatched,
    updateProgress,
  } from '../src/lib/actions';
  import { titleKey } from '../src/lib/library';
  import type { HearthJobsSnapshot } from '../src/lib/hearthJobs';
  import type { TitleRef } from '../src/lib/libraryServiceProtocol';
  import { parseRoute, type Route } from '../src/lib/route';
  import { activeProfileSession, type ProfileSession } from '../src/lib/profileSession.svelte';
  import { persistentProfileIdentity, visitorVisitId } from '../src/lib/profileIdentity';
  import {
    visitorProfileSession,
    type VisitorProfileSession,
  } from '../src/lib/visitorProfileSession.svelte';
  import { trackerEvent } from '../src/lib/trackerEvents';
  import { setInterfaceLanguage } from '../src/lib/i18n.svelte';
  import type { LibraryLog } from '../src/lib/log';
  import { documentsOf, fixtureLog } from './fixtureLog';
  import { fixtureLibraryService } from './libraryService';
  import { fixtureContentService } from './contentService';
  import type { ContentServiceClientPort } from '../src/lib/contentServiceClient';
  import type {
    ContentPolicy,
    ContentRequest,
    ContentResultFor,
    ContentServiceStatusValue,
  } from '../src/lib/contentServiceProtocol';
  import {
    rowName,
    type EpisodeRow,
    type Row,
    type SettingsRow,
    type TitleRow,
  } from '../src/lib/wire';

  const params = new URLSearchParams(location.search);
  const playBoundary = params.has('play-boundary');
  const playBoundaryOwner = playBoundary && params.has('owner');
  const receiptUnsupported = params.has('receipt-unsupported');
  let profileHandoff = $state('');
  const populated = params.has('populated');
  let releaseContinueHint!: () => void;
  const continueHint = new Promise<void>((resolve) => (releaseContinueHint = resolve));
  if (params.has('continue-hint'))
    (window as unknown as { denTestReleaseContinueHint: () => void }).denTestReleaseContinueHint =
      releaseContinueHint;
  const many = Math.max(0, Math.min(500, Number(params.get('many')) || 0));
  const manyWatchlist = params.has('many-watchlist');
  /** Let shelf naming, rather than fixture setup, supply the large row's display fields. */
  const unnamedMany = params.has('unnamed-many');
  let releaseOpen = () => {};
  const openGate = params.has('hold-open')
    ? new Promise<void>((resolve) => (releaseOpen = resolve))
    : undefined;
  if (openGate)
    (window as unknown as { denTestReleaseLibraryOpen: () => void }).denTestReleaseLibraryOpen =
      releaseOpen;
  let releaseSettings = () => {};
  const settingsGate = params.has('hold-settings')
    ? new Promise<void>((resolve) => (releaseSettings = resolve))
    : undefined;
  if (settingsGate)
    (
      window as unknown as { denTestReleaseLibrarySettings: () => void }
    ).denTestReleaseLibrarySettings = releaseSettings;
  /** Every action refused, as a library that can't be reached refuses it. */
  const failing = params.has('failing');
  let refusedWrites = params.has('fail-write-once') ? 1 : 0;
  const refuseWrite = () => {
    if (failing) return true;
    if (!refusedWrites) return false;
    refusedWrites -= 1;
    return true;
  };
  let releaseFirstWrite = () => {};
  const firstWriteGate = params.has('hold-failing-first-write')
    ? new Promise<void>((resolve) => (releaseFirstWrite = resolve))
    : undefined;
  if (firstWriteGate)
    (window as unknown as { denTestReleaseFirstWrite: () => void }).denTestReleaseFirstWrite =
      releaseFirstWrite;
  let writeSequence = 0;
  const shouldRefuseWrite = async () => {
    const sequence = ++writeSequence;
    if (sequence === 1) await firstWriteGate;
    if (params.has('hold-failing-first-write') && sequence === 1) return true;
    return refuseWrite();
  };
  let releaseProgressReply = () => {};
  const progressReplyGate = params.has('hold-final-progress-reply')
    ? new Promise<void>((resolve) => (releaseProgressReply = resolve))
    : undefined;
  /** Actions wait until `denTestReleaseWrites()`: a write that takes as long as a slow library takes. */
  let releaseWrites = () => {};
  const writeGate = params.has('hold-writes')
    ? new Promise<void>((resolve) => (releaseWrites = resolve))
    : undefined;
  if (writeGate)
    (window as unknown as { denTestReleaseWrites: () => void }).denTestReleaseWrites =
      releaseWrites;
  const withDownload = params.has('downloading');
  const homeDownloads = params.has('home-downloads');
  const downloadAt = Date.now();
  let route = $state<Route>(
    params.get('page') === 'watchlist'
      ? { page: 'watchlist' }
      : params.get('page') === 'title'
        ? {
            page: 'title',
            type: params.get('type') === 'tv' ? 'tv' : 'movie',
            id: Number(params.get('id')),
            ...(params.has('direct-play') ? { play: true as const } : {}),
            ...(params.has('episode')
              ? { season: Number(params.get('season')), episode: Number(params.get('episode')) }
              : {}),
          }
        : { page: 'library' },
  );
  // The app's Router answers a page's `navigate`; here the route just follows it, so a pick that lives in the address
  // (Watched's year) is drawn.
  onMount(() => {
    const recordProfileHandoff = (event: Event) => {
      const detail = (event as CustomEvent<{ target?: string; successPath?: string }>).detail;
      profileHandoff = `${detail.target ?? ''}:${detail.successPath ?? ''}`;
    };
    window.addEventListener('den:open-profile-switcher', recordProfileHandoff);
    const follow = (event: Event) => {
      const { path, replace = false } = (event as CustomEvent<{ path: string; replace?: boolean }>)
        .detail;
      route = parseRoute(path);
      // Playback-address tests exercise the Router's observable contract while retaining this fixture's controlled
      // library and media services. Every other fixture keeps its historical URL, as before.
      if (params.has('address')) history[replace ? 'replaceState' : 'pushState'](null, '', path);
    };
    document.addEventListener('den:navigate', follow);
    return () => {
      window.removeEventListener('den:open-profile-switcher', recordProfileHandoff);
      document.removeEventListener('den:navigate', follow);
    };
  });
  /** Watches in other years, and one with no time, for Watched's year picker. */
  const years = params.has('years')
    ? [
        markWatched(blankTitle({ type: 'movie', id: 1006 }, 6), [Date.UTC(2019, 5, 15), 0, 'test']),
        markEpisode(blankEpisode({ type: 'tv', id: 2003 }, 1, 1), true, [
          Date.UTC(2024, 5, 15),
          0,
          'test',
        ]),
        markWatched(blankTitle({ type: 'movie', id: 1007 }, 7), [0, 0, 'test']),
      ]
    : [];
  let stored = $state<Row[]>(
    populated
      ? [
          ...(params.has('no-movie-continue')
            ? []
            : [
                updateProgress(blankTitle({ type: 'movie', id: 1001 }, 1), 0.5, 40, [1, 0, 'test']),
              ]),
          addToWatchlist(blankTitle({ type: 'movie', id: 1002 }, 2), [2, 0, 'test']),
          ...[1003, 1004, 1005].map((id) =>
            markWatched(blankTitle({ type: 'movie', id }, id), [id, 0, 'test']),
          ),
          ...(params.has('bluey')
            ? [
                markWatched(blankTitle({ type: 'tv', id: 82728 }, Date.now()), [
                  Date.now(),
                  0,
                  'test',
                ]),
              ]
            : []),
          // The Watchlist page also lists series: one on the watchlist, one part-watched.
          ...(route.page === 'watchlist'
            ? [
                addToWatchlist(blankTitle({ type: 'tv', id: 2001 }, 3), [3, 0, 'test']),
                ...(params.has('history-overflow')
                  ? Array.from({ length: 15 }, (_, index) => {
                      const season = index < 8 ? 1 : 2;
                      const episode = index < 8 ? index + 1 : index - 7;
                      return markEpisode(
                        blankEpisode({ type: 'tv', id: 2002 }, season, episode),
                        true,
                        [9000 + index, 0, 'test'],
                      );
                    })
                  : [
                      markEpisode(blankEpisode({ type: 'tv', id: 2002 }, 2, 4), true, [
                        9000,
                        0,
                        'test',
                      ]),
                    ]),
                ...years,
              ]
            : []),
          ...Array.from({ length: many }, (_, index) => {
            const id = 3000 + index;
            const title = blankTitle({ type: 'movie', id }, id);
            return manyWatchlist
              ? addToWatchlist(title, [id, 0, 'test'])
              : updateProgress(title, 0.5, 40, [id, 0, 'test']);
          }),
          // Series on the watchlist whose stand-in TMDB layouts differ: one season, and four.
          ...(params.has('series-kinds')
            ? [2004, 2005].map((id) =>
                addToWatchlist(blankTitle({ type: 'tv', id }, id), [id, 0, 'test']),
              )
            : []),
          // A finished series listed again: in the library since 1, every episode seen at 5000, listed at 9500.
          ...(params.has('relisted')
            ? [
                addToWatchlist(
                  markWatched(blankTitle({ type: 'tv', id: 2006 }, 1), [5000, 0, 'test']),
                  [9500, 0, 'test'],
                ),
                ...[1, 2, 3].map((episode) =>
                  markEpisode(blankEpisode({ type: 'tv', id: 2006 }, 1, episode), true, [
                    5000,
                    0,
                    'test',
                  ]),
                ),
                // On the Watchlist page the part-watched Series 2002 is listed too, at 9400.
                ...(route.page === 'watchlist'
                  ? [addToWatchlist(blankTitle({ type: 'tv', id: 2002 }, 2), [9400, 0, 'test'])]
                  : []),
              ]
            : []),
          ...(params.has('series-continue')
            ? [markEpisode(blankEpisode({ type: 'tv', id: 2002 }, 1, 1), true, [9000, 0, 'test'])]
            : []),
          // A newer, coordinate-overlapping Continue entry for another series must never supply the open title's
          // target.
          ...(params.has('other-series-continue')
            ? [
                blankTitle({ type: 'tv', id: 2002 }, 10_000),
                {
                  ...blankEpisode({ type: 'tv', id: 2002 }, 1, 1),
                  progress: { value: 0.4, at: [10_000, 0, 'test'], viewing: 1 },
                } satisfies EpisodeRow,
              ]
            : []),
        ]
      : [],
  );

  let rowsVersion = 1;

  /** This v2 fixture's mutable rows as the v4 document surface production LibraryLog exposes. */
  const documents = () => documentsOf(stored);

  /** The row under its own name, replacing what was there: the same identity the real log keys rows by. */
  function put(row: Row) {
    const name = rowName(row);
    stored = [...stored.filter((held) => rowName(held) !== name), row];
    rowsVersion++;
  }

  const holds = (row: Row, ref: { type: string; id: number }) =>
    row.kind !== 'set' && row.title.type === ref.type && row.title.id === ref.id;

  /**
   * `link-host=tv|browser|legacy-tv|legacy-browser`: what the library's device list holds besides this browser. A `tv`
   * publishes a household play key (den-spec inbox-v1 §5); a `legacy-tv` is one too old to, so nothing plays on it.
   * `second-tv` adds a second TV with a key, the one a play last started on.
   */
  const linkHost = params.get('link-host');
  const hostDevice = 'cccc000000000003';
  const secondTv = 'dddd000000000004';
  const at = [1, 0, 'test'];
  // Whole settings rows, as the log's own `settings` returns them: the selected views find them by `name`.
  const devices =
    linkHost === 'tv' ||
    linkHost === 'browser' ||
    linkHost === 'legacy-tv' ||
    linkHost === 'legacy-browser'
      ? {
          kind: 'set',
          schema: 2,
          name: 'devices',
          values: {
            [`${hostDevice}.name`]: {
              value: { string: linkHost.includes('browser') ? 'Mac · Chrome' : 'Living Room TV' },
              at,
            },
            [`${hostDevice}.kind`]: {
              value: { string: linkHost.includes('browser') ? 'browser' : 'tv' },
              at,
            },
            [`${hostDevice}.seen`]: { value: { int: 5000 }, at },
            ...(linkHost === 'tv'
              ? { [`${hostDevice}.play`]: { value: { string: 'A'.repeat(43) }, at } }
              : {}),
            // `tv-results`: that TV reports how each play went (den-spec play-results-v1 §6).
            ...(linkHost === 'tv' && params.has('tv-results')
              ? { [`${hostDevice}.control`]: { value: { int: 2 }, at } }
              : {}),
            ...(params.has('second-tv')
              ? {
                  [`${secondTv}.name`]: { value: { string: 'Bedroom' }, at },
                  [`${secondTv}.kind`]: { value: { string: 'tv' }, at },
                  [`${secondTv}.play`]: { value: { string: `${'B'.repeat(42)}A` }, at },
                  [`${secondTv}.played`]: { value: { int: 7000 }, at },
                }
              : {}),
          },
        }
      : undefined;
  /** `plugin=<manifest URL>`: the library lists that addon, as Settings › Plugins installs one. */
  const plugin = params.get('plugin');
  const log = {
    readOnly: false,
    wireMinimum: 4,
    currentGeneration: undefined,
    settings: (group: string) =>
      group === 'keys'
        ? {
            kind: 'set',
            schema: 2,
            name: 'keys',
            values: { tmdb: { value: { string: 'fixture-key' }, at } },
          }
        : group === 'devices'
          ? devices
          : group === 'plugins' && plugin
            ? {
                kind: 'set',
                schema: 2,
                name: 'plugins',
                values: { [plugin]: { value: { bool: true }, at } },
              }
            : undefined,
    refresh: async () => false,
    rows: () => stored,
    ...fixtureLog(() => stored),
    get rowsVersion() {
      return rowsVersion;
    },
    documents,
    seqOf: () => 0,
    newestStamp: () => [1, 0, 'test'],
    kept: async (name: string) => {
      if (!params.has('continue-hint') || name !== 'home.shelves.v1') return undefined;
      await continueHint;
      return { continue: true };
    },
    keep: async () => {},
    relayMembership: async () => null,
    /** Nothing is ever waiting to be sent: a write here is done the moment it is made. */
    pendingActions: 0,
    title: (ref: { type: string; id: number }) =>
      stored.find((row): row is TitleRow => row.kind === 'rec' && holds(row, ref)),
    episode: (ref: { type: string; id: number }, season: number, number: number) =>
      stored.find(
        (row): row is EpisodeRow =>
          row.kind === 'ep' && holds(row, ref) && row.season === season && row.episode === number,
      ),
    write: async (row: Row) => {
      put(row);
      return row;
    },
    /**
     * An action's journal carries the row it produced, so the fixture applies that rather than re-deriving it.
     * A journal that isn't a tracker event is kept as the row it is, which is what the real log does with it.
     */
    writeActions: async (journals: SettingsRow[]) => {
      await writeGate;
      if (await shouldRefuseWrite()) return false;
      for (const journal of journals) {
        const event = trackerEvent(journal);
        put(event ? event.after : journal);
      }
      return true;
    },
    /** One action, as `act` writes it (Remove, Mark watched on a movie): its journal's row, as `writeActions` keeps them. */
    writeAction: async (journal: SettingsRow) => {
      await writeGate;
      if (await shouldRefuseWrite()) return null;
      const event = trackerEvent(journal);
      const row = event ? event.after : journal;
      put(row);
      return row;
    },
    profileDirectory: () => null,
    close() {},
  } as unknown as LibraryLog;

  let publish = () => {};
  class HeldEligibilityContent implements ContentServiceClientPort {
    readonly inner = fixtureContentService();
    readonly waiting = new Set<{
      finish: () => void;
      cancel: () => void;
    }>();
    holds = 0;
    asked = 0;
    cancelled = 0;

    query<Request extends ContentRequest>(
      request: Request,
      signal?: AbortSignal,
      policy?: ContentPolicy,
      onProgress?: (partial: ContentResultFor<Request>) => void,
    ): Promise<ContentResultFor<Request>> {
      if (!playBoundary || request.kind !== 'title.eligibility')
        return this.inner.query(request, signal, policy, onProgress);
      this.asked++;
      if (this.holds === 0)
        return Promise.resolve({
          kind: 'title.eligibility',
          allowed: request.titles,
        } as ContentResultFor<Request>);
      this.holds--;
      return new Promise<ContentResultFor<Request>>((resolve, reject) => {
        const cleanup = () => signal?.removeEventListener('abort', pending.cancel);
        const pending = {
          finish: () => {
            cleanup();
            this.waiting.delete(pending);
            resolve({
              kind: 'title.eligibility',
              allowed: request.titles,
            } as ContentResultFor<Request>);
          },
          cancel: () => {
            cleanup();
            this.waiting.delete(pending);
            this.cancelled++;
            reject(new DOMException('fixture request cancelled', 'AbortError'));
          },
        };
        if (signal?.aborted) return pending.cancel();
        this.waiting.add(pending);
        signal?.addEventListener('abort', pending.cancel, { once: true });
      });
    }

    onStatus(listener: (status: ContentServiceStatusValue) => void): () => void {
      return this.inner.onStatus(listener);
    }

    release(): void {
      this.holds = 0;
      for (const pending of [...this.waiting]) pending.finish();
    }

    hold(): void {
      this.asked = 0;
      this.cancelled = 0;
      this.holds = 1;
    }
  }
  const boundaryContent = playBoundary ? new HeldEligibilityContent() : null;
  const library = fixtureLibraryService({
    log,
    ...(boundaryContent ? { content: boundaryContent } : {}),
    failOpenOnce: params.has('open-failure'),
    openFailureMessage: params.has('storage-timeout')
      ? 'Library storage timed out while opening IndexedDB'
      : undefined,
    openGate,
    settingsGate,
    failHistoryDetails: params.has('fail-history-details'),
    // A natural finish writes the paused end position before its final receipt: reject both to reach the receipt.
    rejectProgressCommands: params.has('reject-ended-progress')
      ? 2
      : params.has('reject-final-progress')
        ? 1
        : 0,
    progressReplyGate,
  });
  if (progressReplyGate)
    (window as unknown as { denTestReleaseProgressReply: () => void }).denTestReleaseProgressReply =
      releaseProgressReply;
  (
    window as unknown as { denTestProgressOperationIds: () => string[] }
  ).denTestProgressOperationIds = () => [...library.progressOperationIds];
  (
    window as unknown as { denTestHistoryDetails: typeof library.historyDetails }
  ).denTestHistoryDetails = library.historyDetails;
  publish = () => library.publish();
  type FixtureJobSpec = {
    id: number;
    title: string;
    state: 'active' | 'completed' | 'cancelled' | 'failed';
    progress?: { completedBytes: number; totalBytes: number };
    updatedAt: number;
  };
  let fixtureJobs: FixtureJobSpec[] = [
    ...(withDownload
      ? [
          {
            id: 9001,
            title: 'Fixture download',
            state: 'active' as const,
            progress: { completedBytes: 250_000_000, totalBytes: 1_000_000_000 },
            updatedAt: downloadAt,
          },
        ]
      : []),
    ...(homeDownloads
      ? [
          // Newest-first queue order puts failed, cancelled, and ready before active so Home must group active first.
          {
            id: 9103,
            title: 'Failed download',
            state: 'failed' as const,
            updatedAt: downloadAt + 3,
          },
          {
            id: 9102,
            title: 'Unavailable download',
            state: 'cancelled' as const,
            updatedAt: downloadAt + 2,
          },
          {
            id: 9101,
            title: 'Ready download',
            state: 'completed' as const,
            updatedAt: downloadAt + 1,
          },
          {
            id: 9100,
            title: 'Active download',
            state: 'active' as const,
            progress: { completedBytes: 250_000_000, totalBytes: 1_000_000_000 },
            updatedAt: downloadAt,
          },
        ]
      : []),
  ];
  const buildFixtureJobsSnapshot = (): HearthJobsSnapshot => ({
    denJobs: {
      version: 1,
      phase: 'active',
      cutoverId: 'fixture-cutover',
      minimumClientGeneration: 1,
    },
    records: {
      requests: fixtureJobs.map((job) => ({
        requestId: `req_${job.id}`,
        kind: 'film',
        target: { kind: 'film', ref: `target_${job.id}` },
        status:
          job.state === 'cancelled'
            ? 'cancelled'
            : job.state === 'completed'
              ? 'completed'
              : 'active',
        requestedAt: job.updatedAt,
      })),
      references: fixtureJobs.map((job) => ({
        referenceId: `ref_${job.id}`,
        requestId: `req_${job.id}`,
        jobId: `job_${job.id}`,
        status:
          job.state === 'cancelled'
            ? 'cancelled'
            : job.state === 'completed'
              ? 'completed'
              : 'active',
      })),
      jobs: fixtureJobs.map((job) => ({
        jobId: `job_${job.id}`,
        target: { kind: 'film', ref: `target_${job.id}` },
        state: job.state,
        attempt: 1,
        ...(job.progress ? { progress: job.progress } : {}),
        actions:
          job.state === 'failed' ? ['retry', 'cancel'] : job.state === 'active' ? ['cancel'] : [],
        createdAt: job.updatedAt,
        updatedAt: job.updatedAt,
      })),
    },
    targets: fixtureJobs.map((job) => ({
      target: { kind: 'film', ref: `target_${job.id}` },
      content: { namespace: 'tmdb', type: 'movie', id: String(job.id) },
      video: { content: { namespace: 'tmdb', type: 'movie', id: String(job.id) }, id: 'movie' },
      name: job.title,
    })),
  });
  const fixtureJobsFetch: typeof fetch = async () => Response.json(buildFixtureJobsSnapshot());
  if (homeDownloads) {
    (window as unknown as { denTestFinishDownload: () => void }).denTestFinishDownload = () => {
      fixtureJobs = fixtureJobs.map((job) =>
        job.id === 9100 ? { ...job, state: 'completed', progress: undefined } : job,
      );
      void library.session.household.hearthJobs.refresh();
    };
    (window as unknown as { denTestClearReadyDownloads: () => void }).denTestClearReadyDownloads =
      () => {
        fixtureJobs = fixtureJobs.filter((job) => job.id !== 9100 && job.id !== 9101);
        void library.session.household.hearthJobs.refresh();
      };
  }
  const visitor = params.has('visitor');
  const kid = params.has('kid');
  const watchlistReplacement = params.has('watchlist-replacement');
  let session = $state<ProfileSession>(
    visitor
      ? visitorProfileSession(
          library.session.household,
          localStorage,
          visitorVisitId('11111111111111111111111111111111'),
        )
      : watchlistReplacement
        ? activeProfileSession(
            persistentProfileIdentity('22222222222222222222222222222222', 'fixture-owner-a'),
            library.session.household,
            library.session.model!,
            null,
            null,
            true,
          )
        : kid
          ? activeProfileSession(
              persistentProfileIdentity('22222222222222222222222222222222', 'fixture-kid'),
              library.session.household,
              library.session.model!,
              null,
              { maximumAge: 12, unknownRatings: 'block' },
              false,
              true,
              receiptUnsupported ? [{ type: 'tv', id: 2002 }] : [],
            )
          : playBoundary
            ? activeProfileSession(
                persistentProfileIdentity(
                  '22222222222222222222222222222222',
                  playBoundaryOwner ? 'fixture-owner' : 'fixture-kid-a',
                ),
                library.session.household,
                library.session.model!,
                null,
                playBoundaryOwner ? null : { maximumAge: 12, unknownRatings: 'block' },
                playBoundaryOwner,
                !playBoundaryOwner,
                playBoundaryOwner
                  ? []
                  : [
                      { type: 'movie', id: 1001 },
                      { type: 'tv', id: 2007 },
                    ],
              )
            : library.session,
  );
  if (params.has('next-metadata-recovery')) {
    const originalMetadata = session.libraryMetadata.bind(session);
    let failures = 0;
    let requests = 0;
    let releaseHeld = () => {};
    let held: Promise<void> | undefined;
    const pending = new SvelteSet<Promise<Awaited<ReturnType<typeof originalMetadata>>>>();
    session.libraryMetadata = (refs: readonly TitleRef[]) => {
      const ownsSeries = refs.some((ref) => ref.type === 'tv' && ref.id === 2002);
      if (!ownsSeries) return originalMetadata(refs);
      const request = (async () => {
        requests += 1;
        await held;
        if (failures > 0) {
          failures -= 1;
          return { titles: [], shapes: [], retryable: [...refs], retryAfterMs: 60_000 };
        }
        return originalMetadata(refs);
      })();
      pending.add(request);
      void request.then(
        () => pending.delete(request),
        () => pending.delete(request),
      );
      return request;
    };
    const arm = async () => {
      // The title route itself promotes metadata. Let that foreground request publish before a test removes its shape
      // and arms the one playback-owned outcome it intends to observe.
      await tick();
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      await Promise.all([...pending]);
      await tick();
      requests = 0;
    };
    (
      window as unknown as {
        denTestNextEpisodeMetadata: {
          failOnce: () => void;
          hold: () => void;
          release: () => void;
          finale: () => void;
          requests: () => number;
        };
      }
    ).denTestNextEpisodeMetadata = {
      failOnce: async () => {
        await arm();
        session.shapes.delete(titleKey({ type: 'tv', id: 2002 }));
        // Keep every lookup before the viewer's explicit Retry failed. Library naming and the player can both
        // legitimately promote the same missing shape; allowing the second promotion to succeed makes the fixture
        // restore a ready successor before natural EOF and stops exercising the recovery state altogether.
        failures = Number.POSITIVE_INFINITY;
      },
      hold: async () => {
        await arm();
        session.shapes.delete(titleKey({ type: 'tv', id: 2002 }));
        failures = 0;
        held = new Promise<void>((resolve) => (releaseHeld = resolve));
      },
      release: () => {
        releaseHeld();
        held = undefined;
      },
      finale: async () => {
        await arm();
        session.shapes.set(titleKey({ type: 'tv', id: 2002 }), {
          counts: new Map([[1, 1]]),
          lastAired: { season: 1, episode: 1 },
        });
      },
      requests: () => requests,
    };
  }
  if (watchlistReplacement)
    (
      window as unknown as { denTestReplaceWatchlistSession: () => void }
    ).denTestReplaceWatchlistSession = () => {
      const old = session;
      session = activeProfileSession(
        persistentProfileIdentity('33333333333333333333333333333333', 'fixture-owner-b'),
        library.session.household,
        library.session.model!,
        null,
        null,
        true,
      );
      old.close();
    };
  const requestedLanguage = params.get('language');
  if (requestedLanguage === 'es' || requestedLanguage === 'sv')
    void setInterfaceLanguage(requestedLanguage);
  if (withDownload || homeDownloads) {
    session.services.scout = {
      install: 'https://hearth.test/fixture',
      base: '/den/fixture',
      playback: '/den/fixture/playback',
      jobs: '/den/fixture/jobs',
    };
    library.session.household.hearthJobs.configure(
      '/den/fixture/jobs',
      () => ({ profileId: 'fixture-owner', role: 'owner', interfaceLocale: 'en-US' }),
      fixtureJobsFetch,
    );
  }
  if (playBoundary || receiptUnsupported) {
    session.services.scout = {
      install: 'https://hearth.test/fixture',
      base: '/den/fixture',
      playback: '/den/fixture/playback',
    };
    if (playBoundary)
      (
        window as unknown as {
          denTestPlayBoundary: {
            replace: (profile: 'same' | 'other' | 'owner') => void;
            hold: () => void;
            release: () => void;
            stats: () => { asked: number; waiting: number; cancelled: number; sources: number };
          };
        }
      ).denTestPlayBoundary = {
        replace: (profile) => {
          const old = session;
          const owner = profile === 'owner';
          session = activeProfileSession(
            persistentProfileIdentity(
              profile === 'other'
                ? '33333333333333333333333333333333'
                : '22222222222222222222222222222222',
              profile === 'other' ? 'fixture-kid-b' : owner ? 'fixture-owner' : 'fixture-kid-a',
            ),
            library.session.household,
            library.session.model!,
            null,
            owner ? null : { maximumAge: 12, unknownRatings: 'block' },
            owner,
            !owner,
            owner ? [] : [{ type: 'movie', id: 1001 }],
          );
          old.close();
        },
        hold: () => boundaryContent!.hold(),
        release: () => boundaryContent!.release(),
        stats: () => ({
          asked: boundaryContent!.asked,
          waiting: boundaryContent!.waiting.size,
          cancelled: boundaryContent!.cancelled,
          sources: library.queryKinds.filter((kind) => kind === 'download.sources').length,
        }),
      };
  }
  // `services`: find atlas and the rest as the app does, so Home draws its service rows.
  if ((kid || params.has('services')) && !playBoundary)
    void session.model?.ready.then(() => session.configureServices());
  let visitorReady = $state(!visitor);
  if (visitor) {
    const activity = (session as VisitorProfileSession).profileActivity!;
    void Promise.all([
      activity.setWatchlisted({ type: 'movie', id: 4001, title: 'Visitor saved' }, true),
      activity.recordProgress({ type: 'movie', id: 4002, title: 'Visitor resumed' }, 0.4, 1200),
      activity.setWatched({ type: 'movie', id: 4003, title: 'Visitor watched' }, true),
    ]).then(() => (visitorReady = true));
  }
  if (!unnamedMany) {
    const named = Array.from({ length: many }, (_, index) => ({
      type: 'movie' as const,
      id: 3000 + index,
      title: `Measured movie ${index + 1}`,
    }));
    session.publishLibraryMetadata(
      params.has('sparse-many') ? [...named.slice(-8), named[0]!] : named,
      [],
    );
  }
  const link = {
    inboxKey: 'fixture',
    name: linkHost?.includes('browser') ? 'Mac · Chrome' : 'Living Room TV',
    libraryKey: 'fixture',
    linkKey: 'fixture',
    ...(devices && !linkHost?.startsWith('legacy-') ? { deviceId: hostDevice } : {}),
  };
  const shownLink = params.has('local') || visitor ? null : link;

  // Test-only seam for den-edge#235's Playwright spec: stands in for "a library pull landed a fresh position",
  // since this fixture's library never actually pulls over the network. `at` defaults to now, so a test can pass
  // one in the past (den-edge#235: a position predating the send must not read as the TV having started it).
  onMount(() => {
    const denTestLivePosition = (
      ref: { type: 'movie' | 'tv'; id: number },
      seconds: number,
      at = Date.now(),
    ) => {
      const before = log.title(ref) ?? blankTitle(ref, at);
      put(updateProgress(before, 0.2, seconds, [at, 0, 'other-device']));
      publish();
    };
    (window as unknown as { denTestLivePosition: typeof denTestLivePosition }).denTestLivePosition =
      denTestLivePosition;
    // What the library holds now, as a spec reads back what playback wrote.
    (window as unknown as { denTestRows: () => Row[] }).denTestRows = () => $state.snapshot(stored);
    return () => {
      delete (window as { denTestLivePosition?: unknown }).denTestLivePosition;
      delete (window as { denTestRows?: unknown }).denTestRows;
      delete (window as { denTestReleaseProgressReply?: unknown }).denTestReleaseProgressReply;
      delete (window as { denTestProgressOperationIds?: unknown }).denTestProgressOperationIds;
      delete (window as { denTestPlayBoundary?: unknown }).denTestPlayBoundary;
      delete (window as { denTestNextEpisodeMetadata?: unknown }).denTestNextEpisodeMetadata;
      delete (window as { denTestReleaseFirstWrite?: unknown }).denTestReleaseFirstWrite;
      delete (window as { denTestReplaceWatchlistSession?: unknown })
        .denTestReplaceWatchlistSession;
    };
  });
</script>

<main style="padding:var(--bar-space) var(--gutter)">
  {#if visitorReady}<span data-visitor-ready hidden>ready</span>{/if}
  <output data-testid="profile-handoff" hidden>{profileHandoff}</output>
  <LibraryStatus toast={session.toast} alert={session.alert} undo={session.undo} />
  {#key session}
    <Library
      link={shownLink}
      {session}
      {route}
      active={true}
      managedPlaybackReceiptsSupported={!receiptUnsupported}
      watchedYear={route.page === 'watchlist' ? route.year : undefined}
    />
  {/key}
</main>
