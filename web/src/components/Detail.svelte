<script lang="ts">
  import { untrack } from 'svelte';
  import DetailMedia from './DetailMedia.svelte';
  import { stableViewportHeight } from '../lib/stableViewportHeight';
  import type { Routes } from '../lib/routes';
  import Loading from './Loading.svelte';
  import { type Credit, type Episode, type TitleDetail } from '../lib/detail';
  import {
    episodeProgress,
    markableEpisodes,
    seriesPresentation,
    seriesSeenOverride,
    type Ratings,
  } from '../lib/detailPresentation';
  import { RESUME_FLOOR, WATCHED } from '../lib/actions';
  import type { ContinueEntry, MediaType, Title } from '../lib/library';
  import type { EpisodeRow, TitleRow } from '../lib/wire';
  import PersonCard from './PersonCard.svelte';
  import PosterRow from './PosterRow.svelte';
  import TitleActions from './TitleActions.svelte';
  import Button from './Button.svelte';
  import Confirm from '../settings/Confirm.svelte';
  import TitleMetadata from './TitleMetadata.svelte';
  import ProductionMetadata from './ProductionMetadata.svelte';
  import DetailTabs from './DetailTabs.svelte';
  import EpisodeCard from './EpisodeCard.svelte';
  import SeasonDownload from './SeasonDownload.svelte';
  import { downloadEpisode, recheckEpisode } from '../lib/seasonDownloads.svelte';
  import DetailIcon from './DetailIcon.svelte';
  import ContinuePlayback from './ContinuePlayback.svelte';
  import RelatedTitles from './RelatedTitles.svelte';
  import TitleSources from './TitleSources.svelte';
  import type { PlayVerdict } from '../lib/sourceAvailability';
  import { isBlocked } from '../lib/parental';
  import { blockedTitles } from '../lib/blockedTitles.svelte';
  import Trailer from './Trailer.svelte';
  import { sharedInstallOf } from '../lib/grants';
  import { premeasureLink } from '../lib/remux';
  import type { Addon } from '../lib/scout';
  import { navigate, navigateBack } from '../lib/navigation';
  import { named } from '../lib/pageTitle';
  import { nameTab } from '../lib/tabName.svelte';
  import { titleHref, type TitleSeason } from '../lib/route';
  import { activateLinkInPlace } from '../lib/linkActivation';
  import { startupMarkOnce } from '../lib/startupTiming';
  import type { IconicStudio } from '../lib/iconicStudios';
  import { NO_FACTS, type TitleFacts } from '../lib/titleFacts';
  import { toastContext } from '../lib/toast';
  import { whenIdle } from '../lib/idle';
  import { observeNearViewport } from '../lib/nearViewport';
  import { yieldTask } from '../lib/taskYield';
  import type { LibraryModel } from '../lib/libraryModel.svelte';
  import type { HearthJobsStore } from '../lib/hearthJobs.svelte';
  import type { ContentServiceClientPort } from '../lib/contentServiceClient';
  import type { ContentTitleExtrasField, OptionalContent } from '../lib/contentServiceProtocol';
  import type { Warning } from '../lib/contentWarnings';
  import type { MenuItem } from '../lib/titleActions';
  import type { HouseholdTv } from '../lib/householdTvs';
  import { i18n } from '../lib/i18n.svelte';
  import { airedThrough, seriesStatusBadge, withAiring } from '../lib/airing';
  import { airingStore } from '../lib/airing.svelte';
  import { availability } from '../lib/availability.svelte';

  type Reaction = TitleRow['reaction']['value'];
  let {
    ref,
    active = true,
    reel = null,
    routes = {},
    atlas = null,
    content,
    warningCategories = [],
    region = 'US',
    autoplay = true,
    scout = null,
    ratingSources = ['imdb', 'tmdb', 'rottenTomatoes', 'metacritic'],
    row,
    live,
    episodes,
    continued,
    busy,
    failure,
    notice,
    onwatchlist,
    following = false,
    onfollow,
    onseen,
    onreact,
    onplay,
    tvs = [],
    onplayhere,
    ontransport,
    remux = null,
    away = false,
    blocked = false,
    playbackUnreachable = false,
    onretryplayback,
    ceiling = undefined,
    onepisode,
    onseason,
    shown = () => true,
    seed,
    still,
    model,
    jobs,
    address,
    playRequest,
    trailerRequested = false,
    kidTitleAccessHandoff,
    onaskowner,
  }: {
    /** A Kid's way to ask the Owner (by PIN) to allow a title its policy withholds; absent for anyone else. */
    onaskowner?: (title: Pick<Title, 'type' | 'id' | 'title'>) => void;
    ref: { type: MediaType; id: number };
    /**
     * The season the address names (`?season=2`), with the title it is for. Only the page of that title, while it is
     * the one on screen, reads it: a retained page of another title keeps the season it was showing.
     */
    address?: TitleSeason;
    /** Address-bar intent from a player link opened directly or in another tab. */
    playRequest?: { season?: number; episode?: number; filename?: string };
    /** Address-bar intent from an exact trailer link opened directly or in another tab. */
    trailerRequested?: boolean;
    /** Exact public route a TV names for browser-only persistent Kid title administration. */
    kidTitleAccessHandoff?: string;
    active?: boolean;
    reel?: string | null;
    routes?: Routes;
    /** Where this page reaches atlas, whose index names the titles closest to this one; null where it can't. */
    atlas?: string | null;
    /** The Worker-owned, normalized content boundary. Provider keys never enter this component. */
    content: ContentServiceClientPort;
    warningCategories?: string[];
    region?: string;
    ratingSources?: string[];
    autoplay?: boolean;
    scout?: Addon | null;
    row: TitleRow | undefined;
    /**
     * Where this title is playing right now on some device, as a clock that ticks (`livePosition`), and how far in
     * when its runtime is known.
     */
    live?: {
      clock: string;
      episode?: { season: number; episode: number };
      device?: string;
      deviceId?: string;
      /** Fresh enough for pause/seek; retained ten-minute leases offer Resume only. */
      active?: boolean;
      playing: boolean;
      fraction?: number;
    };
    episodes: Map<string, EpisodeRow>;
    /** This series' Continue Watching entry, as Home's row shows it: what Play resumes or starts next. */
    continued?: Pick<ContinueEntry, 'episode' | 'fraction'>;
    busy: boolean;
    failure: string | null;
    notice: string | null;
    onwatchlist: (title: Title, on: boolean) => void;
    /** Whether the profile follows this title (den-spec follows-v1); no Follow without `onfollow`. */
    following?: boolean;
    onfollow?: (on: boolean) => void | Promise<unknown>;
    onseen: (title: Title, on: boolean) => void;
    onreact: (title: Title, reaction: Reaction) => void;
    /** Absent for a guest, who has no TV to send to — `TitleActions` already omits the button without it. */
    onplay?: (tv: string, title: Title, season?: number, episode?: number) => void;
    /** The household's TVs, the one used last first: one Play on TV each. */
    tvs?: readonly HouseholdTv[];
    onplayhere?: (
      title: Title,
      season?: number,
      episode?: number,
      filename?: string,
      allowCinema?: boolean,
    ) => void;
    /** Controls the command-capable household TV that authored `live`; absent for another or older device. */
    ontransport?: (action: 'play' | 'pause' | 'skip', offsetSeconds?: number) => Promise<boolean>;
    /** Where den-remux answers (`findRemux`) for playback and link premeasurement. */
    remux?: string | null;
    /** A library member whose device reaches no den-remux route, so nothing plays here: `TitleActions` says where it does. */
    away?: boolean;
    /** That device was refused the home network by the browser itself, which `TitleActions` says instead. */
    blocked?: boolean;
    /** The configured playback server (Hearth / Scout) timed out or answered 5xx instead of being absent. */
    playbackUnreachable?: boolean;
    /** Retries service discovery when the playback server was unreachable. */
    onretryplayback?: () => void;
    /**
     * The household's parental ceiling (`den.maturityCeiling`). A title rated above it loses Play, Sources,
     * its episodes and its trailer, exactly as on the TV (`DetailView+Sections.parentalBlocked`).
     */
    ceiling?: 'pg13' | 'r';
    onepisode: (title: Title, season: number, episode: number, seen: boolean) => void;
    /**
     * Mark a whole season at once, in one write rather than one per episode. Optional: a surface that has no
     * way to write a season simply shows no season control, rather than one that half works.
     */
    onseason?: (
      title: Title,
      season: number,
      episodes: number[],
      seen: boolean,
    ) => void | Promise<unknown>;
    shown?: (title: Title) => boolean;
    /**
     * What the page that linked here already knew about this title.
     *
     * Only its artwork is wanted: TMDB is asked for the rest, and until it answers this hero had
     * nothing to paint but a grey placeholder — so opening a title from Home went picture, blank,
     * picture. The row or billboard that was just pressed is holding the poster and backdrop.
     */
    seed?: Title;
    /**
     * The poster the pressed card was showing (`notePressed`). It is already loaded, so it paints with the page,
     * under the backdrop that has yet to arrive.
     */
    still?: string;
    model?: LibraryModel | null;
    jobs?: HearthJobsStore | null;
  } = $props();

  /** The backdrop the hero will end up using, where the page that linked here knew it. */
  const seedStill = $derived(
    seed?.backdropPath ? `https://image.tmdb.org/t/p/w1280${seed.backdropPath}` : null,
  );
  /**
   * Otherwise a poster, the pressed card's own first: drawn blurred and dimmed under the backdrop, the way a title
   * with no backdrop shows its poster (`DetailMedia`). Sharp, a portrait picture cropped to the hero's frame read
   * as a zoom when the backdrop replaced it.
   */
  const placeholder = $derived(
    seedStill
      ? undefined
      : (still ??
          (seed?.posterPath ? `https://image.tmdb.org/t/p/w780${seed.posterPath}` : undefined)),
  );
  const DETAIL_POSTER_SIZES =
    '(max-width: 759px) clamp(96px, 22vw, 180px), clamp(110px, 11vw, 160px)';
  const detailPosterSrcset = (path: string) =>
    [
      `https://image.tmdb.org/t/p/w342${path} 342w`,
      `https://image.tmdb.org/t/p/w500${path} 500w`,
    ].join(', ');
  const panel = $props.id();

  /** Escape leaves the page, as the remote's dedicated Back does on a TV. ArrowLeft remains directional input:
   * at the edge of an action row it must stop there rather than unexpectedly traversing browser history.
   *
   * Only from the page itself. A key pressed while typing is text, not navigation; one another control has
   * already answered is spoken for; and Escape inside full screen belongs to the video, which the browser
   * takes before this ever sees it.
   */
  $effect(() => {
    if (!active) return;
    const back = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      if (document.fullscreenElement) return;
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        target.closest('input, textarea, select, [contenteditable]')
      ) {
        return;
      }
      event.preventDefault();
      navigateBack();
    };
    window.addEventListener('keydown', back);
    return () => window.removeEventListener('keydown', back);
  });
  /**
   * Whether the trailer is open in YouTube's embed.
   *
   * The way a viewer sees a trailer when this page cannot play one itself — no HLS master for it, the
   * media refused, a browser that plays neither. Until now the button left the site for YouTube, so
   * every such case read as "no trailer here".
   */
  let trailerOpen = $state(false);
  let kidTitleAccessHandoffOpen = $state(false);
  let handledPlayRequest = $state<string>();
  let handledTrailerRequest = $state(false);

  $effect(() => {
    void kidTitleAccessHandoff;
    kidTitleAccessHandoffOpen = false;
  });

  $effect(() => {
    if (!playRequest) {
      handledPlayRequest = undefined;
      return;
    }
    const d = detail;
    // A title-only series request must use the same authoritative target as the mounted Play and Sources
    // controls. In particular, do not turn seriesPresentation's premiere-gated absence back into Library's
    // compatibility S1E1 fallback. Hand that target through too; an explicitly addressed episode remains
    // independently playable even when the title has not premiered.
    const coordinate = playRequest.episode == null ? playbackTarget : playRequest;
    if (!active || !d || !onplayhere || !coordinate) return;
    // Keyed by the resolved coordinate and filename, not the request's object: the Router replaces that object on
    // every address rewrite without making a new request.
    const requestKey = `${coordinate.season ?? ''}:${coordinate.episode ?? ''}:${playRequest.filename ?? ''}`;
    if (handledPlayRequest === requestKey) return;
    handledPlayRequest = requestKey;
    onplayhere(d.title, coordinate.season, coordinate.episode, playRequest.filename);
  });

  $effect(() => {
    if (!trailerRequested) {
      handledTrailerRequest = false;
      return;
    }
    if (!active || handledTrailerRequest || !detail?.trailer) return;
    handledTrailerRequest = true;
    trailerOpen = true;
  });

  function closeTrailer() {
    trailerOpen = false;
    if (trailerRequested && detail)
      navigate(titleHref({ ...detail.title, season: requestedSeason }), true);
  }
  /**
   * A scout shared through a grant answers no `/stream` or `/play` (den-edge refuses both on its `~<gid>` base), so
   * the legacy release list is not offered; durable Hearth downloads are gated strictly by `jobs.canMutate`.
   */
  const guestScout = $derived(!!scout && !!sharedInstallOf(scout.install));
  $effect(() => {
    if (!active || !jobs) return;
    return jobs.observe();
  });
  // Away from home a play asks den-remux for a session that fits the link. Timing it while this page is read lets the
  // first play's request carry it, rather than start a session only to measure and start another. Given up on when
  // the page stops being the active one — which pressing Play does.
  $effect(() => {
    if (!active || !onplayhere || !remux || !playbackTarget) return;
    return premeasureLink(remux);
  });
  let sourcesPanel = $state<TitleSources>();
  const notify = toastContext();
  let sourceRecheck = 0;
  $effect(() => {
    void active;
    void model;
    void ref.type;
    void ref.id;
    void displayedSeason;
    sourceRecheck++;
  });
  let transportBusy = $state(false);
  let optimisticPlaying = $state<boolean>();
  const transportPlaying = $derived(optimisticPlaying ?? live?.playing ?? false);
  $effect(() => {
    if (optimisticPlaying !== undefined && live?.playing === optimisticPlaying)
      optimisticPlaying = undefined;
  });
  async function transport(action: 'play' | 'pause' | 'skip', offsetSeconds?: number) {
    if (!ontransport || transportBusy) return;
    transportBusy = true;
    const sent = await ontransport(action, offsetSeconds);
    transportBusy = false;
    if (!sent) {
      notify?.('Couldn’t reach your TV. Check that Den is open.');
      return;
    }
    if (action === 'play') optimisticPlaying = true;
    if (action === 'pause') optimisticPlaying = false;
  }
  let sourceTarget = $state<{ season: number; episode: number } | undefined>();
  /**
   * TMDB answers are immutable here: each refresh replaces the whole answer. Keep them shallow-reactive so the
   * first detail flush does not proxy every property and array walk. In a 4x-CPU trace, the tracked cast merge alone
   * spent 24 ms in this flush.
   */
  let detail = $state.raw<TitleDetail | null | undefined>();
  let cinemaPlayTarget = $state<{ title: Title; season?: number; episode?: number }>();
  let cinemaAsking = $state(false);
  let cinemaReturnFocus: HTMLElement | undefined;
  const cinemaOnly = $derived(
    detail?.title && availability.reason(detail.title) === 'only_cinema_recordings',
  );
  $effect(() => {
    const current = detail;
    if (active && current)
      availability.want({ ...current.title, imdbId: current.imdbId ?? undefined });
  });
  let detailFailure = $state.raw<OptionalContent<TitleDetail>>();
  /** The active profile's content policy does not allow this title: nothing about it is shown or offered. */
  let withheld = $state(false);
  /** The curated studios credited on this title; undefined while they are asked for. */
  let iconicStudios = $state.raw<IconicStudio[] | undefined>();
  /** atlas's facts about this title; undefined while they are asked for. */
  let titleFacts = $state.raw<TitleFacts | undefined>();
  /** The cast row shows the top of the bill and goes on as it is scrolled to its end: a long series lists hundreds. */
  const CAST_PAGE = 20;
  let castShown = $state(CAST_PAGE);
  /**
   * PersonCard and BrowseRow are the deep trees at the foot of a detail page. Their reserved geometry mounts a task
   * after the top of the page (`tailReady`), and their live DOM later still: the phone trace's single ~40 ms ParseHTML
   * task was mostly these two sections. A scroll promotes them at once; otherwise they begin after paint, in idle time.
   */
  const CAST_DOM_CHUNK = 4;
  let castMounted = $state(0);
  let tailReady = $state(false);
  let tailStarted = $state(false);
  let tailRoot = $state<HTMLDivElement>();
  function castEnd(node: HTMLElement) {
    $effect(() => {
      if (!active || castShown >= cast.length) return;
      const observer = new IntersectionObserver(
        (entries) => {
          if (entries.some((e) => e.isIntersecting)) castShown += CAST_PAGE;
        },
        { rootMargin: '200px' },
      );
      observer.observe(node);
      return () => observer.disconnect();
    });
  }
  /**
   * Whether the household's ceiling blocks this title. The page still exists — it names the title, its year and
   * its rating, as the TV's does — but nothing that plays it is offered: no Play, no Sources, no episodes and no
   * trailer. Unknown ratings are not blocked (`parental.isBlocked`), so an unrated title reads as it always did.
   */
  const restricted = $derived(!!detail && isBlocked(detail.certifications, region, ceiling));
  // Shared with the poster's own ⋯ menu (`blockedTitles.ts`), so it can hide Play for a title this browser
  // already knows the household's ceiling refuses, without a certification fetch of its own.
  $effect(() => {
    if (detail) blockedTitles.mark(ref, restricted);
  });
  let season = $state<number | null>(null);
  /**
   * The season in this page's address (`?season=2`), when the address is for this title; undefined for none, or
   * for one the address names that this page is not.
   */
  const requestedSeason = $derived(
    ref.type === 'tv' && address?.type === ref.type && address.id === ref.id
      ? address.season
      : undefined,
  );
  /** The `requestedSeason` already applied to `season`; null until the detail has answered. */
  let seasonAsked: number | undefined | null = null;
  /** The episode in this page's address (`?season=2&episode=3`), when the address is for this title and names one. */
  const requestedEpisode = $derived(requestedSeason !== undefined ? address?.episode : undefined);
  /** The `season:episode` of the address already brought into view, so a page shown again is left where it was. */
  let episodeAsked: string | undefined;
  /** The episode the address just brought into view, marked until its highlight has faded. */
  let addressedEpisode = $state<number | null>(null);
  let episodeList = $state<HTMLOListElement>();
  /** The season the address names, where the series has it; otherwise the page's own choice. */
  const openingSeason = (d: TitleDetail, asked: number | undefined) =>
    asked !== undefined && d.seasons.some((s) => s.number === asked)
      ? asked
      : untrack(() => seriesPresentation(d, episodes, row, continued).initialSeason);
  /** The displayed season's episodes as TMDB lists them. */
  let tmdbSeasonEpisodes = $state.raw<Episode[] | null | undefined>();
  let displayedSeason = $state<number | null>(null);
  /** Atlas's release dates for this series (`airing.ts`), where it has them: the one date every surface here reads. */
  const airings = $derived(airingStore(content));
  const airing = $derived(ref.type === 'tv' ? airings.get(ref.id) : undefined);
  /** The displayed season's episodes, dated by atlas where it dates them. */
  const seasonEpisodes = $derived(
    tmdbSeasonEpisodes && displayedSeason !== null
      ? withAiring(tmdbSeasonEpisodes, displayedSeason, airing)
      : tmdbSeasonEpisodes,
  );
  let seasonLoading = $state(false);
  /**
   * Episode cards are comparatively deep trees (art, progress, actions and a menu). A long season used to create
   * every one in the promise callback's single Svelte flush: 50 cards added 941 nodes and one 56 ms task at 4x CPU.
   * Keep the list's complete geometry from the first paint, then replace its inert slots a few cards per task.
   */
  const EPISODE_CHUNK = 4;
  let episodeLimit = $state(0);
  let retry = $state(0),
    seasonRetry = $state(0);
  let extrasRetry = $state(0);
  let extrasFailed = $state.raw<ContentTitleExtrasField[]>([]);
  let extrasBusy = $state(false);
  let extrasRecovered = $state(false);
  let extrasRetryButton = $state.raw<HTMLButtonElement>();
  let extrasRecoveryStatus = $state.raw<HTMLParagraphElement>();
  let extrasFocusFallback = $state.raw<HTMLHeadingElement>();
  let restoreExtrasFocus = false;
  function trackExtrasFocus(event: FocusEvent) {
    if (restoreExtrasFocus && event.target !== extrasRetryButton) restoreExtrasFocus = false;
  }
  let ratings = $state.raw<Ratings | null>(null);
  let warnings = $state.raw<Warning[] | undefined>();

  // Props arrive through one component input object. Publishing an unrelated one (for example fresh library rows
  // after a provider sync) can therefore make expressions that read `ref` or the region run again even when both
  // values are unchanged. Keep the request behind a primitive identity: re-evaluating this derived
  // to the same string does not tear down the loaded detail — and its playing `DetailMedia` — just because another
  // prop changed.
  const detailRequest = $derived(`${ref.type}:${ref.id}\u0000${region}`);
  $effect(() => {
    void detailRequest;
    const [current, country] = untrack(() => [{ type: ref.type, id: ref.id }, region] as const);
    void retry;
    const controller = new AbortController();
    detail = undefined;
    detailFailure = undefined;
    withheld = false;
    season = null;
    seasonAsked = null;
    tmdbSeasonEpisodes = undefined;
    displayedSeason = null;
    castShown = CAST_PAGE;
    castMounted = 0;
    tailReady = false;
    tailStarted = false;
    void content
      .query({ kind: 'title.detail', title: current, region: country }, controller.signal)
      .then(({ detail: loaded }) => {
        if (controller.signal.aborted) return;
        // The active profile's policy refused the title (a deep link, or Back after a profile switch).
        withheld =
          loaded.state === 'unavailable' &&
          loaded.provider === 'atlas' &&
          loaded.reason === 'refused';
        detailFailure = loaded.state === 'ready' ? undefined : loaded;
        detail = loaded.state === 'ready' ? loaded.value : null;
        seasonAsked = untrack(() => requestedSeason);
        season = detail ? openingSeason(detail, seasonAsked) : null;
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          detailFailure = undefined;
          detail = null;
        }
      });
    return () => controller.abort();
  });

  // A different season starts with its first screenful. Fixed slots below it keep later sections and saved scroll
  // positions still while the rest is filled in; none are capped, and every episode becomes an ordinary card.
  $effect(() => {
    const [loaded, picked] = [seasonEpisodes, displayedSeason];
    untrack(() => {
      episodeLimit = loaded && picked !== null ? Math.min(EPISODE_CHUNK, loaded.length) : 0;
    });
  });

  // One task boundary per small batch gives input and paint a chance between cards. Leaving this retained page stops
  // its remaining work; returning continues from the first batch rather than filling a hidden route in the meantime.
  $effect(() => {
    const [loaded, picked, visible] = [seasonEpisodes, displayedSeason, active];
    if (!visible || !loaded || picked === null || loaded.length <= EPISODE_CHUNK) return;
    let live = true;
    void (async () => {
      while (live && untrack(() => episodeLimit) < loaded.length) {
        await yieldTask();
        if (
          !live ||
          !active ||
          untrack(() => seasonEpisodes) !== loaded ||
          untrack(() => displayedSeason) !== picked
        )
          return;
        episodeLimit = Math.min(loaded.length, untrack(() => episodeLimit) + EPISODE_CHUNK);
      }
    })();
    return () => {
      live = false;
    };
  });

  const extrasRequest = $derived(
    `${ref.type}:${ref.id}\u0000${region}\u0000${i18n.language}\u0000${warningCategories.slice().sort().join('\u0001')}`,
  );
  /** The `extrasRequest` whose answer is already on the page: Back to a retained page keeps it rather than asking again. */
  let extrasAnswered: string | null = null;
  let extrasAttemptAnswered = -1;
  $effect(() => {
    void content;
    void extrasRequest;
    extrasAnswered = null;
    extrasAttemptAnswered = -1;
    ratings = null;
    warnings = undefined;
    iconicStudios = undefined;
    titleFacts = undefined;
    extrasFailed = [];
    extrasBusy = false;
    extrasRecovered = false;
    restoreExtrasFocus = false;
    extrasRetry = 0;
  });

  // Optional providers are one independent Worker question, asked beside base detail rather than after it: none of
  // them reads the detail answer, and waiting for it made a first open serial — in a 4x-CPU e2e run with 150–220 ms
  // providers, IMDb's id was asked only once the detail had rendered (~300 ms) and its rating appeared ~430 ms after
  // the title did. A retained hidden route does no provider work until it is visible again. Once answered, the answer
  // stays: asking again on every return handed Related titles new studios and facts, which rebuilt all its rows and
  // so replaced the rows the viewer had scrolled along.
  $effect(() => {
    const request = extrasRequest;
    const client = content;
    void extrasRetry;
    const fields = untrack(() => (extrasFailed.length ? [...extrasFailed] : undefined));
    if (!active || (extrasAnswered === request && extrasAttemptAnswered === extrasRetry)) return;
    const title = untrack(() => ({ type: ref.type, id: ref.id }));
    const categories = untrack(() => [...warningCategories]);
    const controller = new AbortController();
    extrasBusy = !!fields;
    void client
      .query(
        {
          kind: 'title.extras' as const,
          title,
          warningCategories: categories,
          ...(fields ? { fields } : {}),
        },
        controller.signal,
      )
      .then(({ extras }) => {
        if (controller.signal.aborted) return;
        if (extras.title.type !== title.type || extras.title.id !== title.id)
          throw new Error('content service returned title extras for another title');
        extrasAnswered = request;
        extrasAttemptAnswered = extrasRetry;
        const wanted = (field: ContentTitleExtrasField) => !fields || fields.includes(field);
        const failed: ContentTitleExtrasField[] = [];
        let resolved = false;
        if (wanted('ratings')) {
          if (extras.ratings.state === 'ready') {
            ratings = extras.ratings.value;
            resolved = true;
          } else if (
            extras.ratings.state === 'unavailable' &&
            extras.ratings.reason !== 'refused'
          ) {
            ratings ??= null;
            failed.push('ratings');
          } else {
            ratings = null;
            resolved ||= extras.ratings.state === 'absent';
          }
        }
        if (wanted('warnings')) {
          if (extras.warnings.state === 'ready') {
            warnings = extras.warnings.value;
            resolved = true;
          } else if (
            extras.warnings.state === 'unavailable' &&
            extras.warnings.reason !== 'refused'
          ) {
            warnings ??= [];
            failed.push('warnings');
          } else {
            warnings = [];
            resolved ||= extras.warnings.state === 'absent';
          }
        }
        if (wanted('iconicStudios')) {
          if (extras.iconicStudios.state === 'ready') {
            iconicStudios = extras.iconicStudios.value;
            resolved = true;
          } else if (
            extras.iconicStudios.state === 'unavailable' &&
            extras.iconicStudios.reason !== 'refused'
          ) {
            iconicStudios ??= [];
            failed.push('iconicStudios');
          } else {
            iconicStudios = [];
            resolved ||= extras.iconicStudios.state === 'absent';
          }
        }
        if (wanted('facts')) {
          if (extras.facts.state === 'ready') {
            titleFacts = extras.facts.value;
            resolved = true;
          } else if (extras.facts.state === 'unavailable' && extras.facts.reason !== 'refused') {
            titleFacts ??= NO_FACTS;
            failed.push('facts');
          } else {
            titleFacts = NO_FACTS;
            resolved ||= extras.facts.state === 'absent';
          }
        }
        const returnFocus = restoreExtrasFocus;
        restoreExtrasFocus = false;
        extrasFailed = failed;
        extrasBusy = false;
        if (returnFocus) {
          extrasRecovered = !failed.length && resolved;
          requestAnimationFrame(() => {
            if (!active || extrasAnswered !== request) return;
            if (failed.length) extrasRetryButton?.focus();
            else if (resolved) extrasRecoveryStatus?.focus();
            else extrasFocusFallback?.focus();
          });
        }
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        const returnFocus = restoreExtrasFocus;
        extrasAnswered = request;
        extrasAttemptAnswered = extrasRetry;
        const failed: ContentTitleExtrasField[] = fields ?? [
          'ratings',
          'warnings',
          'facts',
          'iconicStudios',
        ];
        if (failed.includes('ratings')) ratings ??= null;
        if (failed.includes('warnings')) warnings ??= [];
        if (failed.includes('facts')) titleFacts ??= NO_FACTS;
        if (failed.includes('iconicStudios')) iconicStudios ??= [];
        restoreExtrasFocus = false;
        extrasFailed = failed;
        extrasBusy = false;
        if (returnFocus)
          requestAnimationFrame(() => {
            if (active && extrasAnswered === request) extrasRetryButton?.focus();
          });
      });
    return () => controller.abort();
  });

  function retryExtras() {
    if (extrasBusy || !extrasFailed.length) return;
    restoreExtrasFocus = document.activeElement === extrasRetryButton;
    extrasRecovered = false;
    extrasRetry++;
  }

  // Back and Forward between this page's seasons move the address and not the page, so the season follows the
  // address. Only a change of address does: a page coming back on screen, or episodes changing what the page would
  // choose itself, leaves the season it was showing.
  $effect(() => {
    const [asked, visible, loaded] = [requestedSeason, active, detail];
    if (!visible || !loaded || seasonAsked === null || asked === seasonAsked) return;
    seasonAsked = asked;
    season = openingSeason(loaded, asked);
  });

  // An address naming an episode (a shared link, a new tab, a reload, Back or Forward to it) shows its season with that
  // episode scrolled into view and briefly marked, once the season's episodes are on the page. Once per address: the
  // same page shown again keeps its own scroll. An episode the season does not have is passed over, address and all.
  $effect(() => {
    const [asked, wanted, visible, shown, loaded, list] = [
      requestedEpisode,
      requestedSeason,
      active,
      displayedSeason,
      seasonEpisodes,
      episodeList,
    ];
    const key = asked === undefined ? undefined : `${wanted}:${asked}`;
    if (key === episodeAsked) return;
    if (key === undefined) {
      episodeAsked = undefined;
      addressedEpisode = null;
      return;
    }
    if (!visible || shown !== wanted || !loaded || !list) return;
    episodeAsked = key;
    const row = list.querySelector(`[data-episode="${asked}"]`);
    if (!row) return;
    addressedEpisode = asked!;
    // Router restores the new visit's saved top after the mounting flush. Run after that restore so a fast cached
    // season cannot have its addressed scroll overwritten; slower provider answers naturally take this path later.
    requestAnimationFrame(() => {
      if (episodeAsked === key && row.isConnected && active)
        row.scrollIntoView({ block: 'center' });
    });
  });

  /**
   * A season picked is somewhere the viewer went: its own history entry, so Back returns to the one before. A tap or
   * Enter follows the tab's link, which the Router pushes; the arrow keys pick here, the same way.
   */
  function pickSeason(d: TitleDetail, picked: number) {
    season = picked;
    seasonAsked = picked;
    navigate(titleHref({ ...d.title, season: picked }));
  }

  $effect(() => {
    const [picked, current] = [season, ref];
    void seasonRetry;
    if (picked === null || current.type !== 'tv') return;
    const controller = new AbortController();
    seasonLoading = true;
    void content
      .query(
        { kind: 'season', title: { type: 'tv', id: current.id }, season: picked },
        controller.signal,
      )
      .then(({ episodes: loaded }) => {
        if (controller.signal.aborted) return;
        tmdbSeasonEpisodes = loaded.state === 'ready' ? loaded.value : null;
        displayedSeason = picked;
        seasonLoading = false;
        if (seasonEpisodes?.length) startupMarkOnce('episodes shown');
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        tmdbSeasonEpisodes = null;
        displayedSeason = picked;
        seasonLoading = false;
      });
    return () => controller.abort();
  });

  // The page names itself once TMDB has answered. Until then the tab reads "Den", which is all the address
  // can say: a bookmark or a second tab full of titles is otherwise twenty pages with the same name.
  nameTab(() =>
    active && detail?.title.title ? named(detail.title.title, detail.title.year) : null,
  );

  // The series' release dates are asked once its detail names its IMDb id, TVmaze's lookup key, and the session has
  // found its atlas.
  $effect(() => {
    const d = detail;
    if (ref.type !== 'tv' || !d || !atlas) return;
    void airings.follow([{ tmdb: d.title.id, ...(d.imdbId ? { imdb: d.imdbId } : {}) }]);
  });
  /** The detail with atlas's newest released episode, so an episode out before TMDB's date counts as aired. */
  const airedDetail = $derived(
    detail && airing ? { ...detail, lastAired: airedThrough(detail.lastAired, airing) } : detail,
  );
  const statusBadge = $derived(seriesStatusBadge(airing));
  const series = $derived(
    airedDetail ? seriesPresentation(airedDetail, episodes, row, continued) : null,
  );
  // seriesPresentation has no episode coordinates for movies, and seriesSeenOverride returns undefined when its
  // episode total is zero. Reuse those contracts instead of carrying duplicate media-type branches in Detail.
  const seenOverride = $derived(seriesSeenOverride(series));
  const target = $derived(series?.target);
  // A fresh position from another device is more specific than Continue Watching's projected target. The latter
  // may already name the next episode while the device is still writing the episode on screen; every Resume and
  // Sources action must agree with the live status row until that session stops.
  // Movies need no episode coordinate, so an empty target keeps their actions on the same truthy gate as a series'
  // authoritative coordinate without another reactive value or repeated type branches in every action.
  const playbackTarget = $derived<{ season?: number; episode?: number } | undefined>(
    ref.type === 'tv' ? (live?.episode ?? target) : {},
  );
  const sourceCoord = $derived(sourceTarget ?? target);
  /** What the source list behind the Sources panel says about playing. It is for `sourceCoord`'s episode. */
  let listVerdict = $state<PlayVerdict>('unknown');
  /** The availability tier of the source that list would prepare first, for the note beside Play. */
  let listTier = $state<'strong' | 'fair' | 'weak' | undefined>();
  const playVerdict = $derived(
    ref.type === 'movie' ||
      (playbackTarget?.season === sourceCoord?.season &&
        playbackTarget?.episode === sourceCoord?.episode)
      ? listVerdict
      : 'unknown',
  );
  /**
   * The episodes of the season Sources is for, to switch between there: named where that season is the one on screen,
   * numbered from the series' episode count otherwise.
   */
  const sourceEpisodes = $derived.by(() => {
    const coord = sourceCoord;
    if (!coord || !detail) return undefined;
    if (displayedSeason === coord.season && seasonEpisodes) return seasonEpisodes;
    const count = detail.seasons.find((s) => s.number === coord.season)?.episodeCount ?? 0;
    return Array.from({ length: count }, (_, i) => ({ number: i + 1 }));
  });
  const fraction = $derived(
    ref.type === 'tv' ? (series?.fraction ?? 0) : row && !row.deleted.value ? row.resume.value : 0,
  );
  const continuing = $derived(
    (fraction > RESUME_FLOOR && fraction < WATCHED) ||
      (ref.type === 'tv' && series?.kind === 'next'),
  );
  const continueLabel = $derived(
    series?.kind === 'next' && target
      ? i18n.format('player.playNextEpisode', 'Play Next · S{season} · E{episode}', {
          season: target.season,
          episode: target.episode,
        })
      : 'Continue Watching',
  );
  /** Directors lead the row, followed by cast in billing order, once per person. */
  const creditedPeople = (loaded: TitleDetail): Credit[] => {
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- ephemeral deduplication inside one derived evaluation.
    const seen = new Set<number>();
    const people: Credit[] = [];
    for (const credits of [loaded.directors, loaded.cast])
      for (const credit of credits) {
        if (seen.has(credit.id)) continue;
        seen.add(credit.id);
        people.push(credit);
      }
    return people;
  };
  const cast = $derived(detail ? creditedPeople(detail) : []);
  const castTarget = $derived(Math.min(castShown, cast.length));
  const castRemaining = $derived(Math.max(0, castTarget - castMounted));
  const relatedMayMount = $derived(tailStarted && castMounted >= castTarget);

  // The cast row and Related's reserves mount a task after the hero, as Home's lower shelves follow its top one.
  // Nothing on the page is laid out after them, so their arrival moves nothing. Measured on test/detail.html at 390px
  // and 4x CPU (production build, 15 runs), leaving them out of the detail flush took its task from a median 80 ms to
  // 65 ms.
  $effect(() => {
    const current = detail;
    if (!current || tailReady) return;
    let live = true;
    void yieldTask().then(() => {
      if (live && detail === current) tailReady = true;
    });
    return () => {
      live = false;
    };
  });

  // Register only while this retained page is in front. Two animation frames put the idle request after its first
  // paint; a real scroll or the reserved tail nearing the viewport bypasses that wait so content is ready when the
  // viewer asks for it. All three paths converge on one idempotent flag and are torn down on route deactivation.
  $effect(() => {
    const current = detail;
    if (!active || !current || tailStarted || !tailRoot) return;
    let live = true;
    let firstFrame: number | undefined;
    let paintedFrame: number | undefined;
    let cancelIdle = () => {};
    let initialScrollY: number | undefined;
    const start = () => {
      if (live && active && detail === current) tailStarted = true;
    };
    const startOnScroll = () => {
      // Before the first paint there is no clean layout from which to sample a baseline. Treat an early scroll as
      // demand; otherwise compare against the baseline captured once the first paint has completed.
      if (initialScrollY === undefined || window.scrollY !== initialScrollY) start();
    };
    const stopNear = observeNearViewport(tailRoot, (near) => near && start(), '800px 0px');
    window.addEventListener('scroll', startOnScroll, { passive: true });
    firstFrame = requestAnimationFrame(() => {
      firstFrame = undefined;
      paintedFrame = requestAnimationFrame(() => {
        paintedFrame = undefined;
        if (live) {
          // The trace showed that reading scrollY in the mounting effect synchronously flushed the whole detail
          // layout. A nested frame places this read after one completed paint, when geometry is already clean.
          initialScrollY = window.scrollY;
          cancelIdle = whenIdle(start);
        }
      });
    });
    return () => {
      live = false;
      if (firstFrame !== undefined) cancelAnimationFrame(firstFrame);
      if (paintedFrame !== undefined) cancelAnimationFrame(paintedFrame);
      cancelIdle();
      stopNear();
      window.removeEventListener('scroll', startOnScroll);
    };
  });

  // The first promoted batch is small enough to mount in the observer/idle callback's own task. Every later batch
  // crosses a task boundary. A hidden retained page stops at its current batch and resumes from there on Back.
  $effect(() => {
    const [people, target, visible, started] = [cast, castTarget, active, tailStarted];
    if (!visible || !started || untrack(() => castMounted) >= target) return;
    let live = true;
    void (async () => {
      let first = true;
      while (live && untrack(() => castMounted) < target) {
        if (!first) await yieldTask();
        first = false;
        if (
          !live ||
          !active ||
          !tailStarted ||
          untrack(() => cast) !== people ||
          untrack(() => castTarget) !== target
        )
          return;
        castMounted = Math.min(target, untrack(() => castMounted) + CAST_DOM_CHUNK);
      }
    })();
    return () => {
      live = false;
    };
  });
  /** What a season-wide press may write here: nothing on Specials, and nothing that has yet to air. */
  const seasonMarkable = $derived(markableEpisodes(displayedSeason, seasonEpisodes));
  const seasonSeen = $derived(
    seasonMarkable.length > 0 &&
      seasonMarkable.every(
        (number) => episodeProgress(episodes.get(`${displayedSeason}:${number}`), row) >= WATCHED,
      ),
  );
  /** One write for the whole season rather than one per episode — the difference is ~2 requests against ~20. */
  function markSeason(seen: boolean) {
    const d = untrack(() => detail);
    if (!d || displayedSeason === null) return;
    onseason?.(d.title, displayedSeason, seasonMarkable, seen);
  }

  /** Start it here when this browser can play, else on the TV a play last went to. */
  function start(title: Title, season?: number, episode?: number) {
    if (onplayhere && availability.reason(title) === 'only_cinema_recordings') {
      cinemaReturnFocus =
        document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
      cinemaPlayTarget = { title, season, episode };
      cinemaAsking = true;
      return;
    }
    if (onplayhere) onplayhere(title, season, episode);
    else if (onplay && tvs[0]) onplay(tvs[0].id, title, season, episode);
  }

  function playEpisode(number: number) {
    const d = untrack(() => detail),
      picked = untrack(() => displayedSeason);
    // A guest has neither, so there is nothing to start and the episode row simply does not act.
    if (d && picked !== null) start(d.title, picked, number);
  }

  /** The active profile's policy, asked again where a download starts (`title.eligibility`). */
  const entitled = () =>
    content.query({ kind: 'title.eligibility', titles: [{ type: ref.type, id: ref.id }] }).then(
      (answer) => answer.allowed.length === 1,
      () => false,
    );
  async function queueEpisode(episode: Episode) {
    const d = untrack(() => detail),
      picked = untrack(() => displayedSeason);
    if (!d || !jobs || !jobs.canMutate || picked === null) return;
    if (!(await entitled())) {
      notify?.('This title isn’t available on this profile.');
      return;
    }
    const result = await downloadEpisode(jobs, d.title.id, picked, episode.number);
    if (result === 'ready') notify?.('This episode is already ready to play.');
    else if (result === 'wanted')
      notify?.('Waiting for a release. Den will start this episode when one is available.');
    else if (result === 'uncertain')
      notify?.('Couldn’t start that download. Try again in a moment.');
  }

  let movieDownloading = $state(false);
  async function queueMovie() {
    const d = untrack(() => detail);
    if (!d || !jobs || !jobs.canMutate || movieDownloading) return;
    if (!(await entitled())) {
      notify?.('This title isn’t available on this profile.');
      return;
    }
    movieDownloading = true;
    try {
      await jobs.startFilm(d.title.id);
      notify?.('Download queued.');
    } catch {
      notify?.('Couldn’t start that download. Try again in a moment.');
    } finally {
      movieDownloading = false;
    }
  }

  /** "Check for sources again": scout rebuilds the episode's list past its caches, and the toast says what it found. */
  async function recheckEpisodeSources(episode: Episode) {
    const d = untrack(() => detail),
      picked = untrack(() => displayedSeason),
      library = model,
      request = ++sourceRecheck;
    if (!d || !library || guestScout || !d.imdbId || picked === null) return;
    const result = await recheckEpisode(library, d.imdbId, picked, episode, d.title).catch(
      () => null,
    );
    if (request !== sourceRecheck) return;
    if (result === null) notify?.('Couldn’t check the sources. Try again in a moment.');
    else if (result === 'limited')
      notify?.(
        'Sources were checked recently, so these are the previous results. Try again shortly.',
        {
          label: 'Try again',
          run: () => void recheckEpisodeSources(episode),
        },
      );
    else if (result === 0) notify?.('Still nothing for this episode.');
    else notify?.(result === 1 ? 'Found 1 source.' : `Found ${result} sources.`);
  }

  const seasonEpisodeNumbers = (picked: number) =>
    series?.aired
      .filter((episode) => episode.season === picked)
      .map((episode) => episode.episode) ?? [];

  async function markSeasons(picked: number | undefined, seen: boolean) {
    const d = untrack(() => detail);
    if (!d || !onseason) return;
    const selected = d.seasons.filter(
      (item) => item.number > 0 && (picked === undefined || item.number === picked),
    );
    for (const item of selected) {
      let numbers = seasonEpisodeNumbers(item.number);
      try {
        const answer = await content.query({
          kind: 'season',
          title: { type: 'tv', id: ref.id },
          season: item.number,
        });
        if (answer.episodes.state === 'ready')
          numbers = markableEpisodes(
            item.number,
            withAiring(
              answer.episodes.value,
              item.number,
              untrack(() => airing),
            ),
          );
      } catch {
        // The detail's aired count is still an exact-enough fallback when TMDB is temporarily unavailable.
      }
      if (numbers.length) await onseason(d.title, item.number, numbers, seen);
    }
  }

  const seriesSeenItems = $derived.by((): MenuItem[] | undefined => {
    const d = detail;
    if (d?.title.type !== 'tv' || !onseason) return undefined;
    const regular = d.seasons.filter((item) => item.number > 0);
    const item = (season?: (typeof regular)[number]): MenuItem => {
      const picked = season?.number;
      const numbers = series?.aired.filter(
        (episode) => picked === undefined || episode.season === picked,
      );
      const checked =
        !!numbers?.length &&
        numbers.every(
          (episode) =>
            episodeProgress(episodes.get(`${episode.season}:${episode.episode}`), row) >= WATCHED,
        );
      return {
        kind: 'checkbox',
        label: season?.name ?? 'Whole series',
        checked,
        disabled: busy,
        onselect: () => void markSeasons(picked, !checked),
      };
    };
    return [item(), ...regular.map(item)];
  });
</script>

<svelte:document onfocusin={trackExtrasFocus} />

{#if withheld}
  <p class="note">This title isn’t available on this profile.</p>
  {#if onaskowner}
    <Button
      label="Ask Owner"
      onclick={() =>
        onaskowner({
          type: ref.type,
          id: ref.id,
          title: seed?.title ?? i18n.phrase('this title'),
        })}
    />
  {/if}
{:else if detail === null}
  <p class="note" role="alert">
    {detailFailure?.state === 'unavailable' &&
    detailFailure.provider === 'atlas' &&
    detailFailure.reason !== 'refused'
      ? 'Atlas couldn’t check this title for this profile.'
      : 'Couldn’t load this title from TMDB.'}
  </p>
  <button class="retry" onclick={() => retry++}>Try again</button>
{:else}
  <!-- One hero, and one picture frame in it, from the moment the page opens until it is left: TMDB's answer fills
       them in rather than replacing them, so the frame is never a different element, measured again. -->
  <header
    class="hero"
    use:stableViewportHeight
    aria-busy={detail ? undefined : 'true'}
    aria-label={detail ? undefined : 'Loading title'}
  >
    <div class="visual" aria-hidden={detail ? undefined : 'true'}>
      {#if detail}
        <DetailMedia
          {placeholder}
          autoplay={autoplay && !restricted}
          type={ref.type}
          tmdbId={ref.id}
          imdbId={detail.imdbId}
          {active}
          {reel}
          {routes}
          backdrop={detail.backdropPath
            ? `https://image.tmdb.org/t/p/w1280${detail.backdropPath}`
            : undefined}
          poster={detail.title.posterPath
            ? `https://image.tmdb.org/t/p/w780${detail.title.posterPath}`
            : undefined}
        />
      {:else if seedStill}
        <img class="seed-still" src={seedStill} alt="" />
      {:else if placeholder}
        <img class="seed-still blurred" src={placeholder} alt="" />
      {:else}
        <!-- A spinner only where there is nothing to look at, and only in the picture's own frame. Not
             `page`: that asks the router to hold the page the viewer just left over this one until TMDB
             answers, when this skeleton is already the page's own placeholder. -->
        <div class="still-loading"><Loading label="Loading title" /></div>
      {/if}
    </div>
    {#if !detail}
      <div class="hero-content" aria-hidden="true">
        <div class="head">
          {#if seed?.posterPath}
            <!-- The TV loading shell uses the fixed poster URL: the browsing soak found detached responsive
                 loading posters retained through Chromium's viewport listeners after this shell was replaced. -->
            <img
              class="poster"
              src="https://image.tmdb.org/t/p/w{__DEN_TV__ ? 342 : 500}{seed.posterPath}"
              srcset={__DEN_TV__ ? undefined : detailPosterSrcset(seed.posterPath)}
              sizes={__DEN_TV__ ? undefined : DETAIL_POSTER_SIZES}
              alt=""
              width="280"
              height="420"
            />
          {:else}<span class="poster placeholder"></span>{/if}
          <div class="loading-copy">
            <span class="placeholder loading-title"></span><span class="placeholder loading-facts"
            ></span>
          </div>
        </div>
        <div class="hero-actions loading-slot"><div class="loading-actions placeholder"></div></div>
      </div>
    {:else}
      {@const d = detail}
      {#if __DEN_TV__ && warnings?.length}
        <aside class="content-warnings-overlay" aria-label="Content warnings">
          <strong>Content warnings</strong>
          {#each warnings as warning (warning.id)}<span>{i18n.phrase(warning.label)}</span>{/each}
          <small>Powered by DoesTheDogDie.com</small>
        </aside>
      {/if}
      <div class="hero-content" data-spatial-page-entry>
        <div class="head">
          {#if d.title.posterPath}<img
              class="poster"
              src="https://image.tmdb.org/t/p/w500{d.title.posterPath}"
              srcset={detailPosterSrcset(d.title.posterPath)}
              sizes={DETAIL_POSTER_SIZES}
              alt=""
              width="280"
              height="420"
            />
          {:else}<span class="poster placeholder" aria-hidden="true"></span>{/if}
          <div class="copy">
            <h1 bind:this={extrasFocusFallback} tabindex="-1">{d.title.title}</h1>
            <TitleMetadata
              detail={d}
              {content}
              {ratings}
              enabled={ratingSources}
              pending={!!d.imdbId && ratingSources.some((s) => s !== 'tmdb')}
              {warnings}
              {region}
              status={statusBadge}
              maturity={titleFacts?.maturity}
            />
            {#if d.overview}<p class="overview desktop-overview">{d.overview}</p>{/if}
            <div class="desktop-overview">
              <ProductionMetadata detail={d} studios={iconicStudios} facts={titleFacts} />
            </div>
            {#if d.imdbId}<p class="awards desktop-overview" title={ratings?.awards}>
                {ratings?.awards ? ratings.awards : ''}
              </p>{/if}
          </div>
        </div>
        <!-- While it plays on another device this block says where, and its clock rides beside the track, so it
             moves nothing as the clock comes and goes. -->
        {#if continuing || live}
          {@const coordinate = live
            ? live.episode
            : target && series?.kind === 'resume'
              ? target
              : undefined}
          <div class="continue-row">
            <ContinuePlayback
              href={titleHref({
                ...d.title,
                season: coordinate?.season,
                episode: coordinate?.episode,
                play: true,
              })}
              label={live
                ? `${ontransport ? (transportPlaying ? 'Playing' : 'Paused') : 'Playing'} on ${live.device ?? 'another device'}`
                : continueLabel}
              episode={coordinate}
              fraction={live
                ? live.fraction
                : fraction > RESUME_FLOOR && fraction < WATCHED
                  ? fraction
                  : undefined}
              clock={live?.clock}
              device={live?.device}
              playing={transportPlaying}
              seekable={live?.active === true}
              busy={transportBusy}
              onactivate={(event) =>
                activateLinkInPlace(event, () =>
                  live && ontransport
                    ? void transport(transportPlaying ? 'pause' : 'play')
                    : start(d.title, coordinate?.season, coordinate?.episode),
                )}
              ontransport={live && ontransport ? transport : undefined}
            />
          </div>
        {/if}
        <div class="hero-actions" data-spatial-section>
          {#snippet tvSeasonDownload()}
            <SeasonDownload
              jobs={jobs!}
              allowed={entitled}
              title={d.title}
              season={displayedSeason ?? d.seasons.find((item) => item.number > 0)?.number ?? 1}
              choices={d.seasons.filter((item) => item.number > 0)}
            />
          {/snippet}
          <TitleActions
            {row}
            {busy}
            {failure}
            {notice}
            detailPage
            playLabel={i18n.text(continuing ? 'common.resume' : 'common.play')}
            onwatchlist={(on) => onwatchlist(d.title, on)}
            {following}
            {onfollow}
            onseen={(on) => onseen(d.title, on)}
            {seenOverride}
            seenItems={seriesSeenItems}
            onreact={(reaction) => onreact(d.title, reaction)}
            onplay={!__DEN_TV__ && onplay && playbackTarget
              ? (tv) => onplay(tv, d.title, playbackTarget.season, playbackTarget.episode)
              : undefined}
            {tvs}
            primaryPlay={live && !transportPlaying && ontransport
              ? {
                  label: i18n.format('detail.resumeOn', 'Resume on {device}', {
                    device: live.device ?? 'TV',
                  }),
                  onselect: () => void transport('play'),
                  tv: live.deviceId,
                }
              : undefined}
            onplayhere={onplayhere && playbackTarget
              ? () => start(d.title, playbackTarget.season, playbackTarget.episode)
              : undefined}
            playNote={playVerdict !== 'prepare'
              ? undefined
              : listTier === 'strong'
                ? 'Needs preparing — strong availability'
                : listTier === 'fair'
                  ? 'Needs preparing — fair availability, may take a while'
                  : listTier === 'weak'
                    ? 'Needs preparing — weak availability, may take a while'
                    : 'Needs preparing — may take a while'}
            playUnavailable={playVerdict === 'none'}
            playHref={playbackTarget
              ? titleHref({
                  ...d.title,
                  season: playbackTarget.season,
                  episode: playbackTarget.episode,
                  play: true,
                })
              : undefined}
            onsources={!guestScout && !restricted && playbackTarget
              ? () => {
                  sourceTarget = live?.episode ?? target;
                  void sourcesPanel?.show();
                }
              : undefined}
            {away}
            {blocked}
            {playbackUnreachable}
            {onretryplayback}
            {restricted}
            extraAction={__DEN_TV__ &&
            jobs?.canMutate &&
            !restricted &&
            d.seasons.some((item) => item.number > 0)
              ? tvSeasonDownload
              : undefined}
            trailerHref={d.trailer
              ? `https://www.youtube.com/watch?v=${encodeURIComponent(d.trailer)}`
              : `https://www.youtube.com/results?search_query=${encodeURIComponent([d.title.title, d.title.year, 'official trailer'].filter(Boolean).join(' '))}`}
            ontrailer={d.trailer ? () => (trailerOpen = true) : undefined}
            trailerPlayerHref={d.trailer
              ? titleHref({ ...d.title, season: requestedSeason, trailer: true })
              : undefined}
            share={__DEN_TV__
              ? undefined
              : {
                  title: d.title.title,
                  // The title's own address, named: what the person sharing it means, and what a preview can
                  // describe. Built from the route rather than from wherever this page happens to be open.
                  url: `${__DEN_TV_WEB_ORIGIN__ || location.origin}${titleHref({ ...d.title, season: requestedSeason })}`,
                }}
          />
          {#if cinemaOnly}<p class="cinema-notice" role="status">
              {i18n.phrase(
                'Camera and telesync copies have poor picture and sound. You can wait for a proper release or play the best one now.',
              )}
            </p>{/if}
          <Confirm
            label="Play anyway"
            question="Only cinema recordings so far"
            detail="Camera and telesync copies have poor picture and sound. You can wait for a proper release or play the best one now."
            tone="primary"
            hideTrigger
            bind:asking={cinemaAsking}
            onclose={() => {
              if (active && cinemaReturnFocus?.isConnected) cinemaReturnFocus.focus();
              cinemaReturnFocus = undefined;
            }}
            onconfirm={() => {
              const target = cinemaPlayTarget;
              cinemaPlayTarget = undefined;
              cinemaReturnFocus = undefined;
              if (target)
                onplayhere?.(target.title, target.season, target.episode, undefined, true);
            }}
          />
          {#if kidTitleAccessHandoff}
            <div class="kid-access-handoff">
              <Button
                variant="tertiary"
                icon="external"
                label="Manage Kid access on Den Web"
                aria-expanded={kidTitleAccessHandoffOpen}
                aria-controls="kid-title-access-handoff-detail"
                onclick={() => (kidTitleAccessHandoffOpen = !kidTitleAccessHandoffOpen)}
                onkeydown={(event) => {
                  if (event.key !== 'Escape' || !kidTitleAccessHandoffOpen) return;
                  event.preventDefault();
                  event.stopPropagation();
                  kidTitleAccessHandoffOpen = false;
                }}
              />
              {#if kidTitleAccessHandoffOpen}
                <p id="kid-title-access-handoff-detail" role="status">
                  {i18n.phrase(
                    'In a browser linked to this household, open this title’s menu to allow or remove access for a Kid.',
                  )}
                  <span>{kidTitleAccessHandoff}</span>
                </p>
              {/if}
            </div>
          {/if}
        </div>
      </div>
    {/if}
  </header>
  {#if !detail}
    <div class="loading-overview placeholder" aria-hidden="true"></div>
  {:else}
    {@const d = detail}
    {#if trailerOpen && d.trailer}
      <Trailer key={d.trailer} title={d.title.title} onclose={closeTrailer} />
    {/if}
    <div class="mobile-overview">
      {#if d.overview}<p class="overview">{d.overview}</p>{/if}
      <ProductionMetadata detail={d} studios={iconicStudios} facts={titleFacts} />
      {#if d.imdbId}<p class="awards" title={ratings?.awards}>
          {ratings?.awards ?? ''}
        </p>{/if}
    </div>
    {#if extrasFailed.length}
      <div class="extras-recovery" role="alert" data-spatial-section>
        <span>{i18n.phrase('Some title details couldn’t be loaded.')}</span>
        <button
          bind:this={extrasRetryButton}
          type="button"
          disabled={extrasBusy}
          aria-busy={extrasBusy}
          onclick={retryExtras}
        >
          {i18n.phrase('Try again')}
        </button>
      </div>
    {:else if extrasRecovered}
      <p bind:this={extrasRecoveryStatus} class="extras-recovered" role="status" tabindex="-1">
        {i18n.phrase('Title details loaded.')}
      </p>
    {/if}
    {#if !guestScout && playbackTarget}
      <div class="title-sources" hidden={restricted}>
        <TitleSources
          model={model ?? undefined}
          jobs={jobs ?? undefined}
          allowed={entitled}
          bind:this={sourcesPanel}
          imdb={ref.type === 'tv' && !sourceCoord ? undefined : d.imdbId}
          {active}
          season={ref.type === 'tv' ? sourceCoord?.season : undefined}
          episode={sourceCoord?.episode}
          episodes={ref.type === 'tv' ? sourceEpisodes : undefined}
          onepisode={(episode) => {
            if (sourceCoord) sourceTarget = { season: sourceCoord.season, episode };
          }}
          title={d.title}
          onverdict={(verdict, tier) => ((listVerdict = verdict), (listTier = tier))}
          onplay={onplayhere
            ? (filename) => onplayhere(d.title, sourceCoord?.season, sourceCoord?.episode, filename)
            : undefined}
        />
      </div>
    {:else if guestScout && ref.type === 'movie' && jobs?.canMutate && !restricted}
      {@const movieJob = jobs.findForTitle('movie', d.title.id)}
      <div class="title-sources">
        <Button
          variant="secondary"
          icon="download"
          label={movieJob?.state === 'completed'
            ? 'Ready to play'
            : movieJob?.state === 'active'
              ? 'Downloading'
              : movieJob?.state === 'queued' || movieJob?.state === 'wanted'
                ? 'Queued'
                : movieDownloading
                  ? 'Starting…'
                  : 'Download'}
          disabled={movieDownloading ||
            movieJob?.state === 'queued' ||
            movieJob?.state === 'wanted' ||
            movieJob?.state === 'active' ||
            movieJob?.state === 'completed'}
          onclick={() => void queueMovie()}
        />
      </div>
    {/if}
    {#if d.seasons.length && !restricted}
      {@const regular = d.seasons.filter((s) => s.number > 0)}
      <section class="seasons" aria-label={i18n.phrase('Episodes')}>
        <p class="totals">
          {regular.length}
          {i18n.phrase(regular.length === 1 ? 'season' : 'seasons')} · {regular.reduce(
            (sum, s) => sum + s.episodeCount,
            0,
          )}
          {i18n.phrase('episodes')}
        </p>
        <div class="section-heading">
          <h2>{i18n.phrase('Episodes')}</h2>
          {#if series && series.total > 0}<span class="watched-count">
              {series.watched === series.total
                ? 'All watched'
                : `${series.watched} of ${series.total} watched`}
            </span>{/if}
        </div>
        <div class="season-bar" data-spatial-section>
          <DetailTabs
            tabs={d.seasons.map((s) => ({
              value: String(s.number),
              label: s.name,
              option: s.episodeCount
                ? `${s.name} · ${s.episodeCount} ${s.episodeCount === 1 ? 'episode' : 'episodes'}`
                : s.name,
            }))}
            value={String(season)}
            label="Seasons"
            one="Season"
            {panel}
            href={(value) => titleHref({ ...d.title, season: Number(value) })}
            onchange={(value) => pickSeason(d, Number(value))}
          />
          <!-- Beside the seasons rather than under the episodes: it downloads the season being shown, and at the
             foot of a two-dozen-episode list it was both out of sight and not obviously about this season. -->
          {#if !__DEN_TV__ && jobs?.canMutate && !restricted && displayedSeason !== null}
            <SeasonDownload
              {jobs}
              allowed={entitled}
              title={d.title}
              season={displayedSeason}
              disabled={seasonLoading}
              compact
            />
          {/if}
          {#if !__DEN_TV__ && onseason && seasonMarkable.length}
            <button
              class="season-seen"
              class:on={seasonSeen}
              aria-label={seasonSeen
                ? `Mark season ${displayedSeason} unwatched`
                : `Mark season ${displayedSeason} watched`}
              title={seasonSeen ? 'Mark season unwatched' : 'Mark season watched'}
              aria-disabled={busy || seasonLoading}
              onclick={() => !(busy || seasonLoading) && markSeason(!seasonSeen)}
            >
              <DetailIcon name={seasonSeen ? 'eye' : 'check'} />
            </button>
          {/if}
        </div>
        <div
          id={panel}
          role="tabpanel"
          aria-labelledby={`${panel}-tab-${d.seasons.findIndex((s) => s.number === season)}`}
          aria-busy={seasonLoading}
          class="episode-panel"
        >
          {#if seasonLoading}<div class="season-loading">
              <Loading label="Loading episodes" />
            </div>{/if}
          {#if seasonEpisodes === null && !seasonLoading}<p class="note">
              Couldn’t load this season from TMDB.
            </p>
            <button class="retry" onclick={() => seasonRetry++}>Try again</button>
          {:else if seasonEpisodes}
            <ol
              bind:this={episodeList}
              class="episodes"
              data-spatial-list="vertical"
              class:loading={seasonLoading}
              inert={seasonLoading}
              aria-hidden={seasonLoading}
            >
              {#each seasonEpisodes as e, index (e.number)}
                {@const episodeDownload =
                  displayedSeason === null || !jobs
                    ? undefined
                    : jobs.findForTitle(d.title.type, d.title.id, displayedSeason, e.number)}
                {@const episodeDownloadState = episodeDownload
                  ? episodeDownload.state === 'completed'
                    ? 'ready'
                    : episodeDownload.state === 'queued' ||
                        episodeDownload.state === 'wanted' ||
                        episodeDownload.state === 'active'
                      ? 'downloading'
                      : undefined
                  : undefined}
                <EpisodeCard
                  deferred={index >= episodeLimit}
                  episode={e}
                  href={titleHref({
                    ...d.title,
                    season: displayedSeason ?? undefined,
                    episode: e.number,
                    play: true,
                  })}
                  addressed={addressedEpisode === e.number}
                  onaddressed={() => (addressedEpisode = null)}
                  progress={episodeProgress(episodes.get(`${displayedSeason}:${e.number}`), row)}
                  {busy}
                  fallback={d.backdropPath}
                  onplay={() => playEpisode(e.number)}
                  onseen={(seen) =>
                    displayedSeason !== null && onepisode(d.title, displayedSeason, e.number, seen)}
                  onplaytv={!__DEN_TV__ && onplay && displayedSeason !== null
                    ? (tv) => onplay(tv, d.title, displayedSeason ?? undefined, e.number)
                    : undefined}
                  {tvs}
                  onsources={guestScout
                    ? undefined
                    : () => {
                        if (displayedSeason !== null) {
                          sourceTarget = { season: displayedSeason, episode: e.number };
                          void sourcesPanel?.show();
                        }
                      }}
                  onrecheck={model && scout && !guestScout && d.imdbId
                    ? () => void recheckEpisodeSources(e)
                    : undefined}
                  ondownload={jobs?.canMutate && !restricted
                    ? () => void queueEpisode(e)
                    : undefined}
                  downloadState={episodeDownloadState}
                />
              {/each}
            </ol>
          {/if}
        </div>
      </section>
    {/if}
    <div class="detail-tail" bind:this={tailRoot}>
      {#if tailReady && cast.length}
        <div aria-busy={castRemaining ? 'true' : undefined}>
          <PosterRow heading="Cast & Crew">
            {#each cast.slice(0, Math.min(castMounted, castTarget)) as c (c.id)}<PersonCard
                id={c.id}
                name={c.name}
                role={c.role}
                profilePath={c.profilePath}
              />{/each}
            {#if castRemaining}<span
                class="cast-reserve"
                data-cast-placeholder
                style:--remaining={castRemaining}
                aria-hidden="true"
              ></span>{/if}
            <!-- The sentinel also keeps the row's block height identical as its reserve becomes real cards. -->
            <span use:castEnd class="cast-end" aria-hidden="true"></span>
          </PosterRow>
        </div>
      {/if}
      {#if tailReady}
        <RelatedTitles
          detail={d}
          {content}
          {atlas}
          studios={iconicStudios}
          facts={titleFacts}
          {active}
          mountRows={relatedMayMount}
          {shown}
        />
      {/if}
    </div>
  {/if}
{/if}

<style>
  .cinema-notice {
    max-width: 42rem;
    margin: 10px 0 0;
    color: var(--muted);
  }

  .title-sources {
    margin-bottom: 24px;
  }

  .cast-end {
    width: 1px;
    height: calc(var(--card-w) + 66.8px);
  }

  .cast-reserve {
    width: calc(var(--remaining) * var(--card-w) + (var(--remaining) - 1) * 14px);
    height: calc(var(--card-w) + 66.8px);
  }

  /* Neither placeholder is a place to stop. As snap targets, Chrome kept the reserve snapped while cards were
     inserted before it four at a time: arriving at Silo from Home, the row ended 816–2777px from its start with no
     script scrolling it. Without them as targets it stayed at 0. `span` outranks PosterRow's `.track > *`. */
  span.cast-end,
  span.cast-reserve {
    scroll-snap-align: none;
  }

  .hero {
    position: relative;
    isolation: isolate;
    display: grid;
    align-items: end;
    width: var(--presentation-width);

    /* The same height the home billboard takes, so a trailer is the same size wherever you meet it and the
       page below starts where the eye already expects it. It used to stand deliberately taller than the
       window — the actions sat just below the fold — which made the two surfaces disagree by a screenful. */
    --hero-h: var(--stable-hero-height, clamp(420px, 76lvh, 860px));

    /* How far the words sit BELOW the trailer's own box. The block is bottom-aligned, so a negative
       bottom margin moves it down while the picture keeps every pixel of its height. Eight pixels of
       the 48px action remain below the fold: enough to cue the page without manufacturing an empty
       80px action slot and 40px pad between the actions and the next section. Never positive: on a
       window taller than the hero the words would otherwise be pulled up onto the picture. */
    --hero-drop: max(0px, calc(100lvh + 8px - var(--hero-h)));

    min-height: var(--hero-h);
    margin-inline: calc(50% - var(--presentation-edge));
    margin-top: calc(-1 * var(--bar-space));

    /* The block now hangs past the hero, so the page below starts clear of it rather than under it. */
    margin-bottom: calc(24px + var(--hero-drop));
  }

  /* Past this width a height capped in pixels would letterbox the picture, exactly as it would on the
     billboard, so the hero keeps the same 16:9 floor and the two surfaces stay the same size.

     The variable, not `min-height` directly: `--hero-drop` is measured against it, and a hero that
     was 740 tall while the drop was computed from 598 pushed the words 142px too far. */
  @media (width >= 1000px) {
    .hero {
      --hero-h: max(
        var(--stable-hero-height, clamp(420px, 76lvh, 860px)),
        min(56.25vw, 1080px, 94lvh)
      );
    }
  }

  .visual {
    position: absolute;
    inset: 0;
    background: var(--bg);
  }

  /* The same framing `DetailMedia` gives the real backdrop, and the poster the same blur it gives a
     title without one, so neither shifts, crops nor scales differently when that takes over. */
  .seed-still {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
  }

  .seed-still.blurred {
    filter: blur(24px);
    transform: scale(1.12);
    opacity: 0.65;
  }

  .still-loading {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
  }

  /* The full-screen button belongs to the video, but the whole hero should offer it. It lives inside the
     media, whose own `:hover` only fires with the pointer over the picture — and the title, facts and
     actions sit in a SIBLING that paints on top of it, so reaching for the words hid the button instead of
     revealing it. Hover applies to what is under the pointer and its ancestors, never to what is merely
     underneath, so the hero has to say this itself. */
  .hero:hover :global(.expand) {
    opacity: 1;
  }

  .hero-content {
    position: relative;
    width: 100%;

    /* The page column, not a wider one of its own: this block holds the title, the facts and the
       actions' notices, and at 1520 its gutter fell outside the page's clip and shaved the first
       characters off every line. */
    max-width: var(--page-max);
    margin: 0 auto calc(-1 * var(--hero-drop));
    padding: calc(var(--bar-space) + 40px) var(--gutter) 0;
  }

  .hero-actions {
    min-height: 48px;
    margin-top: 24px;
  }

  .hero-actions :global(.actions.detail-page) {
    margin-bottom: 0;
  }

  .kid-access-handoff {
    display: grid;
    justify-items: start;
    gap: 8px;
    margin-top: 8px;
  }

  .kid-access-handoff p {
    display: grid;
    gap: 6px;
    margin: 0;
    color: var(--muted);
    line-height: 1.45;
  }

  .kid-access-handoff span {
    color: var(--fg);
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    overflow-wrap: anywhere;
  }

  .head {
    display: flex;
    gap: 40px;
    align-items: start;

    /* The hero is bottom-aligned, so this block's height is what the trailer above it does not get. */
    min-height: clamp(200px, 22vw, 300px);
  }

  .copy,
  .loading-copy {
    min-width: 0;
    flex: 1;
  }

  .poster {
    display: block;
    flex: 0 0 clamp(110px, 11vw, 160px);
    width: clamp(110px, 11vw, 160px);
    height: auto;
    aspect-ratio: 2/3;
    object-fit: cover;
    background: var(--card);
    border-radius: 16px;
    box-shadow: 0 12px 32px #0008;
  }

  h1 {
    margin: 0;
    font-size: clamp(28px, 3.4vw, 44px);
    line-height: 1.1;
  }

  .overview {
    max-width: 1000px;
    margin: 24px 0 0;
    line-height: 1.55;
  }

  .awards {
    height: 22px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--muted);
    font-size: 14px;
    margin: 12px 0 0;
  }

  .mobile-overview {
    display: none;
  }

  .continue-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 14px 24px;
    margin-top: 24px;
  }

  .seasons {
    max-width: var(--detail-content-max);
    margin-bottom: 48px;
  }

  .totals {
    color: var(--muted);
    font-size: 13px;
    margin: 0 0 10px;
  }

  .section-heading {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 16px;
    margin-bottom: 20px;
  }

  /* The seasons and their download control on one line, wrapping to two where the tabs need the width.
     The tabs carry their own bottom margin, which in a centred row would sit the icon above the middle of
     the pills — so the spacing below moves here, and the tabs give theirs up inside the bar. */
  .season-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 12px;
    margin-bottom: 24px;
  }

  .season-bar :global(.tabs) {
    margin-bottom: 0;
  }

  /* The season's watched toggle, beside its download: the same bare mark, so the two read as one set of
     things you can do to this season rather than as a control and a decoration. */
  .season-seen {
    display: flex;
    align-items: center;
    justify-content: center;
    min-height: 44px;
    padding: 8px;
    border: 0;
    border-radius: 12px;
    background: none;
    color: var(--muted);
    cursor: pointer;
  }

  .season-seen:focus-visible {
    outline: var(--ring-width) solid var(--focus-ring);
    outline-offset: 3px;
  }

  .season-seen[aria-disabled='true'] {
    opacity: 0.5;
    cursor: default;
  }

  .season-seen.on {
    color: var(--fg);
  }

  h2 {
    margin: 0;
    font-size: 24px;
  }

  .watched-count {
    color: var(--muted);
    font-size: 14px;
  }

  .episode-panel {
    position: relative;
    min-height: 120px;
  }

  .episodes {
    display: grid;
    gap: 12px;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .episodes.loading {
    opacity: 0.3;
  }

  .season-loading {
    position: absolute;
    top: 16px;
    inset-inline: 0;
    z-index: 1;
    display: grid;
    justify-content: center;
  }

  .note {
    color: var(--muted);
  }

  .retry {
    border: 1px solid var(--line);
    border-radius: 999px;
    padding: 10px 20px;
    background: none;
    color: var(--fg);
    cursor: pointer;
  }

  .extras-recovery {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px 12px;
    margin: 0 0 20px;
    color: var(--danger);
  }

  .extras-recovery button {
    border: 1px solid currentcolor;
    border-radius: 999px;
    padding: 8px 14px;
    background: transparent;
    color: inherit;
    font: inherit;
    font-weight: 650;
  }

  .extras-recovery button:focus-visible {
    outline: var(--ring-width) solid var(--focus-ring);
    outline-offset: 3px;
  }

  .extras-recovery button:disabled {
    opacity: 0.6;
  }

  .extras-recovered {
    margin: 0 0 20px;
    color: var(--muted);
  }

  .extras-recovered:focus {
    outline: none;
  }

  .placeholder {
    background: var(--card);
    border-radius: 8px;
  }

  .loading-title {
    display: block;
    width: min(100%, 360px);
    height: 2.2em;
    margin-bottom: 12px;
  }

  .loading-facts {
    display: block;
    width: min(85%, 240px);
    height: 2.8em;
  }

  .loading-actions {
    height: 48px;
    max-width: 680px;
  }

  .loading-overview {
    height: 100px;
    max-width: 70ch;
  }

  @media (width <= 759px) {
    .hero {
      /* No drop on a phone: the picture is a 16:9 block with the words under it, covering nothing. */
      --hero-drop: 0px;

      display: block;
      min-height: 0;
      margin-top: 0;
      margin-bottom: 0;
    }

    .visual {
      position: relative;
      inset: auto;
      width: 100%;
      aspect-ratio: 16/9;
    }

    .hero-content {
      padding: 24px var(--gutter) 0;
    }

    /* Reserve the full two-row action footprint only while the title is loading. Loaded actions size
       themselves from their actual rows, so an old worst-case minimum cannot become empty space before
       the overview; the explicit loading slot still keeps the hero steady when detail arrives. */
    .hero-actions.loading-slot {
      min-height: 106px;
    }

    .head {
      gap: 20px;
      align-items: start;
      min-height: clamp(144px, 33vw, 270px);
    }

    .poster {
      flex-basis: clamp(96px, 22vw, 180px);
      width: clamp(96px, 22vw, 180px);
      border-radius: 12px;
    }

    h1 {
      font-size: clamp(24px, 4vw, 32px);
    }

    .desktop-overview {
      display: none;
    }

    .mobile-overview {
      display: block;
      margin: 0 0 24px;
    }

    .overview {
      margin: 12px 0 0;
    }

    .episodes {
      gap: 12px;
    }

    .watched-count {
      font-size: 12px;
    }

    .seasons {
      margin-bottom: 32px;
    }
  }
</style>
