<script lang="ts">
  import { i18n } from './lib/i18n.svelte';
  import Loading from './components/Loading.svelte';
  import ScreenLoading from './components/ScreenLoading.svelte';
  import { onDestroy, tick, untrack } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import Billboard from './components/Billboard.svelte';
  import DownloadPosterCard from './components/DownloadPosterCard.svelte';
  import { jobHeadline } from './lib/downloadStatus';
  import PendingPosterRow from './components/PendingPosterRow.svelte';
  import PosterCard from './components/PosterCard.svelte';
  import WindowedPosterRow from './components/WindowedPosterRow.svelte';
  import { withoutContinuing, type SeenEpisode, type WatchedEntry } from './lib/history';
  import { HistoryDetailRequests } from './lib/historyDetailRequests';
  import {
    DetailScreen,
    DownloadsScreen,
    PeopleScreen,
    PersonScreen,
    PlayerScreen,
    preloadScreens,
    SearchScreen,
    ServiceScreen,
    WatchlistScreen,
  } from './lib/screens.svelte';
  import { UpdatesStore, type ShownUpdate } from './lib/updates.svelte';
  import { followKey } from './lib/follows';
  import {
    browsePersonalSeeds,
    browseRows,
    contentPages,
    homeRows,
    interleave,
    personalRows,
    type RowDef,
  } from './lib/catalog';
  import { householdQueue, sendToTV, tvListening, type PlayRequest } from './lib/inbox';
  import { playGuard } from './lib/playGuard';
  import { episodeProgress } from './lib/detailPresentation';
  import { PlayOnTvTracker } from './lib/playOnTv.svelte';
  import { reportResult, type PlayResult } from './lib/playResults';
  import { hex } from './lib/crypto';
  import {
    airedSeasons,
    episodeAfter,
    titleKey,
    type ContinueEntry,
    type Standing,
    type Title,
  } from './lib/library';
  import type { Link } from './lib/links.svelte';
  import { householdTvs, listeningTransportTv } from './lib/householdTvs';
  import {
    clock as timecode,
    livePosition,
    recent,
    resumable,
    sight,
    type Sighting,
  } from './lib/livePosition';
  import { blockedTitles } from './lib/blockedTitles.svelte';
  import { libraryShapes, libraryStandings } from './lib/standing.svelte';
  import { availability } from './lib/availability.svelte';
  import { libraryUpdateRequired } from './lib/libraryUpdateRequired';
  import type { ProfileSession } from './lib/profileSession.svelte';
  import { nameLibraryTitles, promoteLibraryTitle } from './lib/libraryNaming';
  import { startupMarkOnce, startupRenderPhase } from './lib/startupTiming';
  import { lastPromiseCache } from './lib/lastPromiseCache';
  import { isHidden } from './lib/prefs';
  import { isDislikedWeight } from './lib/homeLibraryView';
  import { nativeHls, prepareTrailers } from './lib/reel';
  import { navigate } from './lib/navigation';
  import { openProfileSwitcher } from './lib/profileSwitcherControl';
  import {
    titleHref,
    watchlistHref,
    type Explore,
    type PeopleView,
    type Route,
    type TitleSeason,
  } from './lib/route';
  import { warmOnIntent } from './lib/warmOnIntent';
  import { pressedCard } from './lib/detail';
  import { yieldTask } from './lib/taskYield';
  import { scheduleAfterStartupMilestone } from './lib/startupScheduling';
  import { abortableDelay } from './lib/abortableDelay';
  import { optionalImport } from './lib/keyboardNavigation';
  import type { AtlasCatalog, ResolvedService } from './lib/services';
  import type { Service, ServiceDirectorySession } from './settings/services';
  import { setTitleActionsContext } from './lib/titleActions';
  import { setContentServiceContext } from './lib/contentContext';
  import { setToastContext } from './lib/toast';
  import { sharedInstallOf } from './lib/grants';
  import type { PlaybackReceiptPreparation } from './lib/playbackReceiptSupport';
  import type { PlaybackDelivery } from './lib/playbackDelivery';
  import { installsOf } from './lib/scout';
  import {
    billboardScope,
    displayableKept,
    enrichPersonalBackdrop,
    freshOn,
    memberPostOn,
    nameSlides,
    recommend,
    recommendBody,
    recommendForEveryone,
    replacePersonalBillboard,
    type RecommendedTitle,
  } from './lib/recommend';
  import { atlasRows } from './lib/atlasRows';
  import { kidsHomeRows } from './lib/kidsHome';
  import { rankHomeRows, type HomeTasteTitle } from './lib/homeRowRanking';
  import type { Immutable, LibraryModelLease } from './lib/libraryModel.svelte';
  import type {
    ContinueItem,
    HistoryCursor,
    HistoryFilter,
    HistoryPage,
    HistoryView,
    RetainedBillboard,
    RetainedBillboardScope,
    TitleRef,
    TitleView,
    WatchlistView,
  } from './lib/libraryServiceProtocol';
  import { OverviewTitleIndex, titleViewRows } from './lib/libraryViewPresentation';
  import { titleState } from './lib/titleState';
  import type { ProfileModeCoordinator } from './lib/profileModeCoordinator.svelte';
  import { finishKidTitleApprovalPresentation } from './lib/kidTitleApprovalPresentation';
  import KidTitleAccessDialog from './components/KidTitleAccessDialog.svelte';
  import {
    airedThrough,
    airingEpisode,
    continueAiringFacts,
    NewEpisodes,
    newEpisodesRequest,
    outDay,
    withNewEpisodes,
    type Airing,
    type FollowFacts,
    type NewEpisode,
    type NewEpisodeClaim,
  } from './lib/airing';
  import type { ContentNewEpisodes } from './lib/contentServiceProtocol';
  import { airingStore } from './lib/airing.svelte';
  import { recheckEpisode } from './lib/seasonDownloads.svelte';
  import { AddonReadClient, addonContentHref, type ProjectionContext } from './lib/addonContent';
  import {
    HearthActivityClient,
    isPersistentActivityProfile,
    makeActivityId,
    projectionRole,
    tmdbActivityTarget,
  } from './lib/addonActivity';
  import { interfaceLocale } from './lib/interfaceLanguage';
  import { AddonCataloguesScreen, AddonDetailScreen } from './lib/screens.svelte';

  let {
    link: _link,
    route,
    active,
    session,
    query = '',
    explore = {},
    people = {},
    watchedYear,
    titleSeason,
    profiles = null,
    managedPlaybackReceiptsSupported = __DEN_MANAGED_PLAYBACK_RECEIPTS__,
  }: {
    /** Null for a guest: someone browsing who has not paired, and so has no library behind them. */
    link: Link | null;
    route: Route;
    active: boolean;
    session: ProfileSession;
    query?: string;
    /** What Search's Explore state is browsing, from the address as `query` is. */
    explore?: Explore;
    /** What People is browsing, from the address as `explore` is. */
    people?: PeopleView;
    /** The year Watched shows, from the address as `people` is. */
    watchedYear?: string;
    /** The season a series page shows, from the address as `watchedYear` is. */
    titleSeason?: TitleSeason;
    profiles?: ProfileModeCoordinator | null;
    /** Build capability, injectable only by production-path fixtures that exercise the unsupported host. */
    managedPlaybackReceiptsSupported?: boolean;
  } = $props();

  /** TMDB lookups at once while naming the library: quick for a big watchlist, and polite to TMDB. */
  /** Slides of everyone's billboard named for an empty library: atlas names them by id, each a TMDB lookup. */
  const EVERYONE_NAMED = 20;
  /** Let the hero's loaded image reach a paint before background provider synchronization starts. */
  const PROVIDERS_AFTER_HERO_MS = 1_000;
  const warnKeep = (error: unknown) => console.warn('den: Home could not be kept', error);
  const SAVE_FAILED = 'Couldn’t save that. Check that this device is on your network.';

  const model = untrack(() => session.model);
  // Home roots can paint from the newest import page. Personalized ranking, unlike those shelves, describes the
  // whole library and must wait until the remaining pages have landed before taking its one snapshot of `weighted`.
  let initialHomeSettled = $state(model === null);
  $effect(() => {
    if (!model) return;
    let current = true;
    void model.initialHomeSettled.then(() => {
      if (current) initialHomeSettled = true;
    });
    return () => {
      current = false;
    };
  });
  // The download queue spends household credentials and bandwidth, so only a session that administers the household
  // is given a model to read or change it with; Kid and Visitor never reach `enqueueDownload` from this page. The
  // queue and the source plugins it searches are the household's, on its control library: an Owner whose activity
  // moved to a profile library finds neither there.
  const downloadsModel = untrack(() =>
    session.administersHousehold ? (session.household.ownerSettingsModel() ?? session.model) : null,
  );
  // Visitor owns only this device-local activity adapter. It is deliberately independent of LibraryModel, so none
  // of the writes below can reach the household log, trackers, assistants, companion, or recommendation authority.
  const profileActivity = untrack(() => session.profileActivity);
  const SHELF_TRANCHE = 8;
  /** Series layouts the shelves wait for at once: two rows' worth of cards, most of them already finished series. */
  const SHAPE_TRANCHE = 16;
  let shelvesReady = $state(model === null);
  let homeMetadataReady = $state(model === null || untrack(() => route.page) !== 'library');
  let homeServices = $state.raw<typeof import('./lib/services') | null>(null);
  let homeServicesSettled = $state(false);
  let HomeCatalogue = $state.raw<typeof import('./components/HomeCatalogue.svelte').default | null>(
    null,
  );
  $effect(() => {
    const home = route.page === 'library';
    if (model && home && !shelvesReady) {
      homeMetadataReady = false;
      return;
    }
    // Direct browse routes keep their useful TMDB rows while the optional service/catalogue helpers arrive.
    if (!home) homeMetadataReady = true;
    if (homeServicesSettled && untrack(() => HomeCatalogue)) {
      homeMetadataReady = true;
      return;
    }
    let current = true;
    void (async () => {
      // Provider/catalogue metadata sits below every personal shelf. On paired Home, keep its parsing and the two
      // Browse rows it mounts out of the hero and first-poster path. The bounded fallback in this scheduler also
      // admits a Home with neither a poster nor hero detail; guests and direct browse routes still load it immediately.
      // Where the catalogue is the first row there is no shelf for it to stand behind, and its poster is Home's first:
      // a Kid's Home, and a Home whose shelves came out empty. Decided once, as the shelves are ready.
      const catalogueFirst = untrack(() => session.kid || topShelf === undefined);
      if (model && home && !catalogueFirst && document.visibilityState === 'visible')
        await new Promise<void>((resolve) =>
          scheduleAfterStartupMilestone(resolve, ['first poster', 'billboard detail'], {
            timeoutMs: 3_000,
            fallbackDelayMs: 0,
          }),
        );
      if (!current) return;
      await yieldTask();
      // The component is primary content on Movies/Series, so its raw import keeps Vite's stale-chunk recovery
      // active. Service enrichment is optional and starts alongside it without holding that base catalogue.
      const catalogueLoading = optionalImport(import('./lib/services')).catch(() => null);
      const component = await import('./components/HomeCatalogue.svelte').catch(() => null);
      if (!current) return;
      startupRenderPhase('home_metadata');
      if (component) HomeCatalogue = component.default;
      homeMetadataReady = true;
      const catalogue = await catalogueLoading;
      if (current) {
        if (catalogue) homeServices = catalogue;
        // GUEST_PICKS are supplied by this chunk. Do not briefly mount Browse against an empty placeholder and then
        // tear it down again while those defaults and their provider directories arrive.
        homeServicesSettled = true;
        void admitDirectories();
      }
    })();
    return () => {
      current = false;
    };
  });
  $effect(() => {
    if (addonRead && homeMetadataReady && route.page === 'library' && !facet) {
      void AddonCataloguesScreen.load();
    }
  });
  /**
   * The shelves under the top one (`topShelf`) mount a task after it. The flush that readied the shelves
   * mounted the Continue Watching, Downloading and Watchlist cards together: one 81ms task at 4x CPU on den.example,
   * 41ms of it layout, which the top shelf, the one seen first, had to wait out before it painted.
   */
  let lowerShelvesReady = $state(model === null);
  $effect(() => {
    if (!shelvesReady) {
      lowerShelvesReady = false;
      return;
    }
    let current = true;
    void yieldTask().then(() => {
      if (current) lowerShelvesReady = true;
    });
    return () => {
      current = false;
    };
  });
  let shelfPlan = $state.raw<{ continue: boolean; watchlist: boolean } | null>(null);
  let tmdbLimited = $state(false);
  /**
   * That answers this browser kept stand in for live ones (`keptAnswers`). The content Worker sends the copy, so a
   * healthy start carries none of it; it takes the TMDB limit's place, since with den-edge unreachable the saved copy
   * is what is worth saying.
   */
  let keptNotice = $state<string | null>(null);
  $effect(() => {
    let clear: ReturnType<typeof setTimeout> | undefined;
    const stop = session.content.onStatus((status) => {
      if (status.kind === 'kept') {
        keptNotice = status.notice;
        // den-edge answered again: atlas, if it couldn't be found, can be now (`SessionServices.retry`).
        if (!status.notice) discovered.retry();
      }
      if (status.kind !== 'throttled' || status.provider !== 'tmdb') return;
      tmdbLimited = true;
      if (clear) clearTimeout(clear);
      clear = setTimeout(() => (tmdbLimited = false), status.retryAfterMs);
    });
    return () => {
      stop();
      if (clear) clearTimeout(clear);
    };
  });
  let retainedContinue = $state(false);
  let continueNames = $state(SHELF_TRANCHE);
  let watchlistNames = $state(SHELF_TRANCHE);
  let continueCachedPrefix = $state(0);
  let watchlistCachedPrefix = $state(0);
  let shelfBaselinesCaptured = false;
  let busy = $state(false);
  let kidAccessRequest = $state.raw<{
    kid: { id: string; name: string };
    title: Pick<Title, 'type' | 'id' | 'title'>;
    allow: boolean;
    authority: object;
  } | null>(null);
  $effect(() => {
    const request = kidAccessRequest;
    if (
      request &&
      (!profiles ||
        (profiles.mode === 'kid'
          ? session !== request.authority
          : profiles.kidTitleApprovalAuthority(request.kid.id) !== request.authority))
    )
      kidAccessRequest = null;
  });
  /**
   * A Kid whose policy blocks a title asks for the Owner PIN here, which writes the same persistent approval the
   * Owner's menu does. Only a Kid session of a household with an Owner PIN, and never the reduced Tizen 3 package.
   */
  const askOwner = $derived(
    !__DEN_TV_LEGACY_JS_CORE__ &&
      profiles?.mode === 'kid' &&
      profiles.parentalPinConfigured === true &&
      session.identity.kind === 'profile'
      ? (title: Pick<Title, 'type' | 'id' | 'title'>) => {
          const kid = profiles.activeChoice;
          if (kid?.id)
            kidAccessRequest = {
              kid: { id: kid.id, name: kid.name },
              title,
              allow: true,
              authority: session,
            };
        }
      : undefined,
  );
  let retryingLibrary = $state(false);
  let failure = $state<string | null>(null);
  let notice = $state<string | null>(null);
  type FinalProgressReceipt = {
    readonly operationId: string;
    readonly target: Target;
    readonly fraction: number;
    readonly seconds: number;
    readonly observedAt: number;
    /** null while the first unobtrusive save runs; false after rejection; true during an explicit retry. */
    saving: boolean | null;
  };
  type HeldEpisodeAdvance = {
    readonly playbackIntent: number;
    readonly receiptOperationId: string;
    readonly next: Target;
  };
  let finalProgressReceipts = $state<FinalProgressReceipt[]>([]);
  const finalProgressRecovery = $derived(
    finalProgressReceipts.find(({ saving }) => saving !== null),
  );
  let finalProgressRetryButton = $state<HTMLButtonElement | null>(null);
  let heldEpisodeAdvance = $state.raw<HeldEpisodeAdvance | null>(null);
  let playbackReceiptHandoffPending = $state<number | null>(null);
  let finalProgressAlive = true;
  onDestroy(() => (finalProgressAlive = false));
  // RoutedLibrary keys this whole tree by the session object. One lifetime therefore fences Owner/Kid changes and
  // reopening the same profile alike: work admitted by the old mount cannot route, notify or write into the new one.
  const playLifetime = new AbortController();
  const playSignal = playLifetime.signal;
  onDestroy(() => playLifetime.abort());
  const playStopped = (signal?: AbortSignal) => playSignal.aborted || signal?.aborted === true;
  $effect(() => {
    const receipt = finalProgressRecovery;
    if (!receipt || receipt.saving) return;
    void tick().then(() => finalProgressRetryButton?.focus());
  });
  $effect(() => {
    const held = heldEpisodeAdvance;
    if (!held) return;
    if (finalProgressReceipts.some(({ operationId }) => operationId === held.receiptOperationId))
      return;
    heldEpisodeAdvance = null;
    // A route, player or explicit play that replaced the ended episode owns continuation now. The old receipt's
    // acknowledgement must never revive it or replace the newer player.
    if (!playing || playbackIntent !== held.playbackIntent) return;
    void advance(held.next, held.playbackIntent);
  });
  $effect(() => {
    // Ordinary capable artifacts cannot enter this recovery path. Keep the E2E seam so browser automation can run
    // the Tizen 3 production path without giving its Chromium 87 build's heavier compatibility transform the lane.
    if (__DEN_MANAGED_PLAYBACK_RECEIPTS__ && !import.meta.env.DEN_E2E) return;
    const intent = playbackReceiptHandoffPending;
    if (intent === null || finalProgressReceipts.length) return;
    playbackReceiptHandoffPending = null;
    // A durable reply from the closed player can arrive after the viewer has opened another one. The old handoff
    // owns neither that replacement player nor its route, even when it happens to play the same title again.
    if (playing || intent !== playbackIntent) return;
    if (session.administersHousehold) {
      navigate('/settings');
      return;
    }
    // Kid and Visitor Settings are intentionally personal. The app-level switcher owns the PIN check, then opens
    // the Owner's household Settings only after that profile transition has committed.
    const trigger = document.querySelector<HTMLElement>('.profile-trigger') ?? document.body;
    openProfileSwitcher({
      trigger,
      restoreFocus: false,
      target: 'owner',
      successPath: '/settings',
    });
  });
  /**
   * Where the library's services answer, found once for the session and shared by every page. The parent keys this
   * whole tree by the session object, so the session is fixed for its life.
   */
  const discovered = untrack(() => session.services);
  /** The library's addons (`set:plugins`), and scout among them — what playing here needs. */
  const plugins = $derived(discovered.plugins);
  const scout = $derived(discovered.scout);
  const addonProjectionContext = $derived<ProjectionContext>({
    interfaceLocale: interfaceLocale(i18n.language),
    profileId: session.identity.id,
    role: projectionRole(session.identity, session.kid),
    contentPolicy: {
      maximumAge: session.contentPolicy?.maximumAge ?? (session.kid ? 0 : null),
      unknownRatings: session.contentPolicy?.unknownRatings ?? (session.kid ? 'block' : 'allow'),
      revision: session.policyKey ?? 'unrestricted',
    },
    kidApprovals: session.approvedTitles.map((item) => ({
      namespace: 'tmdb',
      type: item.type,
      id: String(item.id),
    })),
  });
  const addonRead = $derived(
    scout?.read ? new AddonReadClient(scout.read, addonProjectionContext) : null,
  );
  const addonActivity = $derived(
    isPersistentActivityProfile(session.identity) ? session.household.addonActivity : null,
  );
  const activityProfileId = $derived(
    isPersistentActivityProfile(session.identity) ? session.identity.id : null,
  );
  const hearthJobs = $derived(session.administersHousehold ? session.household.hearthJobs : null);
  $effect(() => {
    const base = hearthJobs && scout?.jobs ? scout.jobs : null;
    session.household.hearthJobs.configure(base, base ? () => addonProjectionContext : null);
  });
  $effect(() => {
    const service = addonActivity;
    const profileId = activityProfileId;
    const base = scout?.activity;
    const read = addonRead;
    if (!service || !profileId || !base) {
      session.household.addonActivity.setActiveProfile(null);
      return;
    }
    service.configure(new HearthActivityClient(base, () => addonProjectionContext), profileId);
    const onOnline = () => service.connectivityRestored();
    window.addEventListener('online', onOnline);
    const controller = new AbortController();
    if (session.foregrounded || route.page === 'addon' || route.page === 'title') {
      if (read) {
        void read
          .addons(controller.signal)
          .then((addons) => {
            if (!controller.signal.aborted) service.setAddons(addons);
          })
          .catch(() => {});
      }
      void service.refreshSettings(profileId, controller.signal);
    }
    return () => {
      controller.abort();
      window.removeEventListener('online', onOnline);
    };
  });
  const atlas = $derived(discovered.atlas);
  const atlasReady = $derived(discovered.atlasReady);
  const reel = $derived(discovered.reel);
  const routes = $derived(discovered.routes);
  const remux = $derived(discovered.remux);
  const remuxAway = $derived(discovered.remuxAway);
  const remuxBlocked = $derived(discovered.remuxBlocked);

  /** Atlas owns Kid Home's labels and source recipes; every source is still read through this Kid session. */
  let kidHome = $state.raw<RowDef[]>([]);
  let kidHomeReady = $state(false);
  $effect(() => {
    const here = atlas;
    if (!session.kid) {
      kidHome = [];
      kidHomeReady = true;
      return;
    }
    if (!here) {
      if (atlasReady) kidHomeReady = true;
      return;
    }
    let current = true;
    kidHomeReady = false;
    void kidsHomeRows(session.content)
      .then(
        (rows) => {
          if (current) kidHome = rows;
        },
        () => {
          if (current) kidHome = [];
        },
      )
      .finally(() => {
        if (current) kidHomeReady = true;
      });
    return () => {
      current = false;
    };
  });

  const overview = $derived(model?.overview.value);
  // One lookup index per immutable service snapshot; billboard renders and actions never scan the whole library.
  // TV never renders Billboard's personal action controls, so it must not build their whole-library lookup index.
  const overviewTitles = $derived(
    !__DEN_TV__ && overview ? new OverviewTitleIndex(overview) : undefined,
  );
  /**
   * The immutable overview's common page indexes, built once together. Keeping these outside metadata-dependent
   * derivations prevents each newly named shelf title from rebuilding the whole owned-title set.
   */
  const overviewPresentation = $derived.by(() => {
    const view = overview;
    // Immutable indexes for one snapshot; the derived value replaces them as a unit.
    // eslint-disable-next-line svelte/prefer-svelte-reactivity
    const owned = new Set<string>();
    // eslint-disable-next-line svelte/prefer-svelte-reactivity
    const watched = new Set<string>();
    // eslint-disable-next-line svelte/prefer-svelte-reactivity
    const disliked = new Set<string>();
    // eslint-disable-next-line svelte/prefer-svelte-reactivity
    const standings = new Map<string, Standing>();
    const weighted: Array<{ ref: TitleRef; weight: number; at: number }> = [];
    if (view) {
      for (const title of view.owned) owned.add(titleKey(title));
      for (const title of view.watched) watched.add(titleKey(title));
      for (const { title, standing } of view.standings)
        standings.set(titleKey(title), standing === 'in-progress' ? 'inProgress' : standing);
      for (const { title, weight, updatedAt } of view.weighted) {
        weighted.push({ ref: title, weight, at: updatedAt });
        if (isDislikedWeight(weight)) disliked.add(titleKey(title));
      }
    }
    return { owned, watched, disliked, standings, weighted };
  });
  const continueView = $derived(model?.continueWatching.value);
  // Visitor reads the Owner's household policy but never receives the Owner's activity/write model.
  const settings = $derived(session.policy?.settings.value);
  /** Neutral defaults are presentation fallbacks, never authority to render or act before policy arrives. */
  const policyReady = $derived(session.policy === null || settings !== undefined);
  /**
   * Admit enough refs to fill the requested number of cards, while keeping at most one tranche of unanswered
   * provider work in flight. A confirmed-missing TMDB record is settled and skipped; a temporary refusal remains
   * unanswered, so it cannot make us spend the rate limit on the whole tail.
   */
  const metadataLimit = (refs: readonly TitleRef[], wanted: number, cachedPrefix: number) => {
    const visibleTarget = Math.max(SHELF_TRANCHE, cachedPrefix) + wanted - SHELF_TRANCHE;
    let shown = 0;
    let unanswered = 0;
    let limit = 0;
    for (const ref of refs) {
      if (session.displayTitle(ref)) {
        limit++;
        shown++;
        continue;
      }
      if (session.displayMissing(ref)) {
        limit++;
        continue;
      }
      if (shown >= visibleTarget) break;
      limit++;
      if (++unanswered >= SHELF_TRANCHE) break;
    }
    return limit;
  };
  const continueNameLimit = $derived(
    metadataLimit(
      (continueView?.items ?? []).map(({ title }) => title),
      continueNames,
      continueCachedPrefix,
    ),
  );
  const watchlistNameLimit = $derived(
    metadataLimit(overview?.watchlist ?? [], watchlistNames, watchlistCachedPrefix),
  );
  const libraryOpen = $derived(
    policyReady && (profileActivity !== null || model === null || overview !== undefined),
  );
  const serviceFailed = $derived(
    !!model && model.connection === 'failed' && (!overview || !policyReady),
  );
  const updateRequired = $derived(
    libraryUpdateRequired(model) || session.household.hearthJobs.updateRequired,
  );

  let historyLease = $state.raw<LibraryModelLease<HistoryView>>();
  let watchlistLease = $state.raw<LibraryModelLease<WatchlistView>>();
  let titleLease = $state.raw<LibraryModelLease<TitleView>>();

  const routePage = $derived(route.page);
  const pageIdentity = $derived(route.page === 'title' ? `${route.type}:${route.id}` : null);
  const page = $derived.by(() => {
    if (!pageIdentity) return null;
    const [type, id] = pageIdentity.split(':');
    return { type: type as 'movie' | 'tv', id: Number(id) };
  });
  $effect(() => {
    const opening = page;
    if (!model || !opening) return;
    const lease = model.title(opening);
    titleLease = lease;
    return () => {
      lease.release();
      if (titleLease === lease) titleLease = undefined;
    };
  });
  // Watched history is the whole library's, which the library Worker reads in full: it is asked for once the Watchlist's
  // billboard has painted its first details (`watchlistLead`, below), which come from the same Worker, or there is no
  // billboard, so the screen never waits on it (an old TV spends seconds on that read). Then kept asked for.
  let historyAsked = $state(false);
  $effect(() => {
    if (routePage !== 'watchlist' || !overview || historyAsked) return;
    if (!watchlistLead && !(watchlistNamed && !untrack(() => savedTitles.length))) return;
    // The frame that draws them, then the next: asked for only once they are on screen.
    let frame = requestAnimationFrame(
      () => (frame = requestAnimationFrame(() => (historyAsked = true))),
    );
    return () => cancelAnimationFrame(frame);
  });
  $effect(() => {
    if (!model || routePage !== 'watchlist' || !historyAsked) return;
    const lease = model.history();
    const savedLease = model.watchlist();
    historyLease = lease;
    watchlistLease = savedLease;
    return () => {
      lease.release();
      savedLease.release();
      if (historyLease === lease) historyLease = undefined;
      if (watchlistLease === savedLease) watchlistLease = undefined;
    };
  });
  // The household's device list, which names the TVs a play can go to (`householdTvs`).
  // Every page can offer Play on TV (the poster menu), so it is held for the visit, not for one route.
  const householdModel = untrack(() => session.household.ownerSettingsModel());
  async function preparePlaybackReceipts(signal: AbortSignal): Promise<PlaybackReceiptPreparation> {
    // This gate must precede both the lazy import and authority work. Tizen 3 keeps the opaque completion queued for
    // a capable linked device; this page's ordinary progress writes remain independent.
    if (!__DEN_MANAGED_PLAYBACK_RECEIPTS__ || !managedPlaybackReceiptsSupported)
      return 'unsupported';
    const authority = householdModel ?? model;
    if (!authority || signal.aborted) return 'temporarily-unavailable';
    const receipts = await import('./lib/playbackReceipts');
    if (signal.aborted) return 'temporarily-unavailable';
    return (await receipts.prepare(authority, signal)) ? 'ready' : 'temporarily-unavailable';
  }
  $effect(() => {
    const downloadsPage = route.page === 'downloads' && !__DEN_TV_LEGACY_JS_CORE__;
    if (!hearthJobs || !scout?.jobs || (route.page !== 'library' && !downloadsPage)) return;
    if (import.meta.env.DEN_E2E) {
      const key = 'den.test.downloadsSelectionAttempts';
      sessionStorage.setItem(key, String(Number(sessionStorage.getItem(key) ?? 0) + 1));
    }
    return hearthJobs.observe();
  });

  type Target = {
    title: Title;
    season?: number;
    episode?: number;
    filename?: string;
    allowCinema?: boolean;
  };
  /** What's playing in this browser. */
  let playing = $state<Target | null>(null);
  let playbackIntent = $state(0);
  let tvControls = $state<{
    play: () => void;
    pause: () => void;
    seekBy: (seconds: number) => void;
  } | null>(null);

  /**
   * A mounted player is still a place the browser can restore.
   *
   * Playback controls are real links so modified clicks already open the exact title, episode and source in a new
   * tab. A plain click is enhanced in place, however, and used to leave the address on the detail page. Refreshing
   * then lost the player entirely. Keep the fast mounted-player path, but commit the link's same address first.
   */
  function playerAddress(target: Target, replace = false) {
    const addressed =
      route.page === 'title' &&
      route.type === target.title.type &&
      route.id === target.title.id &&
      route.play === true &&
      route.season === target.season &&
      route.episode === target.episode &&
      route.filename === target.filename;
    if (!addressed)
      navigate(
        titleHref({
          ...target.title,
          season: target.season,
          episode: target.episode,
          filename: target.filename,
          play: true,
        }),
        replace,
      );
    following = undefined;
    if (playingSeasonsOf !== target.title) playingSeasons = undefined;
    playbackIntent += 1;
    // Something else is played here before a pending Play on TV request started: it never will.
    if (!isRemotePlay(target)) settleRemotePlay({ state: 'failed', reason: 'superseded' });
    playing = target;
  }
  if (import.meta.env.DEN_E2E) {
    (window as unknown as { denTestReplacePlayingTitle?: () => void }).denTestReplacePlayingTitle =
      () =>
        playerAddress(
          { title: { type: 'movie', id: 1001, title: ['Film', 1001].join(' ') } },
          true,
        );
    onDestroy(
      () =>
        delete (window as unknown as { denTestReplacePlayingTitle?: unknown })
          .denTestReplacePlayingTitle,
    );
  }

  /** Feedback after a "Play on TV" press (den-edge#235): drives `session.notify` on its own; fed live positions
   * below, as the library pull sees them. The parent keys this whole tree by `session`, so it is fixed for this
   * component's life, same as `discovered` above. */
  const playOnTv = untrack(() => new PlayOnTvTracker(session));
  $effect(() => () => playOnTv.stop());

  // Name only first-paint shelves eagerly. History and the full watchlist stay behind their lazy screen lease.
  const homeNamingRefs = $derived.by(() => {
    const view = overview;
    const continued = continueView;
    if (!view || !continued) return undefined;
    return [
      // Newest-watched first (`homeLibraryView.ts`), a tranche at a time: every series ever watched needs its layout
      // before Continue Watching knows whether it has a next episode, and an empty TMDB cache asked 404 of them before
      // a row of seven cards. As each tranche's layouts arrive they leave `needsShapes`, the set changes, and this pass
      // runs again on the next, behind the shelves.
      ...continued.needsShapes.slice(0, SHAPE_TRANCHE),
      ...continued.items.slice(0, continueNameLimit).map(({ title }) => title),
      ...view.watchlist.slice(0, watchlistNameLimit),
    ];
  });
  /**
   * The titles Home's ranking is seeded from, named in a pass of their own: the shelves don't show them, and an LG
   * with no TMDB answers kept held its shelves seven seconds for 132 lookups that were mostly these.
   */
  const seedNamingRefs = $derived(
    overview ? [...overview.seeds.watched, ...overview.seeds.watchlisted] : undefined,
  );
  const seedNamingSet = $derived(seedNamingRefs?.map(titleKey).sort().join(' '));
  /** The ranking's seeds are named: what the billboard's one personalised ranking sends to atlas. */
  let seedsNamed = $state(model === null);
  $effect(() => {
    if (!model || seedNamingSet === undefined || (session.kid && !atlasReady)) {
      seedsNamed = model === null;
      return;
    }
    // A later import page can replace Overview's seed set after the first tranche was named. Close the ranking gate
    // synchronously so that replacement cannot reuse the previous set's `true` before its own names have landed.
    seedsNamed = false;
    // After the shelves' own pass, so the shelves' lookups don't queue behind these.
    if (!shelvesReady) return;
    let disposed = false;
    const refs = untrack(() => seedNamingRefs!);
    void nameLibraryTitles(session, refs as TitleRef[]).finally(() => {
      if (!disposed) seedsNamed = true;
    });
    return () => {
      disposed = true;
    };
  });
  /**
   * The titles that pass names, as a set: it restarts only when they change. Every Continue Watching update is a new
   * view, and a position from another device only reorders it; on test/library.html five such updates restarted the
   * pass five times and sent the Worker five more `retainHomeContinue`s.
   */
  const homeNamingSet = $derived(homeNamingRefs?.map(titleKey).sort().join(' '));
  const continuePresent = $derived(!!continueView?.items.length);
  const watchlistPresent = $derived(!!overview?.watchlist.length);
  /** Unlike shelf visibility, ranking closes again while a replacement root's own first-paint titles are named. */
  let rankingHomeNamesReady = $state(model === null);
  /** What this page last told the Worker to keep about Continue Watching; it is sent again only when that changes. */
  let retainedSent: boolean | undefined;
  $effect(() => {
    // A baseline taken once from what is already named, before the set below is read: not an input to this pass.
    untrack(() => {
      if (shelfBaselinesCaptured || !overview || !continueView) return;
      const cachedPrefix = (refs: readonly TitleRef[]) => {
        let count = 0;
        for (const ref of refs) {
          if (!session.displayTitle(ref)) break;
          count++;
        }
        return count;
      };
      continueCachedPrefix = cachedPrefix(continueView.items.map(({ title }) => title));
      watchlistCachedPrefix = cachedPrefix(overview.watchlist);
      shelfBaselinesCaptured = true;
    });
    // A Kid's names pass atlas's age check, which fails closed until discovery has found atlas: a pass started
    // earlier names nothing, and is never asked again, so Home ranked its worlds without the Kid's history.
    if (!model || homeNamingSet === undefined || (session.kid && !atlasReady)) {
      shelvesReady = model === null;
      rankingHomeNamesReady = model === null;
      shelfPlan = null;
      return;
    }
    const plan = { continue: continuePresent, watchlist: watchlistPresent };
    let disposed = false;
    // Overview and Continue can now replace independently. Keep already-painted shelves up, but do not let ranking
    // reuse the previous roots' naming boundary while this replacement's own titles are still landing.
    rankingHomeNamesReady = false;
    if (untrack(() => shelfPlan === null)) shelvesReady = false;
    shelfPlan = plan;
    const refs = untrack(() => homeNamingRefs!);
    void nameLibraryTitles(session, refs as TitleRef[]).finally(() => {
      if (disposed) return;
      startupRenderPhase('home_shelves');
      shelvesReady = true;
      rankingHomeNamesReady = true;
      if (retainedSent === plan.continue) return;
      retainedSent = plan.continue;
      void model.retainHomeContinue(plan.continue).catch((error: unknown) => {
        // A route/profile replacement may close this model while its required roots are still opening. That old
        // frame has nothing left to retain and must not manufacture a warning after teardown.
        if (!disposed) warnKeep(error);
      });
    });
    return () => {
      disposed = true;
    };
  });
  $effect(() => {
    if (!model) return;
    let current = true;
    void model.retainedHomeContinue().then(
      (present) => {
        if (current) retainedContinue = present === true;
      },
      () => {},
    );
    return () => {
      current = false;
    };
  });

  // A dense cached prefix appears at once. A sparse cached tail stays behind its unnamed predecessors, preserving
  // shelf and keyboard order without turning one old cached title into a large burst of TMDB requests.
  const admitContinueNames = () => (continueNames += SHELF_TRANCHE);
  const admitWatchlistNames = () => (watchlistNames += SHELF_TRANCHE);

  // The Watchlist screen is the only owner of the potentially large history naming tail. The watchlist is named first,
  // and the history — every title ever watched, read and parsed in the library Worker title by title — only once
  // the billboard's first details have answered, since that answer comes from the same Worker. Named together, a long
  // history kept the billboard's description waiting behind it.
  let watchlistNamed = $state(false);
  let watchlistLead = $state(false);
  $effect(() => {
    const view = overview;
    if (!active || route.page !== 'watchlist' || !view) return;
    let current = true;
    void nameLibraryTitles(session, view.watchlist as TitleRef[]).finally(() => {
      if (current) watchlistNamed = true;
    });
    return () => {
      current = false;
    };
  });
  $effect(() => {
    const history = historyLease?.snapshot.value;
    const view = overview;
    if (!active || route.page !== 'watchlist' || !view || !history || !watchlistNamed) return;
    if (!watchlistLead && untrack(() => savedTitles.length)) return;
    const refs = history.items.map(({ title }) => title) as TitleRef[];
    // Paint the leading cards before asking the rest: one slow provider answer near the page's tail must not keep
    // every successful title in the Worker's bounded metadata reply off screen.
    void nameLibraryTitles(session, refs.slice(0, SHELF_TRANCHE)).then(() =>
      nameLibraryTitles(session, refs.slice(SHELF_TRANCHE)),
    );
  });

  const displayContinueEntry = (entry: ContinueItem): ContinueEntry | undefined => {
    const title = session.displayTitle(entry.title);
    return title
      ? {
          title,
          fraction: entry.fraction,
          ...(entry.episode ? { episode: entry.episode } : {}),
          ...(entry.upcoming ? { upcoming: entry.upcoming } : {}),
          ...(entry.seconds === undefined ? {} : { seconds: entry.seconds }),
          ...(entry.playing === undefined ? {} : { playing: entry.playing }),
          ...(entry.updatedAt === undefined ? {} : { at: entry.updatedAt }),
          ...(entry.liveEpisode === undefined ? {} : { liveEpisode: entry.liveEpisode }),
          ...(entry.liveFraction === undefined ? {} : { liveFraction: entry.liveFraction }),
          ...(entry.device === undefined ? {} : { device: entry.device }),
          ...(entry.deviceId === undefined ? {} : { deviceId: entry.deviceId }),
          ...(entry.here ? { here: true as const } : {}),
        }
      : undefined;
  };
  // Playback and title actions need every known resume point, including a directly opened title beyond Home's
  // staged shelf. Hydrate metadata once per immutable Continue view, then take the shelf's raw-prefix-equivalent
  // slice from that same pass rather than constructing every visible entry once for playback and again for its row.
  const continuePresentation = $derived.by(() => {
    if (profileActivity) {
      const entries = [...profileActivity.continueWatching];
      return { entries, shelf: entries };
    }
    const displayed = (continueView?.items ?? []).map(displayContinueEntry);
    const present = (entry: ContinueEntry | undefined): entry is ContinueEntry =>
      entry !== undefined;
    return {
      entries: displayed.filter(present),
      shelf: displayed.slice(0, continueNameLimit).filter(present),
    };
  });
  /** Atlas's release dates for the series this viewer follows (`airing.ts`). */
  const airings = $derived(airingStore(session.content));
  /**
   * The profile's explicit follows and the updates they bring (den-spec follows-v1), apart from the series den-core's
   * `new_episodes` infers for Coming up. Visitor has no library, so no follows. Reconciled on coming to the foreground
   * once Home has settled and when the follows change; never on a timer. A TV shows the row but follows nothing.
   */
  const updates = model
    ? new UpdatesStore(
        () => model.settings.value,
        untrack(() => session.content),
        untrack(() => airings),
      )
    : null;
  onDestroy(() => updates?.close());
  const followsKey = $derived(updates ? Object.keys(updates.follows).sort().join(',') : '');
  $effect(() => {
    void followsKey;
    if (!updates || !foreground || !initialHomeSettled || !atlas) return;
    void untrack(() => updates.reconcile());
  });
  const setFollow = (key: string, on: boolean) =>
    runCommand(model ? () => model.setFollow(key, on) : undefined);
  /** A title leaves "From titles you follow" once the viewer opens or plays it: its current events are read. */
  const readUpdates = (ids: string[] | undefined) => {
    if (ids?.length)
      model?.markUpdates(ids, 'read').catch((error) => console.error('updates read failed', error));
  };
  $effect(() => {
    if (!active || route.page !== 'title') return;
    const ids = updates?.unreadIds(route.type, route.id);
    untrack(() => readUpdates(ids));
  });
  /** Their library rows, to tell whether the viewer has started a released episode (`policy.released`). */
  let releasedViews = $state.raw(new Map<number, LibraryModelLease<TitleView>>());
  /** What the library says of each series this viewer might follow (`airing.ts` `newEpisodesRequest`). */
  const followFacts = $derived.by((): FollowFacts => {
    const series = (refs: ReadonlyArray<{ type: string; id: number }> | undefined) =>
      (refs ?? []).flatMap((ref) => (ref.type === 'tv' ? [ref.id] : []));
    const continuing = (profileActivity?.continueWatching ?? continueView?.items ?? []).flatMap(
      ({ title, episode, upcoming, fraction }) => {
        if (title.type !== 'tv' || !episode) return [];
        // The title view lists only episodes TMDB counts as aired, so a start on one atlas dated earlier shows as
        // Continue Watching's resume point instead.
        const row = releasedViews
          .get(title.id)
          ?.snapshot.value?.episodes.find(
            (item) => item.season === episode.season && item.episode === episode.episode,
          );
        return [
          {
            series: title.id,
            episode,
            upcoming: !!upcoming,
            fraction: Math.max(fraction ?? 0, row?.fraction ?? 0),
            watched: row?.watched ?? false,
          },
        ];
      },
    );
    // Marked Seen as a whole: the visitor's by its activity key (`tv:1399`), a library's from its overview.
    const seen = profileActivity
      ? [...profileActivity.watchedKeys].flatMap((key) =>
          key.startsWith('tv:') ? [Number(key.slice(3))] : [],
        )
      : series(overview?.watched);
    return {
      watchlist: series(profileActivity ? profileActivity.watchlist : overview?.watchlist),
      continuing,
      caughtUp: series(continueView?.caughtUp),
      seen,
      dismissed: series(continueView?.dismissed),
    };
  });
  /** Ticks while Home is open so released episodes are looked for again (`NewEpisodes` holds each to `RECHECK_MS`). */
  let airingTick = $state(0);
  /**
   * den-core's answer (`new_episodes`, in the content Worker): who might be followed and who is, each followed series'
   * fresh release and new episode, and Coming up. Asked again whenever the facts, the dates or the day change.
   */
  let policy = $state.raw<ContentNewEpisodes | null>(null);
  $effect(() => {
    void airingTick;
    const request = newEpisodesRequest(followFacts, airings.all);
    let current = true;
    void session.content.query({ kind: 'new.episodes', ...request }).then(
      ({ answer }) => {
        if (current) policy = answer;
      },
      () => {},
    );
    return () => {
      current = false;
    };
  });
  /** Every series that might be followed: their release dates are asked for while Home is open, and again as each
   * answer's hour runs out. */
  const followCandidateSeries = $derived([...(policy?.candidates ?? [])].sort((a, b) => a - b));
  const followedKey = $derived(followCandidateSeries.join(','));
  let airingLoaded = $state(false);
  $effect(() => {
    void followedKey;
    const ids = untrack(() => followCandidateSeries);
    // Asked once the session has found its atlas: before that the worker has nowhere to ask.
    if (!active || !atlas || !ids.length) return;
    const store = untrack(() => airings);
    // Advance after the refresh even when its value is unchanged: a profile transition can give this store the dates
    // before the active library's shapes settle, and that authority still needs one observation after the refresh.
    const refresh = () =>
      void store.follow(ids.map((tmdb) => ({ tmdb }))).finally(() => {
        airingLoaded = true;
        airingTick++;
      });
    refresh();
    const timer = setInterval(refresh, 5 * 60_000);
    return () => clearInterval(timer);
  });
  /** Each followed series' episode out within den-core's window, whatever the viewer's standing on it. */
  const releasedEpisodes = $derived(policy?.released ?? []);
  const releasedKey = $derived(releasedEpisodes.map(({ series }) => series).join(','));
  $effect(() => {
    void releasedKey;
    const library = model;
    const wanted = untrack(() => releasedEpisodes);
    if (!library || !wanted.length) return;
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- Replaced whole on each change of the released set.
    const leases = new Map<number, LibraryModelLease<TitleView>>();
    for (const { series } of wanted) leases.set(series, library.title({ type: 'tv', id: series }));
    releasedViews = leases;
    return () => {
      for (const lease of leases.values()) lease.release();
      if (releasedViews === leases) releasedViews = new Map();
    };
  });
  /** Which released episodes have sources. Confirmed episodes persist across refreshes in `localStorage`. */
  const newEpisodesStorage = (() => {
    try {
      return globalThis.localStorage;
    } catch {
      return undefined;
    }
  })();
  const newEpisodes = new NewEpisodes(Date.now, newEpisodesStorage);
  onDestroy(() => newEpisodes.retain());
  /**
   * den-core's new episodes, each as the episode that plays: the viewer's Continue Watching entry, which is the released
   * one itself week to week and where they are in a season that came out at once (S2E1, never the finale). It is what
   * is searched for, and what the billboard and the row name. Only those whose library row has been read.
   */
  const unstartedEpisodes = $derived(
    (policy?.new ?? []).flatMap(({ series, season, episode }): NewEpisode[] => {
      const view = releasedViews.get(series)?.snapshot.value;
      // Both reads are needed to say it is unstarted: an unread one is no evidence, and searching on it is wasted.
      // A followed series' view lists its watched episodes once the library knows its layout; before that, neither it
      // nor Continue Watching can say whether the new one was started.
      if (!view || !view.episodes.length || (!profileActivity && !continueView)) return [];
      return [{ series, season, episode }];
    }),
  );
  let newEpisodesVersion = $state(0);
  const SEARCH_SETTLE_MS = 2_000;
  $effect(() => {
    void airingTick;
    const candidates = unstartedEpisodes;
    newEpisodes.retain(candidates);
    const library = downloadsModel;
    if (!active || route.page !== 'library') {
      newEpisodes.retain();
      return;
    }
    if (!library || !candidates.length) return;
    const claimed: Array<[NewEpisode, NewEpisodeClaim]> = [];
    for (const episode of candidates) {
      const claim = newEpisodes.claim(episode);
      if (claim) claimed.push([episode, claim]);
    }
    if (!claimed.length) return;
    void (async () => {
      // Continue Watching is published a moment after the layout that lets it name a resume point: let it land, then
      // search only what is still unstarted. Nothing waits on this search.
      await new Promise((resolve) => setTimeout(resolve, SEARCH_SETTLE_MS));
      const check = async (released: NewEpisode, claim: NewEpisodeClaim) => {
        if (
          !newEpisodes.owns(claim) ||
          !untrack(() => unstartedEpisodes).some(
            (one) => NewEpisodes.key(one) === NewEpisodes.key(released),
          )
        )
          return null;
        const imdb = (
          await session.content.query({
            kind: 'title.external-id',
            title: { type: 'tv', id: released.series },
          })
        ).imdbId;
        if (!newEpisodes.owns(claim) || imdb.state !== 'ready') return null;
        // A followed series need not be on any shelf, so its slide and card may still need a name.
        if (!session.displayTitle({ type: 'tv', id: released.series }))
          await nameLibraryTitles(session, [{ type: 'tv', id: released.series }]);
        if (!newEpisodes.owns(claim)) return null;
        const title = session.displayTitle({ type: 'tv', id: released.series });
        if (!title) return null;
        const date = airingEpisode(
          airings.get(released.series),
          released.season,
          released.episode,
        )?.date;
        return recheckEpisode(
          library,
          imdb.value,
          released.season,
          { number: released.episode, name: '', ...(date ? { airDate: date } : {}) },
          title,
        );
      };
      const CHECK_CONCURRENCY = 4;
      let anyUpdated = false;
      for (let at = 0; at < claimed.length; at += CHECK_CONCURRENCY) {
        const batch = claimed.slice(at, at + CHECK_CONCURRENCY);
        const results = await Promise.all(
          batch.map(async ([released, claim]) => ({
            released,
            claim,
            checked: await check(released, claim).catch(() => null),
          })),
        );
        for (const { released, claim, checked } of results) {
          // Only an authoritative source count consumes the throttle. A stale owner cannot publish it.
          if (typeof checked !== 'number' || !newEpisodes.settle(claim, checked)) {
            newEpisodes.settle(claim);
            continue;
          }
          if (checked) availability.confirm({ type: 'tv', id: released.series }, released, true);
          anyUpdated = true;
        }
      }
      if (anyUpdated) newEpisodesVersion++;
    })();
  });
  /** Released, unstarted, and with sources: the billboard's first slide and the head of Continue Watching. */
  const newEpisodeList = $derived.by(() => {
    void newEpisodesVersion;
    if (!profileActivity && !continueView) return [];
    return (policy?.new ?? []).flatMap(({ series, season, episode }): NewEpisode[] => {
      const next = { series, season, episode };
      if (!newEpisodes.has(next)) return [];
      const view = releasedViews.get(series)?.snapshot.value;
      if (view) {
        const row = view.episodes.find(
          (item) => item.season === season && item.episode === episode,
        );
        if (row && (row.watched || row.fraction > 0)) return [];
      }
      return [next];
    });
  });
  /**
   * The resume points playback and title actions act on. A series waiting for an episode not out yet has none: it is
   * on the shelf (`continueShelfEntries`), captioned with the day, and opens its page.
   */
  const continueEntries = $derived(
    withNewEpisodes(continuePresentation.entries, newEpisodeList).filter(
      (entry) => !entry.upcoming,
    ),
  );
  const continueShelfEntries = $derived(
    withNewEpisodes(continuePresentation.shelf, newEpisodeList),
  );
  /** The billboard's lead slides: each new episode's series, "New episode · S2E1" with Play. */
  const newEpisodeSlides = $derived(
    newEpisodeList.flatMap((released): RecommendedTitle[] => {
      const title = session.displayTitle({ type: 'tv', id: released.series });
      return title
        ? [{ ...title, newEpisode: { season: released.season, episode: released.episode } }]
        : [];
    }),
  );

  // Every poster marks what the library says of its title: seen, on the watchlist, or being watched.
  $effect(() =>
    libraryStandings.set(
      profileActivity ? new Map(profileActivity.standings) : overviewPresentation.standings,
    ),
  );
  // And a series poster says how many seasons it has, where the library already holds its layout.
  $effect(() => libraryShapes.set(session.shapes));
  // A series poster's fade asks about its new episode, else its Continue Watching entry, else S1E1.
  $effect(() => availability.follow(continuePresentation.entries, newEpisodeList));
  $effect(() => () => {
    libraryStandings.set(new Map());
    libraryShapes.set(new Map());
    availability.follow([], []);
    blockedTitles.reset();
  });

  /**
   * The clock a Continue Watching card shows while its title plays on some device. It ticks each second only
   * while something is playing, and meanwhile the library is pulled faster, so each push from the device shows
   * soon after den-edge has it (`livePosition.ts`).
   */
  let now = $state(Date.now());
  let foreground = $state(!document.hidden);
  $effect(() => {
    const visible = () => {
      foreground = !document.hidden;
      if (foreground) now = Date.now();
    };
    document.addEventListener('visibilitychange', visible);
    return () => document.removeEventListener('visibilitychange', visible);
  });
  // Each title's latest write as seen on the pull before, so one that did not move the position reads as paused.
  let sightings = new Map<string, Sighting>();
  const sighted = $derived.by(() => {
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- Built whole on each pull and never mutated after; the derived is what reacts.
    const next = new Map<string, Sighting>();
    for (const entry of continueEntries) {
      const key = titleKey(entry.title);
      const sighting = sight(sightings.get(key), entry);
      if (sighting) next.set(key, sighting);
    }
    sightings = next;
    return next;
  });
  // A paused title keeps the fast pull too: its player is still open, and playing again should show soon. This
  // device's own playback is not one: its writes are already here, and the pull would only race its player.
  const playingElsewhere = $derived(
    continueEntries.some((entry) => {
      const sighting = !entry.here && sighted.get(titleKey(entry.title));
      return !!sighting && recent(sighting, now);
    }),
  );
  const playingAnywhere = $derived([...sighted.values()].some((sighting) => recent(sighting, now)));
  // While this browser's player is open the library service pauses its maintenance, as the TV pauses its polls.
  $effect(() => {
    session.playerOpen = playing !== null;
  });
  $effect(() => () => (session.playerOpen = false));
  $effect(() => {
    session.live = playingElsewhere || playOnTv.active;
    if (!playingAnywhere || !foreground || playing !== null) return;
    // Four times a second, not once: the clock's seconds don't line up with this timer's, so a one-second tick that
    // lands a little late skips a second and the next shows it twice.
    const timer = setInterval(() => (now = Date.now()), 250);
    return () => clearInterval(timer);
  });
  // Fed to the "Play on TV" tracker on every pull, so it can notice a fresh position without a poll of its own.
  $effect(() => playOnTv.observe(continueEntries));
  // Durable downloads live on Hearth (hearth-jobs-v1); Home renders active/queued/wanted + recently completed jobs.
  const downloading = $derived.by(() => {
    const items = hearthJobs?.items ?? [];
    return [
      ...items.filter(
        ({ state }) => state === 'active' || state === 'queued' || state === 'wanted',
      ),
      ...items.filter(({ state }) => state === 'completed'),
    ];
  });
  const downloadsHeading = $derived(
    downloading.some(({ state }) => state !== 'completed') ? 'Downloading' : 'Downloads',
  );
  const liveSeconds = (entry: ContinueEntry) => {
    const sighting = sighted.get(titleKey(entry.title));
    return sighting && livePosition(sighting, now);
  };
  const liveClock = (entry: ContinueEntry) => {
    const at = liveSeconds(entry);
    return at === undefined ? undefined : timecode(at);
  };
  /** The household's TVs that take playback commands, the one used last first. */
  const tvs = $derived(householdTvs(householdModel?.devices.value?.devices));
  /** The open title's Continue Watching entry: the one Home's row shows, which the title page plays from too. */
  const pageContinue = $derived.by(() => {
    const opening = page;
    return (
      opening &&
      continueEntries.find(({ title }) => title.type === opening.type && title.id === opening.id)
    );
  });
  /**
   * The open title's clock, as its Continue Watching card shows it, which episode for a series, the device it plays
   * on, and how far in.
   */
  const pageLive = $derived.by(() => {
    const entry = pageContinue;
    const sighting = entry && sighted.get(titleKey(entry.title));
    const controlling =
      !!entry?.deviceId && tvs.some((tv) => tv.id === entry.deviceId && tv.controls);
    const playingAt = sighting && livePosition(sighting, now);
    // A paused TV can be resumed for ten minutes after its last exact position. This does not extend the moving
    // clock: the listening probe and the receiver's exact-title/episode check still decide whether Resume lands.
    const at =
      playingAt ??
      (controlling && sighting && resumable(sighting, now) ? sighting.seconds : undefined);
    if (!entry || at === undefined) return undefined;
    const positionFraction = entry.liveFraction ?? entry.fraction;
    return {
      clock: timecode(at),
      episode: entry.liveEpisode ?? entry.episode,
      device: entry.device,
      deviceId: entry.deviceId,
      active: !!sighting && recent(sighting, now),
      playing: playingAt !== undefined,
      fraction: positionFraction,
    };
  });

  // A route the viewer chose is foreground work. This removes it from the idle tail, or joins the exact pending
  // request when an idle slot got there first.
  $effect(() => {
    const opening = page;
    if (active && opening && model) void promoteLibraryTitle(session, opening);
  });

  // A screen Home doesn't draw loads when this page is it (`screens.svelte.ts`).
  $effect(() => {
    if (page) void DetailScreen.load();
    else if (route.page === 'person') void PersonScreen.load();
    else if (route.page === 'search') void SearchScreen.load();
    else if (route.page === 'people') void PeopleScreen.load();
    else if (route.page === 'downloads') void DownloadsScreen.load();
    else if (route.page === 'service') void ServiceScreen.load();
    else if (route.page === 'watchlist') void WatchlistScreen.load();
    else if (route.page === 'addon') void AddonDetailScreen.load();
  });
  $effect(() => {
    if (playing) void PlayerScreen.load();
  });
  const pageRows = $derived.by(() => {
    const opening = page;
    if (!opening) return { row: undefined, episodes: new Map() };
    const title = session.displayTitle(opening) ?? { ...opening, title: '' };
    if (profileActivity) return profileActivity.rows(title);
    return titleViewRows(title, titleLease?.snapshot.value);
  });
  const pageRow = $derived(pageRows.row);
  const pageEpisodes = $derived(pageRows.episodes);

  // Transient messages and playback belong to the active page.
  $effect(() => {
    failure = null;
    notice = null;
    if (!active) playing = null;
  });

  function remember(title: Title) {
    session.rememberTitle(title);
  }

  async function runCommand(
    work: (() => Promise<{ delivery: 'synced' | 'queued' | 'local' }>) | undefined,
    title?: Title,
  ): Promise<boolean | undefined> {
    if (!work) return;
    if (title) remember(title);
    busy = true;
    failure = null;
    try {
      const result = await work();
      if (result.delivery === 'queued')
        notice =
          'Saved on this device. Waiting to sync—keep this browser’s data until it reconnects.';
      return true;
    } catch (error) {
      console.error('library command failed', error);
      failure = SAVE_FAILED;
      return false;
    } finally {
      busy = false;
    }
  }

  /** A title's row as last read, for the billboard's Watchlist and Seen. */
  const rowOf = (title: Title) => profileActivity?.row(title) ?? overviewTitles?.row(title);
  const billboardRowOf = __DEN_TV__ ? undefined : rowOf;

  /** A press on a billboard slide: the slide says when it didn't save, so the page doesn't say it again. */
  async function fromSlide(write: Promise<boolean | undefined>) {
    const saved = await write;
    failure = null;
    return saved;
  }

  /**
   * A press on the title page's own actions. They show the new state at once and take it back when the write fails,
   * so the word for it goes on the page toast, where it is seen whatever the page has scrolled to.
   */
  async function fromPage(write: Promise<boolean | undefined>) {
    const saved = await write;
    if (saved === false) session.notify(SAVE_FAILED);
    return saved;
  }

  let activityCaptureTail: Promise<void> = Promise.resolve();

  function queueLibraryActivity(title: Title, emit: (imdbId: string) => void): void {
    const service = addonActivity;
    const profileId = activityProfileId;
    if (!service || !profileId || !service.hasEnabledAddon(profileId, 'library')) return;
    const restricted = session.restricted;
    const region = detailPrefs.region;
    const ceiling = detailPrefs.ceiling;
    const content = session.content;
    activityCaptureTail = activityCaptureTail
      .then(async () => {
        if (restricted) {
          const blocked = await playGuard(title, { content, region, ceiling, restricted });
          if (blocked) return;
        }
        let imdbId = title.imdbId;
        if (!imdbId || !/^tt\d+$/.test(imdbId)) {
          const answer = await content
            .query({ kind: 'title.external-id', title: { type: title.type, id: title.id } })
            .catch(() => null);
          imdbId = answer?.imdbId.state === 'ready' ? answer.imdbId.value : undefined;
        }
        if (!imdbId || !/^tt\d+$/.test(imdbId)) return;
        emit(imdbId);
      })
      .catch(() => {});
  }

  const toggleWatchlist = async (title: Title, on: boolean) => {
    const ok = await runCommand(
      profileActivity
        ? () => profileActivity.setWatchlisted(title, on)
        : model
          ? () => (on ? model.addToWatchlist(title) : model.removeFromLibrary(title))
          : undefined,
      title,
    );
    if (ok) {
      const profileId = activityProfileId;
      const service = addonActivity;
      const mutationId = makeActivityId();
      if (service && profileId) {
        queueLibraryActivity(title, (imdbId) => {
          const target = tmdbActivityTarget({ mediaType: title.type, tmdbId: title.id, imdbId });
          if (!target) return;
          service.capture({
            eventId: `${mutationId}:${on ? 'save' : 'remove'}`,
            profileId,
            kind: on ? 'save' : 'remove',
            target,
            policyAllowed: true,
          });
        });
      }
    }
    return ok;
  };
  const setReaction = (title: Title, reaction: 'seen' | 'dislike' | 'like' | 'love' | null) =>
    runCommand(
      profileActivity
        ? () => profileActivity.setReaction(title, reaction)
        : model
          ? () => model.setReaction(title, reaction)
          : undefined,
      title,
    );

  /**
   * Off Continue Watching. Not an action the trackers hear about — nothing about what was watched changed, and the
   * TV's own dismissal sends nothing either — so the row itself is written rather than a tracker event, which the
   * sync policy doesn't capture for this change and `act` would then drop.
   */
  async function dismiss(title: Title) {
    return runCommand(
      profileActivity
        ? () => profileActivity.setContinueDismissed(title, true)
        : model
          ? () => model.setContinueDismissed(title, true)
          : undefined,
      title,
    );
  }

  /** Undoes `dismiss` — the poster menu's "Remove from Continue Watching" offers this in its toast. */
  async function restore(title: Title) {
    return runCommand(
      profileActivity
        ? () => profileActivity.setContinueDismissed(title, false)
        : model
          ? () => model.setContinueDismissed(title, false)
          : undefined,
      title,
    );
  }

  /**
   * Unlike every other library write here, this one has no toast of its own (den-edge#258): the episode row
   * that triggered it is usually far below the hero where `failure` renders, so a refusal was invisible — the
   * press looked like it did nothing, because from here down the page nothing visibly did. `session.notify`
   * puts the same word where the press happened, as the poster ⋯ menu's own writes already do.
   */
  async function markEpisodeSeen(title: Title, season: number, episode: number, seen: boolean) {
    const ok = await runCommand(
      profileActivity
        ? () => profileActivity.setEpisodeWatched(title, season, episode, seen)
        : model
          ? () => model.setEpisodeWatched({ type: 'tv', id: title.id, season, episode }, seen)
          : undefined,
      title,
    );
    if (!ok) session.notify(SAVE_FAILED);
    else if (addonActivity && activityProfileId) {
      const service = addonActivity;
      const profileId = activityProfileId;
      const mutationId = makeActivityId();
      queueLibraryActivity(title, (imdbId) => {
        const target = tmdbActivityTarget({
          mediaType: 'tv',
          tmdbId: title.id,
          imdbId,
          season,
          episode,
        });
        if (!target) return;
        service.capture({
          eventId: `${mutationId}:${seen ? 'watched' : 'unwatched'}`,
          profileId,
          kind: seen ? 'watched' : 'unwatched',
          target,
          policyAllowed: true,
        });
      });
    }
    return ok;
  }

  /** Same regular-season/last-aired expansion as DenKit.SeriesProgress.airedEpisodes. */
  async function setSeen(title: Title, seen: boolean) {
    if (!model && !profileActivity) return;
    try {
      if (title.type === 'tv' && !profileActivity) {
        if (!session.shapes.has(titleKey(title))) await promoteLibraryTitle(session, title);
        const shape = session.shapes.get(titleKey(title));
        if (!shape) {
          failure = 'Couldn’t load the episodes. Nothing was marked Seen.';
          return false;
        }
      }
      const ok = await runCommand(
        profileActivity
          ? () => profileActivity.setWatched(title, seen)
          : () => model!.setWatched(title, seen),
        title,
      );
      if (ok && addonActivity && activityProfileId) {
        const service = addonActivity;
        const profileId = activityProfileId;
        const mutationId = makeActivityId();
        queueLibraryActivity(title, (imdbId) => {
          const target = tmdbActivityTarget({ mediaType: title.type, tmdbId: title.id, imdbId });
          if (!target) return;
          service.capture({
            eventId: `${mutationId}:${seen ? 'watched' : 'unwatched'}`,
            profileId,
            kind: seen ? 'watched' : 'unwatched',
            target,
            policyAllowed: true,
          });
        });
      }
      return ok;
    } catch {
      failure = SAVE_FAILED;
      return false;
    }
  }

  /**
   * Mark a whole season, in one write rather than one per episode.
   *
   * `markEpisodeSeen` seals, stores and posts once per call, so a ten-episode season through it is twenty
   * requests and ten records in this browser's storage — which `pendingActions` then scans. `writeActions`
   * seals them together, keeps them as one record and delivers them in batches, which is what marking a
   * whole series already does.
   *
   * The title's own row is deliberately left alone. A season is not the series, and the series-wide
   * un-mark works by `episodesReset`, which cannot say "this season only".
   */
  async function markSeasonSeen(title: Title, season: number, episodes: number[], seen: boolean) {
    if (!episodes.length) return;
    const tv = title.type === 'tv' ? { type: 'tv' as const, id: title.id } : null;
    const ok = await runCommand(
      profileActivity
        ? () => profileActivity.setSeasonWatched(title, season, episodes, seen)
        : model && tv
          ? () => model.setSeasonWatched(tv, season, episodes, seen)
          : undefined,
      title,
    );
    if (ok && tv && addonActivity && activityProfileId) {
      const service = addonActivity;
      const profileId = activityProfileId;
      const mutationId = makeActivityId();
      const ordered = [...episodes];
      queueLibraryActivity(title, (imdbId) => {
        const targets = ordered
          .map((episode) =>
            tmdbActivityTarget({ mediaType: 'tv', tmdbId: title.id, imdbId, season, episode }),
          )
          .filter((item): item is NonNullable<typeof item> => item !== null);
        if (!targets.length) return;
        service.captureVideos({
          mutationId,
          profileId,
          kind: seen ? 'watched' : 'unwatched',
          targets,
          policyAllowed: true,
        });
      });
    }
    return ok;
  }

  /**
   * Start the title on the household TV `tvId`, as the TV's own Play would — it picks the source. Sent to that TV's
   * household queue (den-spec inbox-v1 §5), so no pairing with the TV is needed: holding the library is enough.
   *
   * Undefined while the library lists no TV that takes plays.
   *
   * Feedback from here on is the bottom toast (`playOnTv`), not `notice` — the press can be far from where
   * `notice` shows (an `EpisodeCard` up the page), and the toast is where it is seen.
   */
  const play = $derived(
    policyReady && tvs.length
      ? async (tvId: string, title: Title, season?: number, episode?: number) => {
          const tv = tvs.find((candidate) => candidate.id === tvId);
          if (!tv) return;
          readUpdates(updates?.unreadIds(title.type, title.id));
          busy = true;
          failure = null;
          const blocked = await playGuard(title, {
            content: session.content,
            region: detailPrefs.region,
            ceiling: detailPrefs.ceiling,
            restricted: session.restricted,
            signal: playSignal,
          });
          if (playStopped()) return;
          if (blocked) {
            busy = false;
            failure = blocked;
            session.notify(blocked);
            return;
          }
          const queue = await householdQueue(tv.play);
          if (playStopped()) return;
          // A TV that reports play results seals them under the envelope's id (den-spec play-results-v1 §1), and one
          // that was not listening is being woken, or needs Den opened.
          const id = tv.results ? hex(crypto.getRandomValues(new Uint8Array(16))) : undefined;
          const listening = tv.results ? await tvListening(queue) : null;
          if (playStopped()) return;
          const sealed = await sendToTV(
            queue,
            {
              type: 'play',
              tmdbId: title.id,
              mediaType: title.type,
              title: title.title,
              season,
              episode,
            },
            undefined,
            id ? { id } : {},
          );
          if (playStopped()) return;
          busy = false;
          if (sealed)
            playOnTv.start(
              queue,
              sealed,
              tv.name,
              { type: title.type, id: title.id },
              id
                ? { id, listening, retry: () => playAgain(tvId, title, season, episode) }
                : undefined,
            );
          else
            failure = i18n.format(
              'error.couldntReachDevice',
              'Couldn’t reach {device}. Check that this device is online.',
              { device: tv.name },
            );
        }
      : undefined,
  );

  /** The toast's "Try again": a new request with a new id, never the old one sent again (play-results-v1 §7). */
  function playAgain(tvId: string, title: Title, season?: number, episode?: number): void {
    void play?.(tvId, title, season, episode);
  }

  /** Transport the exact title/episode represented by the live widget. Old commands cannot affect a replacement. */
  async function transport(action: 'play' | 'pause' | 'skip', offsetSeconds?: number) {
    const live = pageLive;
    const opening = page;
    const intended = live?.deviceId
      ? tvs.find((candidate) => candidate.id === live.deviceId && candidate.controls)
      : undefined;
    if (!intended || !live || !opening || (action !== 'play' && !live.active)) return false;
    // The latest position can briefly name a TV whose Den app was replaced by another HDMI/input app, while a
    // second Den TV continues the same title off-screen. Prefer the exact writer when it is listening; otherwise
    // route to the one awake command-capable receiver. The title/episode guard at that receiver remains decisive.
    const candidates = [intended, ...tvs.filter((tv) => tv.controls && tv.id !== intended.id)];
    const probed = await Promise.all(
      candidates.map(async (tv) => {
        const queue = await householdQueue(tv.play);
        return { tv, queue, listening: await tvListening(queue) };
      }),
    );
    const selected = listeningTransportTv(probed);
    const receiver = selected && probed.find(({ tv }) => tv === selected);
    if (!receiver) return false;
    if (selected.id !== intended.id)
      session.notify(`Controlling ${selected.name}, where Den is open`);
    const sent = await sendToTV(receiver.queue, {
      type: 'transport',
      action,
      tmdbId: opening.id,
      mediaType: opening.type,
      season: live.episode?.season,
      episode: live.episode?.episode,
      ...(action === 'skip' ? { offsetSeconds } : {}),
    });
    if (!sent) return false;
    return true;
  }

  /**
   * Play in this browser, through den-remux: needs scout, for the release, and TMDB, for its IMDb id. A series with
   * no episode named picks up where Continue Watching would, or starts at the beginning. False when the parental guard
   * refused it.
   */
  const playHere = $derived(
    policyReady && scout && (scout.playback || remux !== null)
      ? async (
          title: Title,
          season?: number,
          episode?: number,
          filename?: string,
          allowCinema = false,
        ) => {
          readUpdates(updates?.unreadIds(title.type, title.id));
          const blocked = await playGuard(title, {
            content: session.content,
            region: detailPrefs.region,
            ceiling: detailPrefs.ceiling,
            restricted: session.restricted,
            signal: playSignal,
          });
          if (playStopped()) return false;
          if (blocked) {
            failure = blocked;
            session.notify(blocked);
            return false;
          }
          if (title.type === 'tv' && (season === undefined || episode === undefined)) {
            const up = continueEntries.find((e) => titleKey(e.title) === titleKey(title))?.episode;
            playerAddress({ title, ...(up ?? { season: 1, episode: 1 }), allowCinema });
          } else {
            playerAddress({ title, season, episode, filename, allowCinema });
          }
          return true;
        }
      : undefined,
  );

  /**
   * The Play on TV request this TV is starting, whose sender waits to hear how it went (den-spec play-results-v1 §4):
   * `preparing` once it is taken, then `playing` when the player made for it reports playing, or `failed` and why.
   */
  let remotePlay: { id: string; push: PlayRequest; failed: boolean } | null = null;

  /**
   * Tell the pending request's sender its last word and stop waiting on it; `push` settles only that request's, if it
   * is still pending. A failure the player already reported is not said twice.
   */
  function settleRemotePlay(result: Omit<PlayResult, 'at'>, push?: PlayRequest) {
    const pending = remotePlay;
    if (!pending || (push && pending.push !== push)) return;
    remotePlay = null;
    if (result.state !== 'failed' || !pending.failed) void reportResult(pending.id, result);
  }

  /** Whether `target`, about to play or playing, is the pending request's title (and episode, when it named one). */
  function isRemotePlay(target: Target): boolean {
    const push = remotePlay?.push;
    return (
      !!push &&
      target.title.type === push.mediaType &&
      target.title.id === push.tmdbId &&
      (push.episode === undefined ||
        (target.season === push.season && target.episode === push.episode))
    );
  }

  /**
   * The player shows `failure` for `target`: no source of any kind, or another failure. Said once, and the request stays
   * pending, so a source the viewer picks next in the same player can still report `playing` (play-results-v1 §3).
   */
  function remotePlayFailed(target: Target, failure: string) {
    const pending = remotePlay;
    if (!pending || pending.failed || !isRemotePlay(target)) return;
    pending.failed = true;
    const noSource = ['none', 'sourceUnavailable', 'noCopy', 'source', 'imdb'].includes(failure);
    void reportResult(pending.id, { state: 'failed', reason: noSource ? 'no_source' : 'failed' });
  }

  /** The player made for `target` reports playing: the pending request's only evidence that it started. */
  function remotePlayStarted(target: Target) {
    if (isRemotePlay(target)) settleRemotePlay({ state: 'playing' });
  }

  /**
   * Start a play sent from another device as this TV's own Play would, through `playHere` and its parental guard.
   * Nobody at the TV asked, so a refusal is not offered a PIN: the guard's message says why.
   */
  async function startPushed(push: PlayRequest, signal?: AbortSignal) {
    if (push.id) {
      settleRemotePlay({ state: 'failed', reason: 'superseded' });
      remotePlay = { id: push.id, push, failed: false };
      void reportResult(push.id, { state: 'preparing' });
    }
    // A TV opened to take this play may still be finding its sources: give that a moment, well inside the play's two
    // minutes, before saying there is none.
    for (let waited = 0; !untrack(() => playHere) && waited < 15_000; waited += 500) {
      await abortableDelay(500, playSignal, signal);
      if (playStopped(signal)) return settleRemotePlay({ state: 'failed', reason: 'failed' }, push);
    }
    const start = untrack(() => playHere);
    if (playStopped(signal)) return settleRemotePlay({ state: 'failed', reason: 'failed' }, push);
    if (!start) {
      session.notify(`No playable source for “${push.title}”`);
      settleRemotePlay({ state: 'failed', reason: 'no_source' }, push);
      return;
    }
    const title = { type: push.mediaType, id: push.tmdbId, title: push.title };
    if (!(await start(title, push.season, push.episode))) {
      // Refused by the parental guard, unless the page retired under it.
      const reason = playStopped(signal) ? 'failed' : 'not_allowed';
      return settleRemotePlay({ state: 'failed', reason }, push);
    }
    if (playStopped(signal)) return;
    session.notify(push.title ? `Starting “${push.title}”…` : 'Starting…');
    void householdModel
      ?.markPlayed()
      .catch((error: unknown) => console.warn('den: could not record the play', error));
  }

  // Hosted webOS and packaged Tizen TVs take the plays and transport commands any device holding the library sends
  // them (den-spec inbox-v1 §5). An ordinary browser is a controller only and drains neither.
  let personalizedRankingReady = false;
  $effect(() => {
    if (!__DEN_TV__) return;
    const stop = new AbortController();
    let unregister: (() => void) | undefined;
    void import('./lib/householdPlays').then(async ({ playKeyFor, receiveTv, startPlaysWith }) => {
      const libraryKey = session.household.identity.libraryKey;
      if (!libraryKey) return;
      await playKeyFor(libraryKey).catch(() => undefined);
      if (stop.signal.aborted) return;
      // An assistant's play on this TV's lane (RoutedLibrary) starts here too: a trailer as the title page's.
      unregister = startPlaysWith(async (play) => {
        if (play.trailer) {
          // The title page's trailer reports no start of its own yet: its requester hears `preparing`, then
          // unconfirmed (play-results-v1 §6).
          if (play.id) void reportResult(play.id, { state: 'preparing' });
          navigate(
            titleHref({ type: play.mediaType, id: play.tmdbId, title: play.title, trailer: true }),
          );
        } else await startPushed(play, stop.signal);
      });
      return receiveTv(
        {
          play: (play) => startPushed(play, stop.signal),
          stale: (push) => session.notify(`Ignored an old “Play on TV” for “${push.title}”`),
          transport: (command) => {
            const target = untrack(() => playing);
            const controls = untrack(() => tvControls);
            if (
              Math.abs(Date.now() - command.sentAt) > 120_000 ||
              !target ||
              target.title.type !== command.mediaType ||
              target.title.id !== command.tmdbId ||
              target.season !== command.season ||
              target.episode !== command.episode ||
              !controls
            )
              return;
            if (command.action === 'play') controls.play();
            else if (command.action === 'pause') controls.pause();
            else controls.seekBy(command.offsetSeconds ?? 0);
          },
        },
        stop.signal,
      );
    });
    return () => {
      stop.abort();
      unregister?.();
    };
  });

  function closePlayer() {
    // Closed before it played: the request it was opened for did not start.
    settleRemotePlay({ state: 'failed', reason: 'failed' });
    playing = null;
    if (route.page === 'title' && route.play)
      navigate(
        titleHref({
          type: route.type,
          id: route.id,
          season: route.season,
          episode: route.episode,
        }),
        true,
      );
  }

  function requestPlaybackReceiptHandoff() {
    // Player has already emitted its exact terminal receipt and released playback resources. Keep the viewer on the
    // title until that receipt is durably acknowledged, or until the visible recovery explicitly leaves it unsaved.
    playbackReceiptHandoffPending = playbackIntent;
  }

  // The poster ⋯ menu (den-edge#236): the same handlers above, reached by context rather than threaded as
  // props through every row and page that draws a `PosterCard`. A write it makes announces its result through
  // the page toast, the one `ProfileSession.notify` already shows for other library news.
  setToastContext((message, undo) => session.notify(message, { undo }));
  setContentServiceContext(untrack(() => session.content));
  function menuToast(
    ok: boolean | undefined,
    success: string,
    undo?: { label: string; run: () => void },
  ) {
    if (ok) session.notify(success, { undo });
    else if (ok === false) session.notify(SAVE_FAILED);
  }
  setTitleActionsContext({
    get libraryOpen() {
      return model !== null || profileActivity !== null;
    },
    get busy() {
      return busy;
    },
    rowOf,
    resumeOf: (title) =>
      title.type === 'tv'
        ? continueEntries.find((e) => titleKey(e.title) === titleKey(title))?.episode
        : undefined,
    toggleWatchlist: (title, on) => {
      void toggleWatchlist(title, on).then((ok) =>
        menuToast(
          ok,
          on
            ? i18n.format('notice.addedWatchlist', 'Added “{value}” to your watchlist', {
                value: title.title,
              })
            : i18n.format('notice.removedWatchlist', 'Removed “{value}” from your watchlist', {
                value: title.title,
              }),
          on ? undefined : { label: 'Undo', run: () => void toggleWatchlist(title, true) },
        ),
      );
    },
    toggleSeen: (title, seen) => {
      void setSeen(title, seen).then((ok) =>
        menuToast(
          ok,
          seen
            ? i18n.format('notice.markedSeen', 'Marked “{value}” as seen', { value: title.title })
            : i18n.format('notice.markedUnseen', 'Marked “{value}” as unseen', {
                value: title.title,
              }),
        ),
      );
    },
    setReaction: (title, reaction) => {
      const label =
        reaction === 'like'
          ? 'Like'
          : reaction === 'love'
            ? 'Love'
            : reaction === 'dislike'
              ? 'Not for me'
              : 'No rating';
      void setReaction(title, reaction).then((ok) =>
        menuToast(
          ok,
          i18n.format('notice.setReaction', 'Set “{title}” to {reaction}', {
            title: title.title,
            reaction: i18n.phrase(label),
          }),
        ),
      );
    },
    dismissContinueWatching: (title) => {
      void dismiss(title).then((ok) =>
        menuToast(
          ok,
          i18n.format(
            'notice.removedContinueWatching',
            'Removed “{value}” from Continue Watching',
            { value: title.title },
          ),
          {
            label: 'Undo',
            run: () => void restore(title),
          },
        ),
      );
    },
    dismissComingUp: (title) => {
      void dismiss(title).then((ok) =>
        menuToast(
          ok,
          i18n.format('notice.removedComingUp', 'Removed “{value}” from Coming up', {
            value: title.title,
          }),
          {
            label: 'Undo',
            run: () => void restore(title),
          },
        ),
      );
    },
    get kids() {
      if (__DEN_TV__ || profiles?.mode !== 'owner' || profiles.parentalPinConfigured !== true)
        return [];
      return profiles.choices.flatMap((choice) =>
        choice.role === 'kid' && choice.id
          ? [
              {
                id: choice.id,
                name: choice.name,
                approvals: (choice.approvals ?? []).map(({ type, id }) => `${type}:${id}`),
              },
            ]
          : [],
      );
    },
    changeKidAccess: (kid, title, allow) => {
      const authority = profiles?.kidTitleApprovalAuthority(kid.id);
      if (!authority) return;
      kidAccessRequest = { kid, title, allow, authority };
    },
    get play() {
      const send = play;
      return send && ((title: Title, tv: string) => send(tv, title));
    },
    get tvs() {
      return tvs;
    },
    get playHere() {
      return playHere;
    },
  });

  /** The aired episode after the one playing, preserving why there is not one yet. */
  let following = $state<{ season: number; episode: number } | boolean | null>();
  /**
   * The playing series' seasons and how much of each has aired, for the player's episode list. Kept across an advance
   * within the series, so the list neither blinks out nor asks for its season again.
   */
  let playingSeasons = $state.raw<{ number: number; aired: number }[]>();
  let playingSeasonsOf: Title | undefined;

  function findFollowing(target: Target): void {
    const key = titleKey(target.title);
    const shape = session.shapes.get(key);
    if (!shape) {
      following = undefined;
      void promoteLibraryTitle(session, target.title).then(() => {
        if (playing !== target) return;
        if (session.shapes.has(key)) findFollowing(target);
        else following = true;
      });
      return;
    }
    // Atlas's dates first: an episode out before TMDB's broadcast slot is next in line the day it is out.
    const aired = airedThrough(
      shape.lastAired,
      untrack(() => airings.get(target.title.id)),
    );
    playingSeasons = airedSeasons(shape, aired);
    playingSeasonsOf = target.title;
    following = undefined;
    void episodeAfter({ season: target.season!, episode: target.episode! }, shape, aired).then(
      ({ next, aired: out }) => {
        if (playing !== target) return;
        following = !next ? null : out ? next : false;
      },
      (error) => {
        console.error('den: the next episode could not be decided', error);
        if (playing === target) following = undefined;
      },
    );
  }

  $effect(() => {
    const target = playing;
    if (!target || target.season === undefined || target.episode === undefined) return;
    untrack(() => findFollowing(target));
  });

  /** Autoplay and "Next": the profile's policy is asked again before the following episode starts. */
  async function advance(next: Target, intent = playbackIntent) {
    const blocked = await playGuard(next.title, {
      content: session.content,
      region: detailPrefs.region,
      ceiling: detailPrefs.ceiling,
      restricted: session.restricted,
      signal: playSignal,
    });
    if (playStopped() || !playing || playbackIntent !== intent) return;
    if (blocked) {
      playing = null;
      session.notify(blocked);
      return;
    }
    // Advancing is one continuing player session, not another detail visit. Rewrite its address so Refresh resumes
    // the episode now on screen without adding one history entry for every automatic advance.
    playerAddress(next, true);
  }

  function advanceAfterFinalProgress(from: Target, next: Target) {
    const receipt = finalProgressReceipts.find(
      ({ target }) =>
        titleKey(target.title) === titleKey(from.title) &&
        target.season === from.season &&
        target.episode === from.episode,
    );
    const intent = playbackIntent;
    if (!receipt) {
      void advance(next, intent);
      return;
    }
    // The countdown and an explicit Next can cross at the same boundary. Retain only one continuation for this
    // exact player/receipt; durable acknowledgement or the viewer's Leave unsaved decision releases it.
    if (
      heldEpisodeAdvance?.playbackIntent === intent &&
      heldEpisodeAdvance.receiptOperationId === receipt.operationId
    )
      return;
    heldEpisodeAdvance = {
      playbackIntent: intent,
      receiptOperationId: receipt.operationId,
      next: { ...next, title: { ...next.title } },
    };
  }

  /** Where the library says the target was left: nowhere once it was seen, so it plays from the start. */
  function resumePoint(target: Target): { fraction: number; seconds?: number } {
    const continued = continueEntries.find(
      ({ title, episode }) =>
        titleKey(title) === titleKey(target.title) &&
        (target.episode === undefined || episode?.episode === target.episode),
    );
    // Once an episode is finished Continue names the next, while its `seconds` stay the finished one's (`liveEpisode`):
    // those are no place to start the next one, which an advance would otherwise open at its end.
    const live = continued?.liveEpisode;
    const own =
      continued?.seconds !== undefined &&
      (!live || (live.season === target.season && live.episode === target.episode));
    return continued
      ? { fraction: continued.fraction, ...(own ? { seconds: continued.seconds } : {}) }
      : { fraction: 0 };
  }

  /** Where playback got to, written as the TV's player writes it. */
  function writeProgress(
    target: Target,
    fraction: number,
    seconds: number,
    playing: boolean,
    observedAt: number,
    operationId?: string,
  ) {
    if (!model && !profileActivity) return;
    const { title, season, episode } = target;
    // `playing` is deep reactive state, so its title is a Svelte proxy. Visitor activity persists JSON-safe title
    // metadata; cross that same serialization boundary before its structured clone sees the proxy.
    const progressTitle = profileActivity ? (JSON.parse(JSON.stringify(title)) as Title) : title;
    remember(progressTitle);
    return profileActivity
      ? profileActivity.recordProgress(
          progressTitle,
          fraction,
          seconds,
          season !== undefined && episode !== undefined ? { season, episode } : undefined,
          playing,
        )
      : model!.recordProgress(
          {
            title,
            ...(season !== undefined && episode !== undefined
              ? { episode: { type: 'tv' as const, id: title.id, season, episode } }
              : {}),
            fraction,
            seconds,
            playing,
            observedAt,
          },
          operationId,
        );
  }

  async function progressed(target: Target, fraction: number, seconds: number, playing: boolean) {
    if (!model && !profileActivity) return;
    return runCommand(() => writeProgress(target, fraction, seconds, playing, Date.now())!);
  }

  function removeFinalProgress(operationId: string) {
    const index = finalProgressReceipts.findIndex((receipt) => receipt.operationId === operationId);
    if (index >= 0) finalProgressReceipts.splice(index, 1);
  }

  async function saveFinalProgress(receipt: FinalProgressReceipt) {
    const current = finalProgressReceipts.find(
      (candidate) => candidate.operationId === receipt.operationId,
    );
    if (!current || current.saving === true || !finalProgressAlive) return;
    receipt = current;
    if (receipt.saving !== null) receipt.saving = true;
    try {
      await writeProgress(
        receipt.target,
        receipt.fraction,
        receipt.seconds,
        false,
        receipt.observedAt,
        receipt.operationId,
      );
      // The awaited command result is the library service's durable receipt/readback boundary. A late answer from
      // an older playback can remove only that exact receipt, never a replacement player's recovery.
      if (finalProgressAlive) removeFinalProgress(receipt.operationId);
    } catch (error) {
      console.error('final playback progress failed', error);
      if (!finalProgressAlive) return;
      const current = finalProgressReceipts.find(
        (candidate) => candidate.operationId === receipt.operationId,
      );
      if (current) current.saving = false;
    }
  }

  function finalProgressed(target: Target, fraction: number, seconds: number) {
    if (!model && !profileActivity) return;
    const targetIdentity = `${titleKey(target.title)}:${target.season ?? ''}:${target.episode ?? ''}`;
    const existing = finalProgressReceipts.find(
      (receipt) =>
        `${titleKey(receipt.target.title)}:${receipt.target.season ?? ''}:${receipt.target.episode ?? ''}` ===
          targetIdentity &&
        receipt.fraction === fraction &&
        receipt.seconds === seconds,
    );
    if (existing) return;
    const receipt: FinalProgressReceipt = {
      operationId: crypto.randomUUID(),
      target: { ...target, title: { ...target.title } },
      fraction,
      seconds,
      observedAt: Date.now(),
      saving: null,
    };
    // The recovery surface is modal, so another interactive playback cannot start until these are resolved. Keep a
    // small hard ceiling as a defense against synthetic lifecycle storms; the player itself also emits once/visit.
    finalProgressReceipts.push(receipt);
    if (finalProgressReceipts.length > 8) finalProgressReceipts.shift();
    void saveFinalProgress(receipt);
  }

  /**
   * Start reel resolving this title's trailer before the page that wants it exists.
   *
   * The resolve is a couple of seconds of yt-dlp and it used to begin only once the detail hero
   * asked — after the page had mounted and TMDB had answered — so the wait was serial and entirely
   * visible. Atlas gives rows an IMDb id of their own, so nothing has to be looked up first: the tap
   * is enough to start it, and it runs while the page is still being built.
   *
   * Fire and forget. It is a warm-up; reel caches the answer either way, and `prepareTrailers`
   * reports a failure as an empty list rather than throwing.
   */
  function warmTrailer(title: { type: Title['type']; id: number; imdbId?: string }) {
    // Promote a watched-history title at pointer intent, before navigation mounts its detail route. The naming
    // run owns de-duplication, so the route effect and an already-running idle request join this same key.
    if (model) void promoteLibraryTitle(session, title);
    // The page itself, before its trailer. `preloadScreens` fetches this chunk once Home is idle, so
    // it is usually resident already — but a press within the first second of a visit landed on the
    // route-level spinner while it downloaded. Idempotent: a second call joins the first.
    void DetailScreen.load();
    // No imdb id needed any more: reel takes the tmdb id every title has, and is told the imdb one when
    // we happen to hold it. A title whose imdb id was never fetched used to get no trailer at all.
    // A trailer warm-up is keyed by the title alone, with nothing to check the policy against. A restricted
    // profile's trailer is asked of reel only once its page has established the title.
    if (!reel || session.restricted) return;
    void prepareTrailers(reel, title.type, { tmdb: title.id, imdb: title.imdbId }, routes, {
      surface: 'audible',
      player: nativeHls() ? 'native' : 'hls.js',
      // A press is a guess, not a decision. Without this reel builds the hero's FALLBACK index for
      // it — roughly forty-five range requests to Google — for a rung the master makes unnecessary,
      // and it does so for every title glanced at across rows, search results and filmographies. The
      // resolve still starts, which is the expensive half and the half that actually helps.
      intent: 'warm',
    });
  }

  // Every link to a title warms its trailer as the pointer goes down, before the click has even landed — one
  // listener at the document rather than a callback threaded through every row, card and screen, and it covers
  // links this file has never heard of.
  $effect(() => warmOnIntent(warmTrailer));
  /**
   * What is already known about the title being opened — its artwork, for the hero to paint while
   * TMDB is asked. Everything on screen has been named through `session.displayTitle`, so the row or
   * billboard the viewer just pressed is holding exactly this.
   */
  const pageSeed = $derived.by(() => {
    const opening = page;
    if (!opening) return undefined;
    const here = (t: Title) => t.type === opening.type && t.id === opening.id;
    // The billboard, then anything named through the library, then the card that was pressed: a browse
    // row's titles are loaded inside the row itself, and the card says what it held (`notePressed`).
    return featured.find(here) ?? session.displayTitle(opening) ?? pressedCard(opening)?.title;
  });
  /** The pressed card's own poster, already loaded, which the hero paints at once while TMDB is asked. */
  const pageStill = $derived(page ? pressedCard(page)?.still : undefined);

  /** Render-ready preferences are projected once by the authority, with TV-compatible defaults. */
  const prefs = $derived.by(() => {
    const value = settings?.preferences;
    return {
      excludedGenres: new Set(value?.excludedGenres ?? []),
      excludedLanguages: new Set(value?.excludedLanguages ?? []),
      hideAnime: value?.hideAnime ?? false,
      hideWatched: value?.hideWatched ?? false,
      minReleaseYear: value?.minReleaseYear,
      services: [...(value?.services ?? [])],
      servicesConfigured: value?.servicesConfigured ?? false,
    };
  });
  const detailPrefs = $derived.by(() => {
    const value = settings?.preferences;
    let fallback = 'US';
    try {
      fallback = new Intl.Locale(navigator.language).region ?? fallback;
    } catch {
      // Malformed browser locale.
    }
    return {
      region: value?.watchRegion ?? fallback,
      ceiling: value?.maturityCeiling,
      ratingSources: value?.ratingSources ?? ['imdb', 'tmdb', 'rottenTomatoes', 'metacritic'],
      warningCategories: value?.shownWarnings ?? [],
      autoplay: value?.autoplayTrailers ?? true,
    };
  });
  /** Settings › Playback's languages, which the player here asks den-remux for. */
  const playbackPrefs = $derived.by(() => {
    const value = settings?.preferences;
    return {
      interfaceLanguage: value?.interfaceLanguage ?? 'en',
      audioLanguage: value?.audioLanguage,
      subtitleLanguage: value?.subtitleLanguage,
      hasExplicitSubtitlePreference: value?.hasExplicitSubtitlePreference ?? false,
      shownSubtitleLanguages: value?.shownSubtitleLanguages ?? [],
      maxSubtitlesPerLanguage: value?.subtitlesPerLanguage ?? 3,
      autoSkipSegments: value?.autoSkipSegments ?? false,
      playbackSourcePolicy: value?.playbackSourcePolicy,
      preferredPlaybackSource: value?.preferredPlaybackSource,
    };
  });

  /** The source menu is part of playback, but its explicit choice is a profile preference like audio language. */
  function rememberPlaybackSource(source: PlaybackDelivery): void {
    const patch = { preferredPlaybackSource: source } as const;
    const saving = session.preferences?.patch(patch) ?? model?.patchPreferences(patch);
    if (saving)
      void saving.catch((error: unknown) =>
        console.warn('den: playback source preference save failed', error),
      );
  }
  const shown = (title: Title) => !isHidden(title, prefs);
  /** What the TV's discovery rows hide: its rules, and what you've seen when Hide Watched is on. */
  const watched = $derived(
    profileActivity ? new Set(profileActivity.watchedKeys) : overviewPresentation.watched,
  );
  /** The small value rules a service hero reads; watched history stays an O(1) identity below, never a sorted copy. */
  const serviceHeroRules = $derived(
    JSON.stringify([
      [...prefs.excludedGenres].sort((left, right) => left - right),
      [...prefs.excludedLanguages].sort(),
      prefs.hideAnime,
      prefs.minReleaseYear ?? null,
    ]),
  );
  /** Every authority read by a service hero; changing one retires its old titles and in-flight answer. */
  const serviceHeroAuthority = $derived({
    policy: session.policyKey ?? '',
    rules: serviceHeroRules,
    watched: prefs.hideWatched ? watched : null,
  });
  const browseShown = (title: Title) =>
    shown(title) && !(prefs.hideWatched && watched.has(titleKey(title)));
  /**
   * A service tile is about to be opened: fetch its screen's code and start the page's own requests, which the page
   * joins when it mounts. Only once atlas discovery has answered, since the page asks nothing before that either and
   * a guess made without it would be a different page.
   */
  function primeService(service: Service, country: string) {
    void ServiceScreen.load();
    if (!atlasReady) return;
    homeServices?.primeServicePage(session.content, service, country, atlas, {
      minYear: prefs.minReleaseYear,
      excludedLanguages: prefs.excludedLanguages,
      shown: browseShown,
      interfaceLanguage: i18n.language,
    });
  }
  /** Titles this profile disliked, which no row under a title offers back. */
  const disliked = $derived(
    profileActivity ? new Set(profileActivity.dislikedKeys) : overviewPresentation.disliked,
  );
  /**
   * What a title's OWN rows hide — "You might also like", its collection, its cast's other work. The Apple TV and
   * iPhone follow the same rule (DenKit `TitleRelatedRows.excluded`).
   *
   * A title you disliked is never offered back. One you watched is hidden only while Hide Watched is on. The year
   * floor does not apply: on a title's page you are asking what RESEMBLES this, so an old film is a legitimate
   * answer, and dropping it leaves a short row with nothing saying why.
   *
   * The content rules still do: an adult title, a hidden genre or language, and a card with no poster stay
   * hidden, because those say what you do not want to see at all rather than what to show you next.
   * So this does NOT explain a missing neighbour that sits in an excluded genre — Begin Again is absent
   * from Once's row because Once's genres are hidden, and only unhiding them brings it back.
   */
  const relatedShown = (title: Title) =>
    !isHidden(title, prefs, { ignoringYearFloor: true }) &&
    !disliked.has(titleKey(title)) &&
    !(prefs.hideWatched && watched.has(titleKey(title)));
  /** The billboard's own rule: everything the rows hide, except the missing poster it doesn't draw. */
  const featuredShown = (title: Title) =>
    !isHidden(title, prefs, { requirePoster: false }) &&
    !(prefs.hideWatched && watched.has(titleKey(title)));
  /**
   * Every title the library holds with how much it says about taste. Watched and part-watched titles are a verdict
   * and count full; a watchlisted one is an intention and counts for less; a reaction is the one thing said outright,
   * so it counts for more than either, and a dislike counts against. Ids and weights need no names.
   */
  const weighted = $derived(overviewPresentation.weighted);
  /**
   * The recent profile facts Home can rank rows against, drawn only from the bounded title tranche Home already
   * named (its shelves and its ranking's seeds). Ranking never wakes dormant history metadata; absent names leave the
   * old order intact.
   */
  let homeTaste = $state.raw<HomeTasteTitle[]>([]);
  $effect(() => {
    const policyReady = atlasReady;
    const shelvesNamed = shelvesReady && seedsNamed;
    if (!shelvesNamed || !policyReady) {
      homeTaste = [];
      return;
    }
    // Ties go by title key, so the pick does not depend on the list's order: the saved views hold it in key order, the
    // whole log in record order. Read only titles already named in memory (never waking dormant metadata), collecting
    // enough recent titles so both Movies and Series have genre/affinity signal even after a run of the other type.
    const sorted = [...weighted]
      .filter(({ weight }) => Number.isFinite(weight) && weight !== 0)
      .sort((left, right) => {
        if (right.at !== left.at) return right.at - left.at;
        const [a, b] = [titleKey(left.ref), titleKey(right.ref)];
        return a < b ? -1 : a > b ? 1 : 0;
      })
      .slice(0, 64);
    const taste: HomeTasteTitle[] = [];
    for (const { ref, weight, at } of sorted) {
      const title = session.displayTitle(ref);
      if (!title) continue;
      taste.push({ title, weight, updatedAt: at });
      if (taste.length >= 24) break;
    }
    homeTaste = taste;
  });
  /** One ranking shared by Kid shelves and their billboard, recomputed only when its rows or taste change. */
  const rankedKidHome = $derived(rankHomeRows(kidHome, homeTaste));
  /** The browse screens' rows, headers now and posters as each nears the screen. */
  const pages = $derived(contentPages(session.content));
  /** The seeds of Home's personal rows: your two latest watched or liked titles, and two latest watchlisted, named. */
  const seeds = $derived.by(() => {
    const namedSeeds = (refs: readonly TitleRef[]) =>
      refs.flatMap((ref) => session.displayTitle(ref) ?? []);
    return {
      watched: namedSeeds(overview?.seeds.watched ?? []),
      watchlisted: namedSeeds(overview?.seeds.watchlisted ?? []),
      owned: overviewPresentation.owned,
    };
  });
  /**
   * atlas's service charts, as its manifest lists them: what the pooled rows can be built from at all.
   *
   * Which services have a "new" or a "coming" chart is atlas's to say and changes with its releases, so the rows
   * are only ever as broad as the manifest — and where it lists none, there are no rows rather than empty ones.
   */
  let serviceCatalogs = $state.raw<AtlasCatalog[]>([]);
  $effect(() => {
    const here = atlas;
    const catalogue = homeServices;
    if (!here || !catalogue) return;
    let current = true;
    void catalogue.atlasCatalogs(session.content).then(
      (listed) => {
        if (current) serviceCatalogs = listed;
      },
      () => {
        // atlas down or unreachable: the screen is what it was before atlas had charts.
      },
    );
    return () => {
      current = false;
    };
  });
  /** The pooled rows for this screen: what has just landed on the viewer's services, and what is about to. */
  const radar = (
    only?: 'movie' | 'tv',
    names: Record<number, string> = {},
    ready = route.page !== 'library',
  ) => {
    const content = session.content;
    // Home publishes its ordinary TMDB/recipe rows without waiting for provider discovery. Its provider rows join
    // only once their captions are final; direct Movies/Series routes retain their existing eager behavior.
    return atlas && homeServices && ready
      ? homeServices.radarRows(serviceCatalogs, servicePicks, {
          only,
          names,
          content,
        })
      : [];
  };
  function catalogueRows() {
    const minYear = prefs.minReleaseYear;
    // The genre, recipe, decade and country rows ask atlas's filter first, TMDB where it can't answer.
    const filter = atlas
      ? {
          content: session.content,
          title: async (ref: { type: 'movie' | 'tv'; id: number }) =>
            (await session.content.query({ kind: 'titles', titles: [ref] })).titles[0] ?? null,
        }
      : undefined;
    if (route.page === 'movies' || route.page === 'series') {
      const type = route.page === 'movies' ? 'movie' : 'tv';
      // A Kid's tabs are Kid Home's catalogue narrowed to the tab's type, not the adult browse rows behind a
      // policy; a row with nothing of that type hides itself.
      if (session.kid)
        return rankedKidHome.map((row) => ({
          ...row,
          id: `${row.id}-${type}`,
          filter: (title: Title) => title.type === type && (row.filter?.(title) ?? true),
        }));
      const typeTaste = homeTaste.filter((entry) => entry.title.type === type);
      const browseTaste = typeTaste.length ? typeTaste : homeTaste;
      const watchlistNamed: Title[] = [];
      if (shelvesReady && seedsNamed) {
        for (const ref of (overview?.watchlist ?? []).slice(0, 24)) {
          if (ref.type !== type) continue;
          const title = session.displayTitle(ref);
          if (!title) continue;
          watchlistNamed.push(title);
          if (watchlistNamed.length >= 2) break;
        }
      }
      const browseSeeds = browsePersonalSeeds(type, {
        seeds,
        taste: homeTaste,
        watchlist: watchlistNamed,
      });
      const browse = browseRows(type, pages, {
        minYear,
        hiddenGenres: prefs.excludedGenres,
        excludedLanguages: prefs.excludedLanguages,
        atlas: filter,
        taste: typeTaste,
      });
      const tailStart = browse.findIndex(
        (row, index) => index > 0 && !/^genre-\d+(?:-atlas)?$/.test(row.id),
      );
      const splitAt = tailStart < 0 ? browse.length : tailStart;
      // After the type-scoped personal rows, Popular and the taste/explore genre rows, atlas's rows take turns with
      // TMDB's categories and the tail ranks by the viewer's taste for this type.
      const own = atlas ? atlasRows(session.content, type) : [];
      return rankHomeRows(
        [
          ...personalRows(pages, browseSeeds),
          ...browse.slice(0, splitAt),
          ...radar(type),
          ...interleave([own, browse.slice(splitAt)]),
        ],
        browseTaste,
      );
    }
    // Kid Home is its own catalogue. Continue Watching and Watchlist are drawn separately below; the adult TMDB
    // spine, service-arrival rows and personal recommendation recipes must never fill in behind this list.
    if (session.kid) return rankedKidHome;
    // Home's spine and recipe rows (seven), then atlas's three strongest film rows before the categories.
    //
    // What has just landed on this household's services does not get a row of its own here: it leads New
    // Releases, which was asking the same question of TMDB and meaning the release date by it. What is still
    // to come has no such twin, so it stays a row.
    const home = homeRows(pages, {
      minYear,
      excludedLanguages: prefs.excludedLanguages,
      atlas: filter,
    });
    const plot = atlas ? atlasRows(session.content, 'movie').slice(0, 3) : [];
    const pooled = radar(
      undefined,
      directoryState.names,
      session.kid ||
        (atlasReady && (!atlas || !servicePicks.length)) ||
        (atlasReady && !!atlas && (directoryServices === null || directoryState.pending === 0)),
    );
    const arrivals = pooled.find((row) => row.id.startsWith('radar-new'));
    const spine =
      arrivals && homeServices
        ? home.map((row) =>
            row.id === 'new-releases' ? homeServices!.mergeNewRow(arrivals, row) : row,
          )
        : home;
    const coming = pooled.filter((row) => row !== arrivals);
    return rankHomeRows(
      [
        ...personalRows(pages, seeds),
        ...spine.slice(0, 2),
        ...coming,
        ...spine.slice(2, 7),
        ...plot,
        ...spine.slice(7),
      ],
      homeTaste,
    );
  }
  /**
   * The services Home shows as brand tiles: the household's own picks, or — until a library has any — the six a
   * visitor is shown. A pick names a country as well as a service, because a catalogue is licensed per country.
   */
  const servicePicks = $derived(
    prefs.servicesConfigured ? prefs.services : (homeServices?.GUEST_PICKS ?? []),
  );
  /** Provider directories stay behind Home's visible rail, including the optional module itself. */
  let directoryServices = $state.raw<
    Pick<typeof import('./settings/services'), 'watchServiceDirectories'> | null | false | undefined
  >(false);
  let directoryState = $state.raw<ServiceDirectorySession<ResolvedService>>({
    retrying: false,
    failed: false,
    services: [],
    names: {},
    pending: 0,
  });
  let retryDirectories = $state.raw<() => void>(() => {});
  async function admitDirectories() {
    if (directoryServices !== false) return;
    directoryServices = undefined;
    try {
      directoryServices = await optionalImport(
        import('./settings/services').then(({ watchServiceDirectories }) => ({
          watchServiceDirectories,
        })),
      );
    } catch {
      directoryServices = null;
    }
  }
  $effect(() => {
    const directory = directoryServices;
    const language = i18n.language;
    const picks = servicePicks;
    if (!directory) return;
    const controller = directory.watchServiceDirectories(
      session.content,
      picks,
      language,
      homeServices?.resolvePicks ?? (() => []),
      (state) => (directoryState = state),
    );
    retryDirectories = controller.retry;
    return controller.cancel;
  });
  const rows = $derived(catalogueRows());
  // The base catalogue is useful independently of provider discovery. Once admitted it stays mounted; the distinct
  // Atlas row ids join it below only when their provider captions are final.
  let homeBrowseReady = $state(false);
  $effect(() => {
    if (homeBrowseReady || !homeServicesSettled) return;
    startupRenderPhase('home_metadata');
    homeBrowseReady = true;
  });
  /** The screen's own facet: Movies shows your movies, Series your series, Home both. */
  const facet = $derived(route.page === 'movies' ? 'movie' : route.page === 'series' ? 'tv' : null);
  /**
   * What the billboard cycles. Not a row: a pool ranked by atlas (`buildRecommended`) — what is being watched now,
   * what is new or still to come, and what has just landed on this household's own services, away from anything the
   * library already holds.
   */
  let featured = $state.raw<RecommendedTitle[]>([]);
  let heroAttributed = false;
  $effect(() => {
    if (!heroAttributed && featured.length) {
      heroAttributed = true;
      startupRenderPhase('home_hero');
    }
  });
  const heroKey = $derived(
    featured[0] ? `${facet ?? 'all'}:${featured[0].type}:${featured[0].id}` : '',
  );
  /**
   * The lead the billboard last said had painted (`onready`). A key rather than a flag reset by an effect: with a
   * retained lead already painted, Billboard's `onready` ran in the same flush as the lead's arrival and before
   * the reset (measured on den.example: onready at 373ms, reset for the same key at 374ms), so readiness was cleared
   * for good and Home never preloaded its next screens.
   */
  let heroReadyKey = $state<string | null>(null);
  const heroReady = $derived(heroReadyKey === heroKey);
  /** Which build of the billboard is the current one: a slower earlier one must not overwrite a later answer. */
  let billboardRun = 0;
  /** Loading and genuinely empty are different layouts on TV; only the latter may collapse the hero. */
  let billboardLoading = $state(true);
  function beginBillboard(): number {
    billboardLoading = true;
    return ++billboardRun;
  }
  function finishBillboard(run: number): void {
    if (run === billboardRun) billboardLoading = false;
  }
  /** Discovery may settle before this encrypted first-paint answer; a generic fallback must wait for both. */
  let retainedBillboardReady = $state(model === null);
  /**
   * A first open: no personal billboard kept, and the history still being read. Its billboard is atlas's shared daily
   * ranking from as soon as that answers, for the whole visit; the personal ranking waits for the whole history
   * (`initialHomeSettled`, ~13 s at 150 ms / 1.6 Mbps for a big household), and swapping it in then would change the
   * slides under the viewer. It is ranked once the history settles and kept, so the next visit opens with it.
   */
  let coldVisit = $state(false);
  /** The facets whose cold billboard is painted, and whose personal ranking is kept: once each per visit. */
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- bookkeeping the billboard effect reads, not state.
  const coldPainted = new Set<string>();
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- as above.
  const coldKept = new Set<string>();
  /**
   * Read once per page: whether a library's billboard is ranked by atlas against it (`memberPostOn`), and whether
   * the billboard is only new titles (`freshOn`).
   */
  const memberPost = memberPostOn();
  const fresh = freshOn();
  /** A restricted profile neither reads nor writes a kept billboard: those rankings are not policy-scoped. */
  const keepsBillboard = () => !session.restricted;
  type RetainedBillboardRead = Immutable<RetainedBillboard> | null;
  const retainedBillboardRead = lastPromiseCache<string, RetainedBillboardRead>();
  const retainedBillboardKey = (scope: RetainedBillboardScope) =>
    `${scope.kind}:${scope.facet ?? 'all'}:${scope.fresh ? 'fresh' : 'ordinary'}`;
  /** The first-paint and refreshed-ranking paths ask for the same kept value; share that one Worker read. */
  function readRetainedBillboard(scope: RetainedBillboardScope): Promise<RetainedBillboardRead> {
    const key = retainedBillboardKey(scope);
    return retainedBillboardRead.read(key, () =>
      model!.ready.then(() => model!.retainedBillboard(scope)),
    );
  }
  function forgetRetainedBillboard(scope: RetainedBillboardScope): void {
    retainedBillboardRead.forget(retainedBillboardKey(scope));
  }
  const retainedTitles = (titles: Immutable<RetainedBillboard['titles']>): RecommendedTitle[] =>
    [...titles] as RecommendedTitle[];
  const personalRetainedTitles = (saved: RetainedBillboardRead): RecommendedTitle[] | null =>
    saved?.kind === 'personal'
      ? (displayableKept({ at: saved.at, titles: retainedTitles(saved.titles) })?.titles ?? null)
      : null;
  /** The title on the billboard's screen, which a new ranking leaves in place. */
  let slideShown = $state<Title>();
  /**
   * A newly named atlas ranking already sitting behind the retained lead. The first move into it removes that
   * stale lead and rebases the title the viewer just reached to slide zero, without changing what is visible.
   */
  let stagedFeatured = $state<RecommendedTitle[] | null>(null);

  function sameTitle(left: Pick<Title, 'type' | 'id'>, right: Pick<Title, 'type' | 'id'>) {
    return left.type === right.type && left.id === right.id;
  }

  /**
   * Take atlas's ranking for this library. Behind a kept ranking (`keptShown`) it is staged, so the lead painted on
   * the first frame is never swapped. Behind anything else — the shared pool or trending, painted because nothing
   * personal was kept (the first visit of a library, or one whose ranking is older than a week) — the ranking is the
   * lead: staged behind it, the shared pool's first title stayed the billboard's lead until the viewer moved on.
   */
  function stageFeatured(next: RecommendedTitle[], keptShown: boolean) {
    const shown = slideShown;
    if (!keptShown && (!shown || (featured[0] && sameTitle(shown, featured[0])))) {
      stagedFeatured = null;
      featured = next;
      return;
    }
    const visible = shown ? featured.find((title) => sameTitle(title, shown)) : featured[0];
    const first = next[0];
    if (!visible || !first || sameTitle(visible, first)) {
      stagedFeatured = null;
      featured = next;
      return;
    }
    stagedFeatured = next;
    featured = [visible, ...next.filter((title) => !sameTitle(title, visible))];
  }

  /** True tells Billboard that this transition rebased its newly visible title to slide zero. */
  function acceptStagedFeatured(title: RecommendedTitle): boolean {
    const staged = stagedFeatured;
    if (!staged) return false;
    const at = staged.findIndex((candidate) => sameTitle(candidate, title));
    if (at < 0) return false;
    featured = [...staged.slice(at), ...staged.slice(0, at)];
    stagedFeatured = null;
    return true;
  }
  // A return visit shows the billboard it picked last time as soon as the library opens: this visit's build waits
  // for atlas and TMDB, and the page shouldn't. With the member switch on, only atlas's ranking for this library
  // opens it for up to seven days. After its first day it is stale-while-revalidate: it still paints immediately,
  // while the ranking already requested below replaces it in the background. Older rankings use the shared one.
  $effect(() => {
    const type = facet;
    if (!model || !keepsBillboard()) {
      retainedBillboardReady = true;
      return;
    }
    retainedBillboardReady = false;
    const scope: RetainedBillboardScope = memberPost
      ? { kind: 'personal', facet: type, fresh }
      : { kind: 'shared', facet: type, fresh };
    let current = true;
    void readRetainedBillboard(scope)
      .then(
        (saved) => {
          if (!current) return;
          // Nothing personal kept, and the history still being read: a first open (`coldVisit`), for the whole visit.
          if (memberPost && !personalRetainedTitles(saved) && !untrack(() => initialHomeSettled))
            coldVisit = true;
          if (!saved || featured.length) return;
          if (saved.kind === 'personal') {
            const titles = displayableKept({
              at: saved.at,
              titles: retainedTitles(saved.titles),
            })?.titles;
            if (titles) featured = titles;
          } else if (saved.titles.length) featured = retainedTitles(saved.titles);
        },
        () => {},
      )
      .finally(() => {
        if (current) retainedBillboardReady = true;
      });
    return () => {
      current = false;
    };
  });
  // Common next screens load only after both the shelves and the hero have won their critical resources.
  $effect(() => {
    if (!shelvesReady || !heroReady) return;
    preloadScreens();
    const timer = setTimeout(() => session.foregroundReady(), PROVIDERS_AFTER_HERO_MS);
    return () => clearTimeout(timer);
  });
  $effect(() => {
    // What the billboard is rebuilt FOR: which page this is, where atlas answers, whether TMDB can be asked, and
    // whether the first bounded shelf tranche has been named. Everything else it reads — the rows, the library's
    // shape, the hide rules, the taste — is read without being watched. Those tick over continuously while the
    // library is named, and watching them had the whole pool rebuilt on every tick: hundreds of repeat requests to
    // atlas for one page load. The one readiness edge matters: ranking before it permanently sent unnamed history.
    const rankingSurface = !(
      route.page === 'title' ||
      route.page === 'addon' ||
      route.page === 'person' ||
      route.page === 'search' ||
      route.page === 'people' ||
      route.page === 'watchlist' ||
      route.page === 'downloads' ||
      route.page === 'service'
    );
    const here = atlas;
    // Its ranking sends the seeds' names, which are named after the shelves' own (`seedsNamed`).
    const named = shelvesReady && seedsNamed;
    const rankingReady =
      rankingSurface &&
      !!here &&
      policyReady &&
      libraryOpen &&
      named &&
      rankingHomeNamesReady &&
      initialHomeSettled;
    if (personalizedRankingReady && !rankingReady) {
      // A request that captured an earlier root must not publish or retain after any authority gate closes.
      billboardRun++;
      stagedFeatured = null;
    }
    personalizedRankingReady = rankingReady;
    if (!rankingSurface) return;
    if (session.kid) {
      const ready = kidHomeReady;
      const available = rankedKidHome.length;
      if (here && ready && available) untrack(buildKidBillboard);
      else if (here && ready) billboardLoading = false;
      return;
    }
    // A guest can ask for the shared pool immediately. A library waits for its compact overview and the bounded
    // first-paint naming tranche before sending its one personalized ranking.
    if (!here) {
      // Discovery may still be in flight, and Home deliberately lets its generic row paint in that interval. A
      // paired library's retained answer outranks that fallback, though: wait until its lookup has either painted
      // or definitively found nothing before admitting trending to the billboard.
      if (model && !retainedBillboardReady) return;
      untrack(() => buildTrending(beginBillboard()));
      return;
    }
    // A first open shows everyone's picks at once and keeps them for the visit (`coldVisit`); its personal ranking is
    // only kept, for the next visit.
    if (coldVisit) {
      const key = facet ?? 'all';
      if (!coldPainted.has(key)) {
        coldPainted.add(key);
        untrack(paintColdBillboard);
      }
      if (rankingReady && !coldKept.has(key)) {
        coldKept.add(key);
        untrack(keepPersonalForNextVisit);
      }
      return;
    }
    // Its library vector is whole-library state, so the remaining first-read pages must also have landed. This does
    // not hold the shelves or retained hero, both of which deliberately paint from the newest page.
    if (model === null || rankingReady) untrack(buildRecommended);
  });

  async function lookupTitles(refs: { type: 'movie' | 'tv'; id: number }[]): Promise<Title[]> {
    return (await session.content.query({ kind: 'titles', titles: refs })).titles;
  }

  /** A Kid's hero comes from the same policy-bound worlds that make up the shelves, never shared trending. */
  function buildKidBillboard() {
    const run = beginBillboard();
    const type = facet;
    stagedFeatured = null;
    // Home reads the four leading worlds. Movies and Series lead with their own type only, which may sit past
    // those (the leading worlds are often series), so they read on four rows at a time, up to twelve.
    const reach = Math.min(rankedKidHome.length, type ? 12 : 4);
    void (async () => {
      // eslint-disable-next-line svelte/prefer-svelte-reactivity -- local deduplication for this completed build.
      const seen = new Set<string>();
      const candidates: Title[] = [];
      for (let at = 0; at < reach && candidates.length < EVERYONE_NAMED; at += 4) {
        const pages = await Promise.all(
          rankedKidHome
            .slice(at, Math.min(at + 4, reach))
            .map((row) => row.load(1).catch(() => [])),
        );
        if (run !== billboardRun) return;
        for (const title of pages.flat()) {
          const key = titleKey(title);
          if ((type && title.type !== type) || seen.has(key) || seeds.owned.has(key)) continue;
          seen.add(key);
          candidates.push(title);
        }
      }
      const picked = await nameSlides(
        candidates.slice(0, EVERYONE_NAMED).map(({ type, id, imdbId }) => ({ type, id, imdbId })),
        new Map(),
        lookupTitles,
      );
      if (run === billboardRun) featured = picked;
    })()
      .catch(() => undefined)
      .finally(() => finishBillboard(run));
  }

  /**
   * Everyone starts with atlas's one cacheable ranking for this surface and UTC day, less what the library holds.
   * Naming is in two waves so the lead's backdrop starts after one TMDB lookup instead of waiting for the slowest of
   * twenty.
   *
   * With the member switch on, a library's billboard is then ranked by atlas against the whole library, asked at
   * once and applied once the first paint is up. A kept ranking up to seven days old is that first paint instead of
   * the shared one; after day one it is stale while this request revalidates it. The new ranking takes every slide
   * after the one on screen and is kept for the next visit.
   */
  function buildRecommended() {
    const type = facet;
    const run = beginBillboard();
    stagedFeatured = null;
    const lookup = lookupTitles;
    const ranked =
      model && overview && memberPost
        ? recommend(
            session.content,
            recommendBody({
              facet: type,
              prefs,
              library: weighted,
              named: session.displayTitles(),
              owned: seeds.owned,
              fresh,
            }),
          )
        : null;
    const kept =
      model && memberPost && keepsBillboard()
        ? readRetainedBillboard({ kind: 'personal', facet: type, fresh }).then(
            personalRetainedTitles,
            () =>
              readRetainedBillboard({ kind: 'personal', facet: type, fresh }).then(
                personalRetainedTitles,
                () => null,
              ),
          )
        : Promise.resolve(null);
    void kept
      .then(async (personal) => {
        if (run !== billboardRun) return;
        if (personal) {
          if (!featured.length) featured = personal;
        } else await paintShared(run);
        const slides = await ranked;
        if (run !== billboardRun || !slides?.length) return;
        const known = new Map(featured.map((title) => [titleKey(title), title] as const));
        const picked = await nameSlides(slides.slice(0, EVERYONE_NAMED), known, lookup);
        if (run !== billboardRun || !picked.length) return;
        stageFeatured(picked, !!personal);
        keepPersonal(type, picked);
      })
      .catch(() => buildTrending(run))
      .finally(() => finishBillboard(run));
  }

  /** Keep `picked` as today's personal billboard for `type`: what the next visit opens with. */
  function keepPersonal(type: typeof facet, picked: RecommendedTitle[]) {
    if (!model || !keepsBillboard()) return;
    void replacePersonalBillboard(
      session.identity.retainedScope,
      type,
      fresh,
      picked,
      async (kept) => {
        const scope: RetainedBillboardScope = { kind: 'personal', facet: type, fresh };
        await model.retainBillboard(scope, {
          kind: 'personal',
          at: kept.at,
          titles: kept.titles,
        });
        forgetRetainedBillboard(scope);
      },
      Date.now(),
    ).catch(warnKeep);
  }

  /** A first open's billboard: everyone's picks, kept on screen for the visit (`coldVisit`). */
  function paintColdBillboard() {
    const run = beginBillboard();
    stagedFeatured = null;
    void paintShared(run)
      .catch(() => buildTrending(run))
      .finally(() => finishBillboard(run));
  }

  /**
   * A first open's personal ranking, once its whole history is read: ranked and kept for the next visit, never put on
   * this visit's billboard. Not tied to `billboardRun`, which belongs to what is on screen.
   */
  function keepPersonalForNextVisit() {
    const type = facet;
    if (!model || !overview || !memberPost) return;
    void recommend(
      session.content,
      recommendBody({
        facet: type,
        prefs,
        library: weighted,
        named: session.displayTitles(),
        owned: seeds.owned,
        fresh,
      }),
    )
      .then(async (slides) => {
        if (!slides?.length) return;
        const known = new Map(featured.map((title) => [titleKey(title), title] as const));
        const picked = await nameSlides(slides.slice(0, EVERYONE_NAMED), known, lookupTitles);
        if (picked.length) keepPersonal(type, picked);
      })
      .catch(warnKeep);
  }

  /** The shared billboard (`GET /recommend/<scope>.json`) as the first paint, less what the library holds. */
  async function paintShared(run: number) {
    const type = facet;
    const shared = (
      await recommendForEveryone(session.content, billboardScope(type), fresh)
    )?.filter((slide) => !seeds.owned.has(`${slide.type}:${slide.id}`));
    if (run !== billboardRun) return;
    if (!shared?.length) {
      await buildTrending(run);
      return;
    }
    const lookup = lookupTitles;
    const first = await nameSlides(shared.slice(0, 1), new Map(), lookup);
    if (run !== billboardRun) return;
    // A member's kept billboard stays up while the rest is named. A guest's generic fallback gives way at once.
    if (first.length && (!libraryOpen || !featured.length)) featured = first;
    const known = new Map(first.map((title) => [titleKey(title), title] as const));
    const picked = await nameSlides(shared.slice(0, EVERYONE_NAMED), known, lookup);
    if (run !== billboardRun) return;
    if (!picked.length) {
      await buildTrending(run);
      return;
    }
    // Replacing the kept paint is essential: keeping its old first slide made a pre-GET recommendation lead
    // forever, with its stale explanation attached.
    featured = picked;
    if (model && keepsBillboard()) {
      const scope: RetainedBillboardScope = { kind: 'shared', facet: type, fresh };
      void model
        .retainBillboard(scope, { kind: 'shared', titles: picked })
        .then(() => forgetRetainedBillboard(scope))
        .catch(warnKeep);
    }
  }

  /**
   * The billboard without atlas's ranking — no atlas found yet, or one that can't rank: what is trending now (Home)
   * or popular (Movies, Series) as TMDB orders it, less what the library holds and what the hide rules hide. Only
   * where nothing is showing yet: a kept or ranked billboard stays.
   */
  function buildTrending(run: number): Promise<void> {
    const type = facet;
    const row = rows.find((r) => r.id === 'trending' || r.id === 'popular');
    return (row?.load(1) ?? Promise.resolve([]))
      .catch((): Title[] => [])
      .then((titles) => {
        if (run !== billboardRun || featured.length) return;
        featured = titles
          .filter(
            (t) => featuredShown(t) && !seeds.owned.has(titleKey(t)) && (!type || t.type === type),
          )
          .slice(0, 20);
      })
      .finally(() => finishBillboard(run));
  }

  /** Lazy history is named only while the Watchlist screen owns its lease. */
  const history = $derived.by(() => {
    if (route.page !== 'watchlist') return [];
    if (profileActivity) return [...profileActivity.history];
    return (historyLease?.snapshot.value?.items ?? []).flatMap((entry): WatchedEntry[] => {
      const title = session.displayTitle(entry.title);
      return title
        ? [
            {
              title,
              at: entry.watchedAt,
              ...(entry.episode ? { episode: entry.episode } : {}),
              episodes: entry.episodes,
            },
          ]
        : [];
    });
  });

  type DisplayHistoryPage = Omit<HistoryPage, 'items'> & { items: WatchedEntry[] };
  const displayHistoryPage = (page: HistoryPage): DisplayHistoryPage => ({
    ...page,
    items: page.items.flatMap((entry): WatchedEntry[] => {
      const title = session.displayTitle(entry.title);
      return title
        ? [
            {
              title,
              at: entry.watchedAt,
              ...(entry.episode ? { episode: entry.episode } : {}),
              episodes: entry.episodes,
            },
          ]
        : [];
    }),
  });

  async function requestHistoryPage(
    filter: HistoryFilter,
    cursor?: HistoryCursor,
    revision?: string,
  ): Promise<DisplayHistoryPage | null> {
    const snapshot = historyLease?.snapshot.value;
    if (!model || !snapshot || profileActivity) return null;
    const { page } = await model.historyPage(revision ?? snapshot.revision, filter, cursor);
    await nameLibraryTitles(session, page.items.map(({ title }) => title) as TitleRef[]);
    return displayHistoryPage(page as HistoryPage);
  }

  let historyDetailGeneration = 0;
  const historyDetails = new SvelteMap<string, SeenEpisode[]>();
  const historyDetailRequests = new HistoryDetailRequests();
  function resetHistoryDetails(_snapshot: unknown) {
    // A replacement History snapshot may change any series' reset boundary. Exact coordinates from its predecessor
    // must never survive it; visible cards will refill their bounded batch.
    historyDetailGeneration++;
    historyDetailRequests.reset();
    historyDetails.clear();
  }
  // Reset before child render effects can request the replacement snapshot's visible cards. A normal post-render
  // effect can advance the generation after a fast detail reply and discard that valid reply indefinitely.
  $effect.pre(() => resetHistoryDetails(historyLease?.snapshot.value));

  function requestHistoryDetails(titles: Title[], revision?: string) {
    if (!model || profileActivity) return;
    const requestedRevision = revision ?? historyLease?.snapshot.value?.revision;
    if (!requestedRevision) return;
    const requested = historyDetailRequests.take(titles, historyDetails);
    if (!requested.length) return;
    const generation = historyDetailGeneration;
    void model
      .historyEpisodes(requested, requestedRevision)
      .then((found) => {
        if (generation !== historyDetailGeneration || !found) return;
        for (const title of requested)
          historyDetails.set(titleKey(title), found.get(titleKey(title)) ?? []);
        historyDetailRequests.settled();
      })
      .catch(() => {
        if (generation === historyDetailGeneration) historyDetailRequests.settled(requested);
      });
  }

  const seenOfSeries = $derived.by(() => {
    if (route.page !== 'watchlist') return new Map<string, SeenEpisode[]>();
    if (profileActivity) return new Map(profileActivity.seenEpisodes());
    return historyDetails;
  });
  const seenCounts = $derived.by(() => {
    if (profileActivity)
      return new Map(
        [...profileActivity.seenEpisodes()].map(
          ([key, episodes]) => [key, episodes.length] as const,
        ),
      );
    const counts = new Map(
      (historyLease?.snapshot.value?.items ?? []).flatMap((entry) =>
        entry.title.type === 'tv' ? [[titleKey(entry.title), entry.episodes] as const] : [],
      ),
    );
    return counts;
  });
  /**
   * The Watchlist page's grid. Until its own selection answers, Overview's watchlist stands in, without what Continue
   * shows, so a series being watched is not drawn and then taken away.
   */
  const pageWatchlist = $derived(
    watchlistLease?.snapshot.value?.titles ??
      (overview && continueView
        ? withoutContinuing(overview.watchlist, continueView)
        : (overview?.watchlist ?? [])),
  );
  const savedCounts = $derived.by(() => {
    const counts = { all: 0, movie: 0, tv: 0 };
    const saved = profileActivity
      ? withoutContinuing(profileActivity.watchlist, { items: profileActivity.continueWatching })
      : pageWatchlist;
    for (const ref of saved) {
      counts.all++;
      counts[ref.type]++;
    }
    return counts;
  });
  const savedTitles = $derived(
    profileActivity
      ? withoutContinuing(profileActivity.watchlist, { items: profileActivity.continueWatching })
      : (route.page === 'watchlist'
          ? pageWatchlist
          : (overview?.watchlist ?? []).slice(0, watchlistNameLimit)
        ).flatMap((ref) => session.displayTitle(ref) ?? []),
  );
  const continueShelf = $derived(
    continueShelfEntries.filter((entry) => !facet || entry.title.type === facet),
  );
  /** Home's billboard: a new episode's series leads, staged behind an already-painted slide so it never hijacks. */
  const homeSlides = $derived.by(() => {
    const leads = newEpisodeSlides.filter((title) => !facet || title.type === facet);
    const ranked = featured.filter(featuredShown);
    if (!leads.length) return ranked;
    const led = new Set(leads.map(titleKey));
    const shown = untrack(() => slideShown);
    const visible = shown ? ranked.find((title) => sameTitle(title, shown)) : undefined;
    if (visible && !led.has(titleKey(visible))) {
      const rest = ranked.filter(
        (title) => !led.has(titleKey(title)) && !sameTitle(title, visible),
      );
      return [visible, ...leads, ...rest];
    }
    return [...leads, ...ranked.filter((title) => !led.has(titleKey(title)))];
  });
  /** These series' answers alone: a title page may have asked for one nobody follows. */
  const airingsOf = (ids: readonly number[]) => {
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- Built whole for one derived value and never mutated after.
    const map = new Map<number, Airing>();
    for (const id of ids) {
      const airing = airings.get(id);
      if (airing) map.set(id, airing);
    }
    return map;
  };
  // The library decides Continue Watching: a caught-up series whose next episode these dates put within its window
  // stays on the row. Every candidate's dates go, so whether one is caught up never waits on whether it is followed.
  // Sent again on each tick, so a new day is counted from.
  $effect(() => {
    void airingTick;
    const library = model;
    if (!library || !active) return;
    // Before the library's first snapshot names candidates, seed the worker with cached release dates from the
    // previous visit so caught-up series appear on the very first Continue Watching projection.
    if (!followCandidateSeries.length && !continueView && !profileActivity) {
      if (airings.all.size)
        void library.observeAiring(continueAiringFacts(airings.all)).catch(() => {});
      return;
    }
    const facts = continueAiringFacts(airingsOf(followCandidateSeries));
    // Never wipe seeded or live SharedWorker airing facts with an empty observation before Atlas has answered
    // (including the flush where continueView arrives before the async policy query names candidates).
    if (!facts.series.length && !airingLoaded) return;
    void library.observeAiring(facts).catch(() => {});
  });
  /** "Coming up" (den-core): each followed series' next episode or season premiere within a month, soonest first. */
  const comingUpReleases = $derived(policy?.comingUp ?? []);
  const comingUpRow = $derived(
    facet === 'movie'
      ? []
      : comingUpReleases.flatMap((release) => {
          const title = session.displayTitle({ type: 'tv', id: release.series });
          return title ? [{ title, release }] : [];
        }),
  );
  // The row names its own series: a followed series need not be on any shelf (most of a large library's are not),
  // and a card is drawn only for a named one, so it stayed empty where the Apple apps listed them.
  $effect(() => {
    if (!active || facet === 'movie') return;
    const refs = comingUpReleases
      .map(({ series }) => ({ type: 'tv' as const, id: series }))
      .filter((ref) => !session.displayTitle(ref) && !session.displayMissing(ref));
    if (refs.length) void nameLibraryTitles(session, refs).catch(() => {});
  });
  /** "From titles you follow": what their follows have brought that the viewer has not opened (follows-v1). */
  const followsRow = $derived(
    (updates?.row ?? []).filter((event) => !facet || event.title.type === facet),
  );
  /** "Aired", "Released" and "returns" never say a source was found, so the card does not claim it can be played. */
  function updateCaption(event: ShownUpdate): string {
    const day = outDay(event.date, i18n.language);
    if (event.type === 'episode')
      return i18n.format('updates.episodeAired', 'S{season}E{episode} · aired {day}', {
        season: event.season ?? 0,
        episode: event.episode ?? 0,
        day,
      });
    if (event.type === 'returns')
      return event.season === 1
        ? i18n.format('updates.premieres', 'Premieres {day}', { day })
        : i18n.format('updates.returns', 'Season {season} returns {day}', {
            season: event.season ?? 0,
            day,
          });
    return i18n.format('updates.released', 'Released {day}', { day });
  }
  const updateHref = (event: ShownUpdate) =>
    titleHref({
      ...event.card,
      ...(event.type === 'episode' ? { season: event.season, episode: event.episode } : {}),
    });
  const watchlistShelf = $derived(savedTitles.filter((title) => !facet || title.type === facet));
  /** Home's library shelves, top to bottom as drawn, and whether each has anything to show. */
  const shelves = $derived([
    { id: 'continue', filled: continueShelf.length > 0 },
    { id: 'downloading', filled: !facet && downloading.length > 0 },
    { id: 'watchlist', filled: watchlistShelf.length > 0 },
  ] as const);
  type Shelf = (typeof shelves)[number]['id'];
  /** The first shelf with anything on it: the one seen first, so the one mounted first. */
  const topShelf = $derived(shelves.find(({ filled }) => filled)?.id);
  const shelfMounted = (shelf: Shelf) => shelvesReady && (lowerShelvesReady || shelf === topShelf);
  // `shelves ready` is the milestone the budgets time: a named card on a shelf, or nothing left to name. A naming pass
  // the service refused readies the shelves with no card, which this must not count.
  $effect(() => {
    if (!model || !shelvesReady) return;
    if (
      continueShelf.length > 0 ||
      watchlistShelf.length > 0 ||
      (homeNamingRefs ?? []).every(
        (ref) => session.displayTitle(ref) || session.displayMissing(ref),
      )
    )
      startupMarkOnce('shelves ready');
  });

  function caption(entry: ContinueEntry): string | undefined {
    // A caught-up series waiting for its next episode says when that is out.
    if (entry.upcoming)
      return i18n.format('episode.out', 'Out {date}', {
        date: outDay(entry.upcoming, i18n.language),
      });
    // Otherwise the card's own year line.
    return entry.episode ? `S${entry.episode.season} · E${entry.episode.episode}` : undefined;
  }

  async function retryLibrary(): Promise<void> {
    if (!model || retryingLibrary) return;
    retryingLibrary = true;
    try {
      await model.retry();
    } catch {
      // The same failure surface stays in place; another press starts a fresh Worker attempt.
    } finally {
      retryingLibrary = false;
    }
  }
</script>

{#if !__DEN_TV_LEGACY_JS_CORE__}
  <KidTitleAccessDialog
    request={kidAccessRequest}
    onclose={() => (kidAccessRequest = null)}
    onconfirm={async (pin) => {
      const request = kidAccessRequest;
      const asKid = profiles?.mode === 'kid';
      if (
        !request ||
        !profiles ||
        (asKid
          ? session !== request.authority
          : profiles.kidTitleApprovalAuthority(request.kid.id) !== request.authority)
      )
        return { outcome: 'superseded' };
      const result = await profiles.setKidTitleApproval(
        request.kid.id,
        { type: request.title.type, id: request.title.id },
        request.allow,
        pin,
        asKid,
      );
      return finishKidTitleApprovalPresentation(request, kidAccessRequest, result, () =>
        session.notify(
          request.allow
            ? i18n.format('notice.allowedForChild', 'Allowed “{title}” for {name}', {
                title: request.title.title,
                name: request.kid.name,
              })
            : i18n.format('notice.removedFromChild', 'Removed “{title}” from {name}', {
                title: request.title.title,
                name: request.kid.name,
              }),
        ),
      );
    }}
  />
{/if}

{#if keptNotice || tmdbLimited}
  <p class="tmdb-limit" role="alert">
    {keptNotice
      ? i18n.phrase(keptNotice)
      : 'TMDB is temporarily limiting requests. Some titles may be missing; try again after a short wait.'}
  </p>
{/if}

{#if updateRequired}
  <section class="library-failure" role="alert">
    <h1>Update Den to open your library</h1>
    <p class="note">
      This library was updated by a newer version of Den. Update Den on this device, then open it
      again.
    </p>
    {#if !__DEN_TV__}
      <button type="button" class="retry" onclick={() => location.reload()}>
        {i18n.phrase('Reload')}
      </button>
    {/if}
  </section>
{:else if model && (!overview || !policyReady) && !serviceFailed}
  <!-- No spinner: a first read from den-edge draws its progress on the navigation bar, and any other open is too
       short to show one. The marker still holds the Router's scroll restore until the library is drawn. -->
  <div data-route-loading></div>
{:else if serviceFailed}
  <section class="library-failure" role="alert">
    <h1>Couldn’t open your library</h1>
    <p class="note">{model?.openFailure?.message ?? 'Den couldn’t start the library service.'}</p>
    <button type="button" class="retry" disabled={retryingLibrary} onclick={retryLibrary}>
      {retryingLibrary ? 'Trying again…' : 'Try again'}
    </button>
  </section>
{:else if route.page === 'addon' && addonRead && !AddonDetailScreen.current}
  <ScreenLoading screen={AddonDetailScreen} />
{:else if route.page === 'addon' && addonRead}
  {@const AddonDetail = AddonDetailScreen.current!}
  <AddonDetail
    client={addonRead}
    identity={route.identity}
    requestedVideoId={route.videoId}
    playback={scout?.playback}
    locale={interfaceLocale(i18n.language)}
    stateScope={session.identity.retainedScope}
    {model}
    addonState={model?.settings.value?.addonState}
    {addonActivity}
    {activityProfileId}
    jobs={hearthJobs}
    {active}
    resolveImdb={(type, imdbId, signal) =>
      session.content
        .query({ kind: 'title.by-imdb', type, imdbId }, signal)
        .then((answer) => (answer.title.state === 'ready' ? answer.title.value.id : null))}
  />
{:else if route.page === 'addon'}
  <section class="library-failure" role="alert">
    <h1>Service unavailable</h1>
  </section>
{:else if page && !DetailScreen.current}
  <ScreenLoading screen={DetailScreen} />
{:else if page}
  <!-- The player opens over this page rather than as a route of its own, so the page stays mounted
       and in front of the viewer as far as it knows: without `!playing` its trailer plays on under
       the film. Same reason the billboard below takes it. -->
  <DetailScreen.current
    {reel}
    {routes}
    {atlas}
    content={session.content}
    active={active && !playing}
    ref={page}
    address={titleSeason}
    playRequest={route.page === 'title' && route.play ? route : undefined}
    trailerRequested={route.page === 'title' && route.trailer === true}
    warningCategories={[...detailPrefs.warningCategories]}
    region={detailPrefs.region}
    ratingSources={[...detailPrefs.ratingSources]}
    autoplay={detailPrefs.autoplay}
    {scout}
    row={pageRow}
    live={pageLive}
    ontransport={pageLive?.deviceId && tvs.some((tv) => tv.id === pageLive.deviceId && tv.controls)
      ? transport
      : undefined}
    episodes={pageEpisodes}
    continued={pageContinue || undefined}
    seed={pageSeed}
    still={pageStill}
    {busy}
    {failure}
    {notice}
    model={downloadsModel}
    jobs={hearthJobs}
    onwatchlist={(title, on) => fromPage(toggleWatchlist(title, on))}
    following={updates?.following(followKey(page.type, page.id))}
    onfollow={updates && !__DEN_TV__
      ? (on: boolean) => fromPage(setFollow(followKey(page.type, page.id), on))
      : undefined}
    onseen={(title, seen) => fromPage(setSeen(title, seen))}
    onseason={markSeasonSeen}
    onreact={(title, reaction) => fromPage(setReaction(title, reaction))}
    onplay={play}
    {tvs}
    onplayhere={playHere}
    {remux}
    away={remuxAway && !!scout}
    blocked={remuxBlocked}
    playbackUnreachable={discovered.scoutUnreachable && !scout}
    onretryplayback={() => discovered.retry()}
    ceiling={detailPrefs.ceiling}
    onaskowner={askOwner}
    onepisode={markEpisodeSeen}
    shown={relatedShown}
    kidTitleAccessHandoff={__DEN_TV__ &&
    profiles?.mode === 'owner' &&
    profiles.choices.some((choice) => choice.role === 'kid' && choice.id)
      ? `${__DEN_TV_WEB_ORIGIN__ || location.origin}${titleHref(page)}`
      : undefined}
  />
{:else if route.page === 'person' && !PersonScreen.current}
  <ScreenLoading screen={PersonScreen} />
{:else if route.page === 'search' && !SearchScreen.current}
  <ScreenLoading screen={SearchScreen} />
{:else if route.page === 'person'}
  {@const personKey = followKey('person', route.id)}
  <PersonScreen.current
    id={route.id}
    content={session.content}
    {active}
    following={updates?.following(personKey)}
    onfollow={updates && !__DEN_TV__
      ? (on: boolean) => fromPage(setFollow(personKey, on))
      : undefined}
  />
{:else if route.page === 'service' && !ServiceScreen.current}
  <ScreenLoading screen={ServiceScreen} />
{:else if route.page === 'service'}
  <ServiceScreen.current
    id={route.id}
    country={route.country}
    content={session.content}
    {atlas}
    {atlasReady}
    atlasUnreachable={discovered.atlasUnreachable}
    onretry={() => discovered.retry()}
    minYear={prefs.minReleaseYear}
    excludedLanguages={prefs.excludedLanguages}
    {reel}
    {routes}
    shown={browseShown}
    authority={serviceHeroAuthority}
    {active}
  />
{:else if route.page === 'search'}
  <SearchScreen.current
    {query}
    {explore}
    content={session.content}
    {atlas}
    {prefs}
    shown={explore.chips?.includes('seen') ? shown : browseShown}
    seeds={[...seeds.watched, ...seeds.watchlisted]}
    owned={seeds.owned}
    watched={!__DEN_TV__ && (model || profileActivity) ? watched : undefined}
    {active}
  />
{:else if route.page === 'people' && !PeopleScreen.current}
  <ScreenLoading screen={PeopleScreen} />
{:else if route.page === 'people'}
  <PeopleScreen.current
    view={people}
    content={session.content}
    {atlas}
    {atlasReady}
    atlasUnreachable={discovered.atlasUnreachable}
    onretry={() => discovered.retry()}
  />
{:else if route.page === 'downloads'}
  {#if __DEN_TV_LEGACY_JS_CORE__ && !DownloadsScreen.current}
    <ScreenLoading screen={DownloadsScreen} />
  {:else if __DEN_TV_LEGACY_JS_CORE__}
    <DownloadsScreen.current jobs={hearthJobs ?? undefined} {active} />
  {:else if !session.administersHousehold}
    <p class="note">Downloads are managed by the Owner.</p>
  {:else if !downloadsModel && !scout?.jobs}
    <p class="note">
      Downloads live in your library, which this browser can’t keep. <a href="/settings">
        Link a TV
      </a> to keep them there.
    </p>
  {:else if !DownloadsScreen.current}
    <ScreenLoading screen={DownloadsScreen} />
  {:else}
    <DownloadsScreen.current jobs={hearthJobs ?? undefined} {active} />
  {/if}
{:else if route.page === 'watchlist'}
  {#if !model && !profileActivity}
    <p class="note">
      Your watchlist lives in your library, which this browser can’t keep. <a href="/settings">
        Link a TV
      </a> to keep it there.
    </p>
  {:else if !shelvesReady}
    <div data-route-loading><Loading label="Loading your watchlist" page /></div>
  {:else if !WatchlistScreen.current}
    <ScreenLoading screen={WatchlistScreen} />
  {:else}
    {@const slides = savedTitles.slice(0, 20)}
    {#if slides.length}
      <Billboard
        active={active && !playing}
        titles={slides}
        content={session.content}
        {reel}
        {routes}
        onplay={playHere && ((title) => playHere(title))}
        rowOf={billboardRowOf}
        onwatchlist={(title, on) => fromSlide(toggleWatchlist(title, on))}
        onseen={(title, on) => fromSlide(setSeen(title, on))}
        ondetail={() => (watchlistLead = true)}
        watchlistPage
      />
    {/if}
    <WatchlistScreen.current
      resume={continueEntries}
      saved={savedTitles}
      {savedCounts}
      {history}
      historyPage={historyLease?.snapshot.value
        ? displayHistoryPage(historyLease.snapshot.value as unknown as HistoryPage)
        : undefined}
      onhistorypage={model && !profileActivity ? requestHistoryPage : undefined}
      year={watchedYear}
      onyear={(year) => navigate(watchlistHref(year))}
      shapes={session.shapes}
      seen={seenOfSeries}
      {seenCounts}
      ondetails={requestHistoryDetails}
      {failure}
      ondismiss={dismiss}
      onremove={(title) => toggleWatchlist(title, false)}
      onseen={setSeen}
    />
  {/if}
{:else if session.kid && !facet && discovered.atlasUnreachable}
  <!-- Kid discovery deliberately has no saved-content fallback. Once live Atlas discovery has conclusively failed,
       replace the indefinite shelf load with the same retry authority People and service pages use. -->
  <section class="library-failure" role="alert" aria-label={i18n.text('nav.home')}>
    <p class="note">{i18n.phrase('Den’s server can’t be reached right now.')}</p>
    <button type="button" class="retry" onclick={() => discovered.retry()}>
      {i18n.phrase('Try again')}
    </button>
  </section>
{:else}
  <!-- The billboard reaches the top of the window and runs behind the navigation bar. -->
  <Billboard
    active={active && !playing}
    titles={homeSlides}
    loading={billboardLoading && !newEpisodeSlides.length}
    bind:showing={slideShown}
    onadvance={acceptStagedFeatured}
    content={session.content}
    {reel}
    {routes}
    onready={() => (heroReadyKey = heroKey)}
    onretained={(title, detail) =>
      void enrichPersonalBackdrop(
        keepsBillboard() ? session.identity.retainedScope : null,
        facet,
        fresh,
        title,
        detail,
      )}
    onplay={playHere && ((title) => playHere(title))}
    rowOf={model ? billboardRowOf : undefined}
    onwatchlist={(title, on) => fromSlide(toggleWatchlist(title, on))}
    onseen={(title, on) => fromSlide(setSeen(title, on))}
  />
  {#if updates}
    <!-- "ready" once the follows' facts are in and the lower shelves are mounted: "From titles you follow" is final. -->
    <i hidden data-follows-state={lowerShelvesReady ? updates.state : 'pending'}></i>
  {/if}
  {#if !shelvesReady && (!(retainedContinue || shelfPlan?.continue) || facet)}
    <div data-route-loading><Loading label="Loading your shelves" /></div>
  {:else}
    {#if shelfMounted('continue') && continueShelf.length}
      <WindowedPosterRow
        heading="Continue Watching"
        items={continueShelf}
        itemKey={(entry) => `${entry.title.type}:${entry.title.id}`}
        itemHref={(entry) => titleHref(entry.title)}
        itemLabel={(entry) => entry.title.title}
        onintent={admitContinueNames}
      >
        {#snippet children(entry, onscreen)}
          <PosterCard
            title={entry.title}
            caption={caption(entry)}
            badge={entry.isNew ? i18n.phrase('New') : undefined}
            progress={entry.fraction}
            live={liveClock(entry)}
            href={titleHref(entry.title)}
            continueWatching
            {onscreen}
          />
        {/snippet}
      </WindowedPosterRow>
    {:else if !shelvesReady && !facet && (shelfPlan?.continue || retainedContinue)}
      <PendingPosterRow heading="Continue Watching" />
    {/if}
    {#if lowerShelvesReady && followsRow.length}
      <WindowedPosterRow
        heading="From titles you follow"
        items={followsRow}
        itemKey={(event) => `${event.title.type}:${event.title.id}`}
        itemHref={updateHref}
        itemLabel={(event) => event.card.title}
      >
        {#snippet children(event, onscreen)}
          <PosterCard
            title={event.card}
            href={updateHref(event)}
            caption={updateCaption(event)}
            checkAvailability={false}
            {onscreen}
          />
        {/snippet}
      </WindowedPosterRow>
    {/if}
    {#if !facet && downloading.length && shelfMounted('downloading')}
      <WindowedPosterRow
        heading={downloadsHeading}
        aside={__DEN_TV__ ? undefined : { label: 'All downloads', href: '/downloads' }}
        items={downloading}
        itemKey={(download) => download.key}
        itemHref={(download) =>
          download.tmdbTitle
            ? titleHref({
                type: download.tmdbTitle.type,
                id: download.tmdbTitle.id,
                title: download.name,
                ...(download.season !== undefined ? { season: download.season } : {}),
              })
            : download.content
              ? addonContentHref(download.content, download.descriptor?.video)
              : '/downloads'}
        itemLabel={(download) => download.name}
        landscape
      >
        {#snippet children(download, onscreen)}
          {@const title = {
            type: download.tmdbTitle?.type ?? (download.target.kind === 'film' ? 'movie' : 'tv'),
            id: download.tmdbTitle?.id ?? 0,
            title: download.name,
            ...(download.poster?.startsWith('/')
              ? { posterPath: download.poster }
              : download.poster
                ? { posterUrl: download.poster }
                : {}),
          }}
          {@const href = download.tmdbTitle
            ? titleHref({
                type: download.tmdbTitle.type,
                id: download.tmdbTitle.id,
                title: download.name,
                ...(download.season !== undefined ? { season: download.season } : {}),
              })
            : download.content
              ? addonContentHref(download.content, download.descriptor?.video)
              : undefined}
          <DownloadPosterCard
            {download}
            {title}
            badge={download.fraction !== undefined && download.state === 'active'
              ? `${Math.floor(Math.min(download.fraction, 1) * 100)}%`
              : undefined}
            caption={jobHeadline(download)}
            progress={download.fraction}
            {href}
            {onscreen}
          />
        {/snippet}
      </WindowedPosterRow>
    {/if}
    {#if shelfMounted('watchlist') && watchlistShelf.length}
      <WindowedPosterRow
        heading="Watchlist"
        items={watchlistShelf}
        itemKey={(title) => `${title.type}:${title.id}`}
        itemHref={titleHref}
        itemLabel={(title) => title.title}
        onintent={admitWatchlistNames}
      >
        {#snippet children(title, onscreen)}
          <PosterCard {title} href={titleHref(title)} {onscreen} />
        {/snippet}
      </WindowedPosterRow>
    {:else if !lowerShelvesReady && !facet && shelfPlan?.watchlist}
      <PendingPosterRow heading="Watchlist" />
    {/if}
    {#if lowerShelvesReady && comingUpRow.length}
      <WindowedPosterRow
        heading="Coming up"
        items={comingUpRow}
        itemKey={({ title }) => `${title.type}:${title.id}`}
        itemHref={({ title }) => titleHref(title)}
        itemLabel={({ title }) => title.title}
      >
        {#snippet children({ title, release }, onscreen)}
          {@const day = outDay(release.date, i18n.language)}
          <PosterCard
            {title}
            caption={release.premiere
              ? i18n.format('comingUp.season', 'Season {season} · {day}', {
                  season: release.season,
                  day,
                })
              : i18n.format('comingUp.episode', 'New episode · {day}', { day })}
            href={titleHref({ ...title, season: release.season, episode: release.episode })}
            comingUp
            {onscreen}
          />
        {/snippet}
      </WindowedPosterRow>
    {/if}
    {#if !facet}
      {#if homeMetadataReady && HomeCatalogue}
        <HomeCatalogue
          {rows}
          shown={browseShown}
          browseReady={homeBrowseReady}
          browseIdentity="home"
          showServices
          services={directoryState.services}
          servicePending={directoryServices !== null &&
          (!directoryServices || directoryState.pending)
            ? servicePicks.length
            : 0}
          serviceEmpty={directoryServices !== false &&
          !directoryState.pending &&
          !directoryState.services.length &&
          (directoryServices === null || !directoryState.failed)
            ? 'Services unavailable'
            : undefined}
          serviceRecovery={directoryState.retrying
            ? 'retrying'
            : !directoryState.pending && directoryState.failed
              ? 'failed'
              : undefined}
          onServiceRetry={retryDirectories}
          onServiceVisible={() => void admitDirectories()}
          onServiceIntent={primeService}
        />
      {:else}
        <!-- Keep Home scrollable while its optional catalogue code waits behind the first useful paint. Reusing the
             real shelf placeholder preserves geometry without parsing or mounting Browse's loaders. -->
        <div aria-hidden="true" data-pending-catalogue>
          <PendingPosterRow heading="Browse" shelf={false} />
          <PendingPosterRow heading="More to explore" shelf={false} />
        </div>
      {/if}
      {#if addonRead && homeMetadataReady && AddonCataloguesScreen.current}
        {@const AddonCatalogues = AddonCataloguesScreen.current}
        <AddonCatalogues client={addonRead} />
      {/if}
    {/if}
    {#if facet && homeMetadataReady && HomeCatalogue}
      <HomeCatalogue
        {rows}
        shown={browseShown}
        browseReady
        browseIdentity={facet}
        showServices={false}
        onServiceIntent={primeService}
      />
    {/if}
  {/if}
{/if}

{#if active && playing && scout && (scout.playback || remux !== null) && !PlayerScreen.current}
  <!-- Over the page as the player would be, which it has made inactive: without this a player whose chunk couldn't
       be had left Play doing nothing, and the page's trailer stopped. -->
  <div class="player-screen" role="dialog" aria-modal="true" aria-label={playing.title.title}>
    <ScreenLoading screen={PlayerScreen} />
    <button class="close" onclick={closePlayer}>Close</button>
  </div>
{:else if active && playing && scout && (scout.playback || remux !== null) && PlayerScreen.current}
  {@const target = playing}
  {@const after = typeof following === 'object' ? following : null}
  <!-- A session names one source: a shared scout goes with the shared subtitles, a library's with its own. -->
  {@const guestSource = !!sharedInstallOf(scout.install)}
  {@const releaseAuthority = [
    `${session.identity.kind}:${session.identity.id}`,
    session.identity.libraryKey,
    session.household.identity.libraryKey,
    scout.install,
    scout.base,
  ] as const}
  <!-- Keyed by the title alone: the next episode plays in the same player (`playEpisode`), so the video in fullscreen
       — and a Chromecast it is cast to — carries on into it. Authority replacement deliberately remounts it: an
       old source session and its late lookups cannot survive a profile/library/household/add-on change. A different
       title also renders before the ordinary effect clears its predecessor's episode list, so that prop is gated. -->
  {#key `${titleKey(target.title)}:${JSON.stringify(releaseAuthority)}`}
    <PlayerScreen.current
      title={target.title}
      season={target.season}
      episode={target.episode}
      filename={target.filename}
      allowCinema={target.allowCinema}
      content={session.content}
      region={detailPrefs.region}
      {scout}
      {releaseAuthority}
      {routes}
      remux={remux ?? '/remux'}
      playback={scout.playback}
      subtitles={installsOf(plugins, routes, 'subs').filter(
        (install) => !!sharedInstallOf(install) === guestSource,
      )}
      audioLanguage={playbackPrefs.audioLanguage}
      interfaceLanguage={playbackPrefs.interfaceLanguage}
      viewerLanguages={session.identity.libraryKey === null ? navigator.languages : undefined}
      subtitleLanguage={playbackPrefs.hasExplicitSubtitlePreference
        ? (playbackPrefs.subtitleLanguage ?? null)
        : undefined}
      shownSubtitleLanguages={playbackPrefs.shownSubtitleLanguages}
      maxSubtitlesPerLanguage={playbackPrefs.maxSubtitlesPerLanguage}
      autoSkip={playbackPrefs.autoSkipSegments}
      playbackSourcePolicy={playbackPrefs.playbackSourcePolicy}
      preferredPlaybackSource={playbackPrefs.preferredPlaybackSource}
      resume={resumePoint(target)}
      next={after ? `S${after.season} · E${after.episode}` : undefined}
      nextEpisode={target.season !== undefined && target.episode !== undefined && following !== null
        ? (following ?? 0)
        : undefined}
      onprogress={(fraction, seconds, at, playing) =>
        void progressed({ title: target.title, ...at }, fraction, seconds, playing)}
      onfinalprogress={(fraction, seconds, at) =>
        finalProgressed({ title: target.title, ...at }, fraction, seconds)}
      onmanagedplayback={scout.playback ? preparePlaybackReceipts : undefined}
      onplaybacksourcepreference={rememberPlaybackSource}
      playbackReceiptHandoffAsOwner={session.administersHousehold}
      onplaybackreceipthandoff={requestPlaybackReceiptHandoff}
      onnext={after
        ? () => advanceAfterFinalProgress(target, { title: target.title, ...after })
        : target.season !== undefined && (following === undefined || following === true)
          ? () => findFollowing(target)
          : undefined}
      seasons={playingSeasons}
      episodeProgress={(season, episode) =>
        // The open page's rows are keyed by season and episode alone, so they are this series' only while its page
        // is the one open under the player; another series' page would lend its own progress.
        page?.type === target.title.type && page.id === target.title.id
          ? episodeProgress(pageEpisodes.get(`${season}:${episode}`), pageRow)
          : 0}
      onepisode={(at) => void advance({ title: target.title, ...at })}
      oncontrols={(controls) => (tvControls = controls)}
      onstarted={() => remotePlayStarted(target)}
      onfailed={(failure) => remotePlayFailed(target, failure)}
      onwatchlist={() => toggleWatchlist(target.title, true)}
      watchlisted={page?.type === target.title.type &&
        page.id === target.title.id &&
        titleState(pageRow).listed}
      {addonActivity}
      {activityProfileId}
      onclose={closePlayer}
    />
  {/key}
{/if}

{#if finalProgressRecovery}
  {@const receipt = finalProgressRecovery}
  <div
    class="player-screen final-progress-recovery"
    role="alertdialog"
    aria-modal="true"
    aria-labelledby="final-progress-title"
  >
    <h2 id="final-progress-title">
      {receipt.saving ? i18n.phrase('Saving…') : i18n.phrase('Couldn’t save where you stopped')}
    </h2>
    {#if !receipt.saving}
      <button
        bind:this={finalProgressRetryButton}
        type="button"
        class="retry"
        onclick={() => void saveFinalProgress(receipt)}
      >
        {i18n.phrase('Try again')}
      </button>
      <button type="button" class="close" onclick={() => removeFinalProgress(receipt.operationId)}>
        {i18n.phrase('Leave unsaved')}
      </button>
    {/if}
  </div>
{/if}

<style>
  .tmdb-limit {
    position: relative;
    z-index: 4;
    margin: 0 0 18px;
    padding: 12px 16px;
    border: 1px solid var(--accent-outline-45);
    border-radius: 12px;
    background: var(--accent-surface);
    color: var(--fg);
  }

  .note {
    color: var(--muted);
  }

  .library-failure {
    max-width: 520px;
    margin: 48px auto;
    text-align: center;
  }

  .library-failure h1 {
    margin-bottom: 8px;
    font-size: clamp(1.5rem, 5vw, 2rem);
  }

  .retry {
    min-height: 44px;
    margin-top: 8px;
    padding: 8px 18px;
    border: 1px solid var(--accent-outline-55);
    border-radius: 999px;
    background: var(--accent);
    color: var(--bg);
    font: inherit;
    font-weight: 700;
    cursor: pointer;
  }

  .retry:disabled {
    cursor: wait;
    opacity: 0.65;
  }

  .player-screen {
    position: fixed;
    inset: 0;
    z-index: 50;
    display: grid;
    place-content: center;
    justify-items: center;
    gap: 8px;
    padding: 0 var(--gutter);
    background: #000;
    color: #fff;
    text-align: center;
  }

  .close {
    min-height: 44px;
    padding: 8px 16px;
    border: 1px solid rgb(255 255 255 / 0.3);
    border-radius: 999px;
    background: none;
    color: inherit;
    cursor: pointer;
  }

  .final-progress-recovery {
    z-index: 70;
  }

  .final-progress-recovery h2 {
    max-width: 520px;
  }
</style>
