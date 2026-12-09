<!-- The library as its own page — the TV's Watchlist tab (WatchlistView), taken further: Continue Watching as the TV
     row builds it, the watchlist under the same three tabs Watched uses, everything watched as one long list, newest first,
     grouped by month and drawn a screenful at a time as you scroll, or one year of it. -->
<script lang="ts">
  import { i18n } from '../lib/i18n.svelte';
  import { onDestroy, tick, untrack, type Snippet } from 'svelte';
  import {
    UNKNOWN_YEAR,
    compareHistoryTitleKeys,
    episodeHistoryTally,
    watchedView,
    type SeenEpisode,
    type WatchedEntry,
  } from '../lib/history';
  import type { ContinueEntry, MediaType, Shape, Title } from '../lib/library';
  import type { HistoryCursor, HistoryFacets, HistoryFilter } from '../lib/libraryServiceProtocol';
  import { titleHref } from '../lib/route';
  import { yieldTask } from '../lib/taskYield';
  import Select from '../settings/Select.svelte';
  import PosterCard from './PosterCard.svelte';
  import WindowedPosterRow from './WindowedPosterRow.svelte';
  import TypeFilter from './TypeFilter.svelte';

  let {
    resume,
    saved,
    savedCounts,
    history,
    historyPage,
    onhistorypage,
    year,
    onyear,
    shapes,
    seen,
    seenCounts,
    failure = null,
    ondetails,
    ondismiss,
    onremove,
    onseen,
  }: {
    resume: ContinueEntry[];
    saved: Title[];
    /** Library-owned counts stay truthful while metadata for individual cards is still arriving or absent. */
    savedCounts: { all: number; movie: number; tv: number };
    history: WatchedEntry[];
    historyPage?: DisplayHistoryPage;
    onhistorypage?: (
      filter: HistoryFilter,
      cursor?: HistoryCursor,
      revision?: string,
    ) => Promise<DisplayHistoryPage | null>;
    /** The year Watched shows (`watchedYear`), or undefined for every year. */
    year?: string;
    /** Another year picked; undefined for every year. */
    onyear: (year: string | undefined) => void;
    /** Each series' season layout, by `type:id`, for how many of its episodes have aired. */
    shapes: ReadonlyMap<string, Shape>;
    /** Each series' seen episodes, by `type:id`. */
    seen: ReadonlyMap<string, readonly SeenEpisode[]>;
    /** Every series' watched count, available before exact coordinates for visible cards arrive. */
    seenCounts: ReadonlyMap<string, number>;
    failure?: string | null;
    /** Ask the library for exact watched coordinates for cards entering the drawn window. */
    ondetails?: (titles: Title[], revision?: string) => void;
    /** Off Continue Watching until it's played again; absent where nothing can be written (a guest). */
    ondismiss?: (title: Title) => Promise<boolean | undefined>;
    /** Out of the library, as the TV's Remove does. */
    onremove?: (title: Title) => Promise<boolean | undefined>;
    /** Seen or not, as the title page's Seen button does it: a series with every aired episode. */
    onseen?: (title: Title, seen: boolean) => Promise<boolean | undefined>;
  } = $props();

  type DisplayHistoryPage = {
    revision: string;
    filter: HistoryFilter;
    total: number;
    facets: HistoryFacets;
    items: WatchedEntry[];
    nextCursor?: HistoryCursor;
  };

  type Control = {
    label: string;
    icon: 'remove' | 'seen' | 'unseen';
    run: (title: Title) => Promise<boolean | undefined>;
    /** Asked first, on the same button, when the change undoes more than the card shows. */
    confirm?: string;
  };

  /** History cards drawn at once, and added each time the end of the list nears the screen. */
  const STEP = 48;
  /** How long a question waits for its second press before the button goes back to what it was. */
  const ASK_FOR = 5000;
  let count = $state(STEP);
  let bottom = $state<HTMLElement>();
  let kind = $state<MediaType | null>(null);
  let requestedPage = $state.raw<DisplayHistoryPage | null>(null);
  let requestedFilterKey = $state('');
  let pageLoading = false;
  /** The same three tabs over the watchlist. It was two headed sections, which read as two different things. */
  let savedKind = $state<MediaType | null>(null);
  /** The control waiting for its second press, by control and title, and the question it asks. */
  let confirming = $state<{ id: string; question: string } | null>(null);
  /** The latest refused desired state. A replacement Watchlist mount owns a new retry lifetime. */
  let failedAction = $state.raw<{
    title: Title;
    control: Control;
    message: string;
  } | null>(null);
  let actionGeneration = 0;
  let retrying = $state(false);
  let retryButton = $state<HTMLButtonElement | null>(null);
  let pageHeading = $state<HTMLHeadingElement | null>(null);
  let alive = true;
  onDestroy(() => {
    alive = false;
    actionGeneration += 1;
  });

  const key = (title: Title) => `${title.type}:${title.id}`;
  // A series with an episode seen is under way: it's in Continue Watching or Watched, so the watchlist doesn't also
  // offer to mark it watched.
  const listed = $derived(saved);
  const savedShown = $derived(savedKind ? listed.filter((t) => t.type === savedKind) : listed);
  /**
   * How much of the watchlist is drawn: `STEP` cards, then another `STEP` after each yield, until all of it. Drawn in
   * one go, a long watchlist was one main-thread task of every card (1 s on a throttled phone profile, 170 cards).
   * Watched waits for the whole of it, so nothing below moves while it grows.
   */
  let savedDrawn = $state(STEP);
  $effect(() => {
    const total = savedShown.length;
    let live = true;
    void (async () => {
      while (live && untrack(() => savedDrawn) < total) {
        await yieldTask();
        if (live) savedDrawn = Math.min(total, untrack(() => savedDrawn) + STEP);
      }
    })();
    return () => {
      live = false;
    };
  });
  const remoteFilter = $derived<HistoryFilter>({
    ...(kind ? { type: kind } : {}),
    ...(year ? { year } : {}),
  });
  const remoteFilterKey = $derived(`${remoteFilter.type ?? 'all'}:${remoteFilter.year ?? 'all'}`);
  const remote = $derived(
    onhistorypage && requestedFilterKey === remoteFilterKey
      ? (requestedPage ?? undefined)
      : undefined,
  );
  const view = $derived(watchedView(history, kind, year));
  const shown = $derived(onhistorypage ? (remote?.items ?? []) : view.shown);
  const filteredTotal = $derived.by(() => {
    const facets = historyPage?.facets;
    if (!facets) return shown.length;
    if (!year) return facets[kind ?? 'all'];
    return facets.years.find((candidate) => candidate.year === year)?.[kind ?? 'all'] ?? 0;
  });
  const shownTotal = $derived(remote?.total ?? filteredTotal);

  /** A retry belongs only to a card still presented by this exact page/filter authority. */
  function presented(title: Title): boolean {
    const identity = key(title);
    return (
      resume.some((entry) => key(entry.title) === identity) ||
      savedShown.slice(0, savedDrawn).some((candidate) => key(candidate) === identity) ||
      shown.some((entry) => key(entry.title) === identity)
    );
  }

  $effect(() => {
    if (failedAction && !presented(failedAction.title)) failedAction = null;
  });

  $effect(() => {
    if (!failedAction || retrying) return;
    void tick().then(() => retryButton?.focus());
  });
  const facetYears = $derived(
    (() => {
      const values =
        historyPage?.facets.years.map(({ year: filed, all, movie, tv }) => ({
          year: filed,
          count: kind ? (kind === 'movie' ? movie : tv) : all,
        })) ?? [];
      if (year && !values.some((candidate) => candidate.year === year))
        values.push({ year, count: 0 });
      const rank = (filed: string) => (filed === UNKNOWN_YEAR ? -Infinity : Number(filed));
      return values.sort((left, right) => rank(right.year) - rank(left.year));
    })(),
  );
  const yearOptions = $derived([
    { value: '', label: 'All years' },
    ...(historyPage ? facetYears.filter((y) => y.count || y.year === year) : view.years).map(
      (y) => ({
        value: y.year,
        label: i18n.format('watchlist.yearCount', '{year} ({count})', {
          year: y.year === UNKNOWN_YEAR ? i18n.phrase('Unknown') : y.year,
          count: y.count,
        }),
      }),
    ),
  ]);

  $effect(() => {
    const load = onhistorypage;
    const base = historyPage;
    const selectedFilter = remoteFilterKey;
    if (!load || !base) return;
    let current = true;
    requestedFilterKey = selectedFilter;
    if (selectedFilter === 'all:all') {
      // This effect is driven by the authoritative first page/filter. Its own merged-page assignment must not make
      // it self-trigger forever when a subscription republishes an equivalent revision.
      const previous = untrack(() => requestedPage);
      if (previous?.revision === base.revision) {
        const first = new Set(base.items.map((entry) => key(entry.title)));
        requestedPage = {
          ...base,
          items: [
            ...base.items,
            ...previous.items.filter((entry) => !first.has(key(entry.title))),
          ].sort(
            (left, right) =>
              right.at - left.at || compareHistoryTitleKeys(key(left.title), key(right.title)),
          ),
          nextCursor: previous.nextCursor,
        };
      } else requestedPage = base;
      return;
    }
    requestedPage = null;
    pageLoading = true;
    void load(remoteFilter)
      .then(
        (page) => {
          if (current) requestedPage = page;
        },
        () => {},
      )
      .finally(() => {
        if (current) pageLoading = false;
      });
    return () => {
      current = false;
    };
  });

  $effect(() => {
    ondetails?.(
      shown
        .slice(0, remote ? shown.length : count)
        .map((entry) => entry.title)
        .filter((title) => title.type === 'tv'),
      remote?.revision,
    );
  });

  // Observed again after each step: one step that doesn't reach past the screen — a very wide one — fires nothing
  // more on its own, so the list would stop there.
  $effect(() => {
    if (!bottom || (!remote?.nextCursor && count >= shown.length)) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        if (!remote?.nextCursor || !onhistorypage) {
          count += STEP;
          return;
        }
        if (pageLoading) return;
        pageLoading = true;
        const previous = remote;
        void onhistorypage(remoteFilter, previous.nextCursor, previous.revision)
          .then((page) => {
            if (!page) return;
            requestedPage =
              page.revision === previous.revision &&
              `${page.filter.type ?? 'all'}:${page.filter.year ?? 'all'}` === remoteFilterKey
                ? { ...page, items: [...previous.items, ...page.items] }
                : page;
          })
          .catch(() => {})
          .finally(() => (pageLoading = false));
      },
      { rootMargin: '800px 0px' },
    );
    observer.observe(bottom);
    return () => observer.disconnect();
  });

  $effect(() => {
    if (!confirming) return;
    const timer = setTimeout(() => (confirming = null), ASK_FOR);
    return () => clearTimeout(timer);
  });

  const day = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' });
  const monthName = new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric' });
  /** The drawn part of the history, by the month it was watched in; a watch with no time goes under Earlier. */
  const months = $derived.by(() => {
    const groups: { key: string; label: string; entries: WatchedEntry[] }[] = [];
    for (const entry of shown.slice(0, remote ? shown.length : count)) {
      const date = new Date(entry.at);
      const [month, label] =
        entry.at > 0
          ? [`${date.getFullYear()}-${date.getMonth()}`, monthName.format(date)]
          : ['earlier', 'Earlier'];
      const last = groups.at(-1);
      if (last?.key === month) last.entries.push(entry);
      else groups.push({ key: month, label, entries: [entry] });
    }
    return groups;
  });

  /** A series' seen episodes against those aired — "4 of 10 episodes" — and how far that is; none before any is seen. */
  function progressOf(title: Title): { text: string; fraction?: number } | undefined {
    if (title.type !== 'tv') return undefined;
    const identity = key(title);
    const shape = shapes.get(identity);
    const exact = seen.get(identity);
    // A summary count cannot say how many are aired: it may include specials, unaired episodes, or coordinates absent
    // from the current shape. Show its truthful total without a denominator/bar until exact coordinates arrive.
    if (exact === undefined) {
      const counted = seenCounts.get(identity) ?? 0;
      return counted ? { text: `${counted} episode${counted === 1 ? '' : 's'}` } : undefined;
    }
    const tally = episodeHistoryTally(exact, shape);
    const counted = tally.watchedEpisodes;
    if (!counted) return undefined;
    const total = tally.totalEpisodes;
    if (!total) return { text: `${counted} episode${counted === 1 ? '' : 's'}` };
    return { text: `${counted} of ${total} episodes`, fraction: counted / total };
  }

  function resumeCaption(entry: ContinueEntry): string | undefined {
    // Otherwise the card's own year line.
    return entry.episode ? `S${entry.episode.season} · E${entry.episode.episode}` : undefined;
  }

  function watchedCaption(entry: WatchedEntry): string | undefined {
    const regularEpisode =
      entry.episode?.season && entry.episode.season > 0 ? entry.episode : undefined;
    const parts = [
      progressOf(entry.title)?.text ??
        (regularEpisode ? `S${regularEpisode.season} · E${regularEpisode.episode}` : undefined),
      entry.at > 0 ? day.format(new Date(entry.at)) : undefined,
    ].filter(Boolean);
    return parts.length ? parts.join(' · ') : undefined;
  }

  function press(control: Control, title: Title) {
    const id = `${control.icon}:${key(title)}`;
    if (control.confirm && confirming?.id !== id) {
      confirming = {
        id,
        question: i18n.format('actions.confirmTitle', '{action} {title}', {
          action: i18n.phrase(control.confirm),
          title: title.title,
        }),
      };
      return;
    }
    confirming = null;
    void attempt(control, title, false);
  }

  async function attempt(control: Control, title: Title, retry: boolean) {
    if (!presented(title)) {
      failedAction = null;
      return;
    }
    const generation = ++actionGeneration;
    const restoreFocus = retry && document.activeElement === retryButton;
    const focusIndex = restoreFocus
      ? Array.from(
          document.querySelectorAll<HTMLElement>('[data-watchlist-card] a[href]'),
        ).findIndex(
          (link) =>
            link.closest<HTMLElement>('[data-watchlist-card]')?.dataset.watchlistCard ===
            key(title),
        )
      : -1;
    if (!retry) failedAction = null;
    retrying = retry;
    const saved = await control.run(title);
    if (!alive || generation !== actionGeneration) return;
    // Let the parent publish its exact failure copy before retaining it beside this desired action.
    await tick();
    if (!alive || generation !== actionGeneration) return;
    retrying = false;
    if (saved === false && presented(title)) {
      failedAction = {
        title,
        control,
        message: failure ?? 'Couldn’t save that. Check that this device is on your network.',
      };
    } else if (saved === true) {
      failedAction = null;
      if (restoreFocus) {
        await tick();
        const links = Array.from(
          document.querySelectorAll<HTMLElement>('[data-watchlist-card] a[href]'),
        );
        (links[Math.min(Math.max(focusIndex, 0), links.length - 1)] ?? pageHeading)?.focus();
      }
    }
  }

  function retryFailedAction() {
    const failed = failedAction;
    if (!failed || retrying) return;
    void attempt(failed.control, failed.title, true);
  }

  /** A press anywhere but on the question, or Escape, takes the question back. */
  function dismissQuestion(event: Event) {
    if (!confirming) return;
    if (event instanceof KeyboardEvent && event.key !== 'Escape') return;
    if (event.target instanceof Element && event.target.closest('[data-asking]')) return;
    confirming = null;
  }

  const savedControls = $derived<Control[]>([
    ...(onseen
      ? [{ label: 'Mark watched', icon: 'seen' as const, run: (t: Title) => onseen(t, true) }]
      : []),
    ...(onremove
      ? [{ label: 'Remove from Watchlist', icon: 'remove' as const, run: onremove }]
      : []),
  ]);
  const resumeControls = $derived<Control[]>(
    ondismiss
      ? [{ label: 'Remove from Continue Watching', icon: 'remove' as const, run: ondismiss }]
      : [],
  );
  function watchedControls(entry: WatchedEntry): Control[] {
    if (!onseen) return [];
    return [
      {
        label: 'Mark unwatched',
        icon: 'unseen',
        run: (t) => onseen(t, false),
        // A series comes off with every one of its episodes, which no single card shows.
        confirm: entry.title.type === 'tv' ? 'Unmark all episodes?' : undefined,
      },
    ];
  }
</script>

<svelte:window onpointerdown={dismissQuestion} onkeydown={dismissQuestion} />

{#snippet framed(title: Title, controls: Control[], card: Snippet)}
  <div class="framed" data-watchlist-card={key(title)} data-spatial-overlay>
    {@render card()}
    {#if controls.length}
      <div class="controls" data-spatial-overlay-actions>
        {#each controls as control (control.icon)}
          {@const asking = confirming?.id === `${control.icon}:${key(title)}`}
          <button
            type="button"
            class="control"
            class:asking
            data-asking={asking || undefined}
            aria-label={asking && control.confirm
              ? `${control.confirm} ${title.title}`
              : `${control.label} ${title.title}`}
            title={asking ? control.confirm : control.label}
            onclick={() => press(control, title)}
          >
            {#if asking}
              <span class="ask">{control.confirm}</span>
            {:else}
              <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
                {#if control.icon === 'remove'}
                  <path d="m6 6 12 12M18 6 6 18" />
                {:else if control.icon === 'seen'}
                  <path d="m5 12.5 4.5 4.5L19 7.5" />
                {:else}
                  <path d="M3 12s3.5-6 9-6 9 6 9 6-3.5 6-9 6-9-6-9-6Z" />
                  <path d="m4 4 16 16" />
                {/if}
              </svg>
            {/if}
          </button>
        {/each}
      </div>
    {/if}
  </div>
{/snippet}

{#snippet grid(titles: Title[])}
  <div class="grid" data-spatial-grid>
    {#each titles as title (key(title))}
      {#snippet card()}
        <PosterCard {title} href={titleHref(title)} menu={false} />
      {/snippet}
      {@render framed(title, savedControls, card)}
    {/each}
  </div>
{/snippet}

<div class="title">
  <h1 bind:this={pageHeading} tabindex="-1">{i18n.phrase('Watchlist')}</h1>
  <!-- The library's other list: what the source service is preparing for it, from any device. -->
  <a class="aside" href="/downloads">{i18n.phrase('Downloads')} ›</a>
</div>
{#if failedAction}
  <div class="failure" role="alert">
    <span>{i18n.phrase(failedAction.message)}</span>
    <button bind:this={retryButton} type="button" disabled={retrying} onclick={retryFailedAction}>
      {i18n.phrase('Try again')}
    </button>
  </div>
{/if}
<p class="visually-hidden" aria-live="polite">{confirming?.question ?? ''}</p>

{#if !resume.length && !saved.length && !(historyPage?.facets.all ?? history.length)}
  <p class="note">
    Nothing here yet. Add titles to your watchlist from their page, and what you watch on the TV or
    here shows up as you go.
  </p>
{/if}

{#if resume.length}
  <!-- Windowed as Home's is: thirty cards in progress were thirty cards mounted at once. -->
  <WindowedPosterRow
    heading="Continue Watching"
    items={resume}
    itemKey={(entry) => key(entry.title)}
    itemHref={(entry) => titleHref(entry.title)}
    itemLabel={(entry) => entry.title.title}
  >
    {#snippet children(entry, onscreen)}
      {#snippet card()}
        <PosterCard
          title={entry.title}
          caption={resumeCaption(entry)}
          progress={entry.fraction}
          href={titleHref(entry.title)}
          menu={false}
          {onscreen}
        />
      {/snippet}
      {@render framed(entry.title, resumeControls, card)}
    {/snippet}
  </WindowedPosterRow>
{/if}

{#if savedCounts.all}
  <section aria-label={i18n.phrase('Watchlist')}>
    <div class="heading">
      <h2>
        {i18n.phrase('Watchlist')}
        <span class="count">{savedKind ? savedCounts[savedKind] : savedCounts.all}</span>
      </h2>
      <TypeFilter
        value={savedKind}
        onchange={(value) => {
          savedKind = value;
          savedDrawn = STEP;
        }}
        label="Show in Watchlist"
      />
    </div>
    {@render grid(savedShown.slice(0, savedDrawn))}
    {#if !savedShown.length}
      <p class="note">Nothing of these on your watchlist.</p>
    {/if}
  </section>
{/if}

{#if historyPage?.facets.all ?? history.length}
  <section aria-label="Watched">
    <div class="heading">
      <h2>Watched <span class="count">{shownTotal}</span></h2>
      <div class="filters">
        <Select
          label="Year watched"
          value={year ?? ''}
          options={yearOptions}
          onchange={(value) => {
            count = STEP;
            onyear(value || undefined);
          }}
        />
        <TypeFilter
          value={kind}
          onchange={(value) => {
            kind = value;
            // A different filter starts the list from its top again.
            count = STEP;
          }}
          label="Show in Watched"
        />
      </div>
    </div>
    {#each months as month (month.key)}
      <h3>{month.label}</h3>
      <div class="grid" data-spatial-grid>
        {#each month.entries as entry (key(entry.title))}
          {#snippet card()}
            <PosterCard
              title={entry.title}
              caption={watchedCaption(entry)}
              progress={progressOf(entry.title)?.fraction}
              href={titleHref(entry.title)}
              menu={false}
            />
          {/snippet}
          {@render framed(entry.title, watchedControls(entry), card)}
        {/each}
      </div>
    {/each}
    {#if !shown.length}
      <p class="note">Nothing watched of these yet.</p>
    {/if}
    <div bind:this={bottom} class="bottom" aria-hidden="true"></div>
  </section>
{/if}

<style>
  .title {
    display: flex;
    align-items: baseline;
    gap: 16px;
    margin: 0 0 24px;
  }

  h1 {
    margin: 0;
    font-size: 28px;
  }

  .aside {
    color: var(--muted);
    font-size: 14px;
    text-decoration: none;
    white-space: nowrap;
  }

  .aside:hover,
  .aside:focus-visible {
    color: var(--fg);
    text-decoration: underline;
    text-underline-offset: 3px;
  }

  h2 {
    margin: 0 0 12px;
    font-size: 20px;
  }

  h3 {
    margin: 8px 0 12px;
    color: var(--muted);
    font-size: 15px;
    font-weight: 600;
  }

  .count {
    margin-left: 6px;
    color: var(--muted);
    font-size: 15px;
    font-weight: 500;
  }

  .note {
    color: var(--muted);
  }

  .failure {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px 12px;
    color: var(--danger);
  }

  .failure button {
    border: 1px solid currentcolor;
    border-radius: 999px;
    padding: 6px 12px;
    color: inherit;
    background: transparent;
    font: inherit;
    font-weight: 650;
  }

  .failure button:focus-visible {
    outline: 3px solid var(--focus);
    outline-offset: 2px;
  }

  .visually-hidden {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }

  section {
    margin-bottom: 32px;
  }

  .heading {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px 16px;
    margin-bottom: 12px;
  }

  .heading h2 {
    margin: 0;
  }

  .filters {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }

  /* Search's grid (SearchResults), so a page of posters looks the same wherever it is. */
  .grid {
    --card-w: 100%;

    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(clamp(120px, 28vw, 170px), 1fr));
    gap: 20px 14px;
    margin-bottom: 24px;
  }

  .framed {
    position: relative;
  }

  .controls {
    position: absolute;
    top: 8px;
    right: 8px;
    display: flex;
    gap: 6px;
  }

  .control {
    display: grid;
    place-items: center;
    min-width: 28px;
    height: 28px;
    padding: 0;
    border: 0;
    border-radius: 999px;
    background: rgb(0 0 0 / 0.72);
    color: var(--fg);
    cursor: pointer;
  }

  .control.asking {
    padding: 0 10px;
    background: var(--danger);
  }

  .ask {
    font-size: 12px;
    font-weight: 600;
    white-space: nowrap;
  }

  .control svg {
    fill: none;
    stroke: currentcolor;
    stroke-width: 2;
    stroke-linecap: round;
    stroke-linejoin: round;
  }

  /* Out of the way until the card is pointed at, where there is a pointer to point with; always there on touch. While
     hidden they take no clicks, so a tap on a poster's corner can't remove what nobody could see. */
  @media (hover: hover) {
    .controls {
      opacity: 0;
      pointer-events: none;
    }

    .controls:focus-within {
      opacity: 1;
      pointer-events: auto;
    }

    .framed:hover .controls {
      opacity: 1;
      pointer-events: auto;
    }
  }

  .bottom {
    height: 1px;
  }
</style>
