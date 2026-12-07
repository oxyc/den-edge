<!-- Search, browse-first (the TV's Explore, oxyc/den#69). Before anything is typed: All, Movies or Series — All by
     default — one chip open — For You, a genre, a recipe or a mood — and the endless grid it fills. Typing searches
     instead, and clearing the query returns to the chip that was open, since the address still names it. -->
<script lang="ts">
  import { tick, untrack } from 'svelte';
  import ExploreChips from './ExploreChips.svelte';
  import ExploreTabs from './ExploreTabs.svelte';
  import FacetSuggestions from './FacetSuggestions.svelte';
  import Loading from './Loading.svelte';
  import Picks from './Picks.svelte';
  import SearchResults from './SearchResults.svelte';
  import TypeFilter from './TypeFilter.svelte';
  import { contentPages, equivalentGenre } from '../lib/catalog';
  import {
    applyPick,
    chipsOf,
    emptyOptions,
    exploreChips,
    exploreFeed,
    fansChip,
    filterChips,
    likeChip,
    offered,
    pendingChip,
    perType,
    taken,
    PROMPTS,
    remapSet,
    slotOf,
    browseChips,
    countedEmptyAcross,
    countryChips,
    HISTORY_CHIPS,
    historyFacet,
    pillOrder,
    type Chip,
  } from '../lib/explore';
  import { countItems, filterItems, groupKind } from '../lib/facetCounts';
  import { filterCountSplit, mergeFilterValues, type FilterCounts } from '../lib/filterRoutes';
  import { contentFilterCounts, contentFilterValues } from '../lib/contentAtlas';
  import { titleKey, type ExploreType, type MediaType, type Title } from '../lib/library';
  import { navigate } from '../lib/navigation';
  import { Pager } from '../lib/pager.svelte';
  import { peopleFromExplore } from '../lib/people';
  import { isHidden, type Prefs } from '../lib/prefs';
  import { FACET, fansOf, likeOf, peopleHref, searchHref, type Explore } from '../lib/route';
  import type { Hit } from '../lib/search';
  import { rememberSearch } from '../lib/recentSearches';
  import type { ContentServiceClientPort } from '../lib/contentServiceClient';

  let {
    query,
    explore = {},
    content,
    atlas,
    prefs,
    shown = () => true,
    seeds = [],
    owned = new Set(),
    watched,
    active = true,
  }: {
    query: string;
    /** What Explore is browsing, from the address. */
    explore?: Explore;
    content: ContentServiceClientPort;
    atlas: string | null;
    prefs: Prefs;
    /** What the browse rows hide — the grid is one of them. Typed results keep their own, looser rule. */
    shown?: (title: Title) => boolean;
    /** The library's latest titles, For You's seeds. */
    seeds?: Title[];
    /** Every title the library holds, by `type:id`. */
    owned?: ReadonlySet<string>;
    /** The active profile's authoritative watched-title keys; absent without library activity authority. */
    watched?: ReadonlySet<string>;
    /** The page on screen, rather than one kept behind it. */
    active?: boolean;
  } = $props();

  const title = async (ref: { type: MediaType; id: number }, signal?: AbortSignal) =>
    (await content.query({ kind: 'titles', titles: [ref] }, signal)).titles[0] ?? null;
  const rulesKey = $derived(
    JSON.stringify([
      [...prefs.excludedGenres].sort(),
      [...prefs.excludedLanguages].sort(),
      prefs.hideAnime,
    ]),
  );
  const typing = $derived(query.trim().length >= 2);
  function changeTVQuery(value: string) {
    navigate(searchHref(value, explore), true);
    window.scrollTo({ top: 0, behavior: 'instant' });
  }
  async function leaveTVSearchField(event: KeyboardEvent & { currentTarget: HTMLInputElement }) {
    if (event.key === 'Escape' && event.currentTarget.value) {
      event.preventDefault();
      changeTVQuery('');
      return;
    }
    if (event.key !== 'ArrowDown') return;
    event.preventDefault();
    await tick();
    document
      .querySelector<HTMLElement>(
        '[data-route-page][data-active="true"] section.search .browse button, [data-route-page][data-active="true"] section.search .grid a, [data-route-page][data-active="true"] section.search .rail button',
      )
      ?.focus({ preventScroll: false });
  }
  /** The year floor by value: `prefs` is a new object whenever it is re-read, and the feed must not restart for that. */
  const minYear = $derived(prefs.minReleaseYear);

  // Explore and typed results both show every type until one is chosen: one `type` in the address for both.
  const exploreType = $derived<ExploreType>(explore.type ?? 'all');
  const chipsFor = (type: ExploreType) => [
    ...exploreChips(type, {
      hiddenGenres: prefs.excludedGenres,
      atlas: atlas !== null,
      minYear: prefs.minReleaseYear,
    }),
    ...(__DEN_TV__ || watched === undefined ? [] : HISTORY_CHIPS),
  ];
  /** The facets picked, as the address holds them; a string, so an identical list is not a new one. */
  const selectionKey = $derived((explore.chips ?? []).join(','));
  const selection = $derived(selectionKey ? selectionKey.split(',') : []);

  /**
   * The names of the titles a "Like" or a "Fans of" is for, by facet id: set as one is picked, and looked up for one
   * the address brought, its pill saying "Like…" or "Fans of…" until then.
   */
  let likeNames = $state.raw<Record<string, string>>({});
  const like = $derived(selection.find((id) => likeOf(id)));
  const fans = $derived(selection.find((id) => fansOf(id)));
  $effect(() => {
    let current = true;
    for (const id of [like, fans]) {
      const ref = id && (likeOf(id) ?? fansOf(id));
      if (!id || !ref || untrack(() => likeNames[id])) continue;
      title(ref)
        .then((title) => {
          if (current && title) likeNames = { ...likeNames, [id]: title.title };
        })
        .catch((error: unknown) => console.warn('search: no name for', id, error));
    }
    return () => {
      current = false;
    };
  });
  /**
   * Whether atlas's filter has answered here: from then on, picks it can mix stand together (`clash`). Its counts
   * arrive after each pick, so this holds from the first answer rather than flickering with each.
   */
  let filtered = $state(false);
  /**
   * atlas's last counts, and the type and selection they were counted for (the effect further down): one answer, or
   * under All without atlas's `all` route, each type's (`sides`), which only judge an option together.
   */
  let filterAnswer = $state.raw<{
    key: string;
    answers: FilterCounts[];
    sides?: { type: MediaType; counts: FilterCounts | null }[];
  } | null>(null);
  /** People and characters picked from the search field, by facet id: their names, for their pills. */
  let named = $state.raw<Record<string, Chip>>({});
  /**
   * The rail's chips for the type, with those only atlas's filter knows from its last counts; and every chip a pill
   * can be for — a picked "Like", a typeahead's pick, and a pick of atlas's not yet named ("Person…").
   */
  const chips = $derived(chipsFor(exploreType));
  const listed = $derived(
    [...chips, ...(filterAnswer?.answers.flatMap(filterChips) ?? [])].filter(
      (chip, at, all) => all.findIndex((other) => other.id === chip.id) === at,
    ),
  );
  // Atlas's complete country values are searchable and can name restored links, but do not turn the compact
  // Explore rail/sheet into a list of every country.
  const searchable = $derived(
    [...listed, ...countryChips(filterAnswer?.answers ?? [])].filter(
      (chip, at, all) => all.findIndex((other) => other.id === chip.id) === at,
    ),
  );
  const known = $derived.by(() => {
    // A pick's own name first: atlas's counts can list the same person with no label for them, which names them by
    // their bare id, and those arrive the moment the pick is made.
    const all = [...Object.values(named), ...searchable, ...(__DEN_TV__ ? [] : HISTORY_CHIPS)];
    if (like) all.push(likeChip(like, likeNames[like]));
    if (fans) all.push(fansChip(fans, likeNames[fans]));
    for (const id of selection) {
      const pending = !all.some((chip) => chip.id === id) && pendingChip(id);
      if (pending) all.push(pending);
    }
    return all;
  });
  const names = (ids: string[]) =>
    chipsOf(ids, known)
      .map((c) => c.label)
      .join(', ');
  /** What gave way to the last pick, said once: "Nordic Noir replaced Korean." */
  let status = $state('');

  /** Each pick and type is somewhere a person went, so each gets its own history entry. */
  function go(next: Explore, text = query) {
    navigate(searchHref(text, next));
  }

  /** The selection moves with the type, genres to their closest counterparts (SearchModel.setScope). */
  function chooseType(type: MediaType | null) {
    const to = type ?? 'all';
    const { set, dropped } = remapSet(selection, exploreType, to, chipsFor(to));
    status = dropped.length ? `${names(dropped)}: nothing like it in ${NOUN[to]}.` : '';
    go({ type: type ?? undefined, chips: set });
  }
  const typeHref = (type: MediaType | null) => {
    const to = type ?? 'all';
    const { set } = remapSet(selection, exploreType, to, chipsFor(to));
    return searchHref(query, { type: type ?? undefined, chips: set });
  };
  const NOUN: Record<ExploreType, string> = {
    all: 'films or series',
    movie: 'movies',
    tv: 'series',
  };

  /**
   * Under All, the picks one type has no form of, said as a standing note beside the status: "Horror: movies only."
   * Their type's feed is the grid (`perType`). A "Like" or a "Fans of" is both types' already.
   */
  const scope = $derived.by(() => {
    if (exploreType !== 'all' || typing || !selection.length || like || fans) return '';
    return perType(selection)
      .map(({ type, dropped }) =>
        dropped.length ? `${names(dropped)}: ${type === 'tv' ? 'movies' : 'series'} only.` : '',
      )
      .filter(Boolean)
      .join(' ');
  });

  /** Personal facets stay local: catalog providers receive only the title facts they understand. */
  const catalogSelection = $derived(selection.filter((id) => historyFacet(id) === undefined));
  const history = $derived(
    __DEN_TV__ ? undefined : selection.map(historyFacet).find((value) => value !== undefined),
  );
  const historyUnavailable = $derived(history !== undefined && watched === undefined);
  const historyAdmits = (title: Title) =>
    history === undefined || (watched !== undefined && watched.has(titleKey(title)) === history);
  const watchedRefs = $derived.by(() =>
    [...(watched ?? [])].flatMap((key): { type: MediaType; id: number }[] => {
      const [type, raw] = key.split(':');
      const id = Number(raw);
      return (type === 'movie' || type === 'tv') && Number.isInteger(id) && id > 0
        ? [{ type, id }]
        : [];
    }),
  );

  // The selection's feed. Only the selection, and what reaches content and atlas, start it again: a new seed or a write
  // elsewhere must not empty a grid someone is scrolling. It waits while a query is typed, and is still where it
  // was once the query is cleared.
  const feed = $derived.by(() => {
    const useSeen = history === true && !catalogSelection.length;
    const refs = useSeen
      ? watchedRefs.filter((ref) => exploreType === 'all' || ref.type === exploreType)
      : [];
    const row = useSeen
      ? {
          id: `seen-${exploreType}`,
          title: 'Seen',
          load: async (page: number, signal?: AbortSignal) => {
            const batch = refs.slice((page - 1) * 20, page * 20);
            return batch.length
              ? (await content.query({ kind: 'titles', titles: batch }, signal)).titles
              : [];
          },
        }
      : exploreFeed(catalogSelection, exploreType, {
          pages: contentPages(content),
          atlas,
          seeds: untrack(() => seeds),
          owned: untrack(() => owned),
          minYear,
          title,
          content,
        });
    const admitted = (title: Title) =>
      !historyUnavailable && historyAdmits(title) && shown(title) && (row.filter?.(title) ?? true);
    return { pager: new Pager(row.load, admitted), admitted };
  });
  const feedHits = $derived(
    feed.pager.titles.filter(feed.admitted).map((title): Hit => ({ kind: 'title', title })),
  );
  // The derived feed changes ownership with the selected category. Stop its page request immediately; a provider
  // that ignores cancellation still cannot publish into the replacement Pager.
  $effect(() => {
    const pager = feed.pager;
    return () => pager.dispose();
  });
  $effect(() => {
    if (!typing && feed.pager.page === 0) void feed.pager.more();
  });

  // A new chip starts at the top of the page, as a new page would. On what was picked, not on the feed: the feed is
  // also rebuilt when atlas answers and after every library sync that brings a row, and this page stays mounted,
  // hidden, under a title opened from it — so a scroll on data arriving moved the title page back to its top.
  const selected = $derived(`${exploreType}:${selectionKey}`);
  let lastSelected = untrack(() => selected);
  $effect(() => {
    if (selected === lastSelected) return;
    lastSelected = selected;
    if (untrack(() => active)) window.scrollTo({ top: 0, behavior: 'instant' });
  });

  let hits = $state.raw<Hit[] | null>(null);
  let failed = $state(false);
  let pending = $state(false);

  $effect(() => {
    const text = query.trim();
    void rulesKey;
    const rules = untrack(() => prefs);
    let current = true;
    failed = false;
    if (text.length < 2) {
      hits = null;
      pending = false;
      return;
    }
    // The last results stay while the next load: tearing the grid down for a spinner on every letter is what
    // made typing feel slow. The spinner is only for a search with nothing on screen yet.
    pending = true;
    // At once, on every letter: a wait here only added its own 300 ms to every search. The one before this letter's
    // is told it has been typed past, so it asks TMDB nothing more.
    const typedPast = new AbortController();
    const visible = (found: Hit[]) =>
      found.filter(
        (hit) =>
          hit.kind === 'person' ||
          !isHidden(hit.title, rules, {
            ignoringYearFloor: true,
            requirePoster: !hit.awaiting,
            // Typing a name is an explicit request: a direct match still shows past the hidden-language and
            // hidden-genre filters (never past the adult flag or the parental ceiling, enforced elsewhere).
            query: text,
          }),
      );
    // The grid as it improves — named at once, then each poster as it lands — one repaint per frame at most.
    let improving: Hit[] | null = null;
    let frame = 0;
    const paint = () => {
      frame = 0;
      if (!current || !improving) return;
      hits = visible(improving);
      improving = null;
      pending = false;
    };
    const timer = setTimeout(async () => {
      try {
        const result = await content.query(
          { kind: 'search', query: text },
          typedPast.signal,
          undefined,
          (partial) => {
            if (!current) return;
            improving = partial.hits;
            frame ||= requestAnimationFrame(paint);
          },
        );
        if (!current) return;
        improving = null;
        hits = visible(result.hits);
        pending = false;
      } catch {
        if (current) {
          failed = true;
          hits = [];
        }
      } finally {
        if (current) pending = false;
      }
    });
    return () => {
      current = false;
      typedPast.abort();
      clearTimeout(timer);
      if (frame) cancelAnimationFrame(frame);
    };
  });

  /**
   * The genres picked narrow typed results, as the type does. The other facets can't be combined with a query —
   * atlas ranks a mood's row, and TMDB's search takes no genre or country — so while a query is typed they wait,
   * unapplied and out of the Selected group, until it is cleared.
   */
  const narrowing = $derived(
    typing ? selection.filter((id) => slotOf(id) === 'genre').map((id) => Number(id.slice(6))) : [],
  );
  /**
   * A title in `genre` of the browsed type (All's are the films'), or in its closest counterpart for a title of the
   * other type.
   */
  const inGenre = (title: Title, genre: number) => {
    const ids = title.genreIds ?? [];
    const space = exploreType === 'tv' ? 'tv' : 'movie';
    return ids.includes(equivalentGenre(genre, space, title.type) ?? genre);
  };
  /** Typed results of the chosen type and genres; people only under All, as on the TV, and never in a genre. */
  const typedHits = $derived(
    (hits ?? []).filter((hit) =>
      hit.kind === 'person'
        ? history === undefined && explore.type === undefined && narrowing.length === 0
        : (explore.type === undefined || hit.title.type === explore.type) &&
          narrowing.every((genre) => inGenre(hit.title, genre)) &&
          !historyUnavailable &&
          historyAdmits(hit.title),
    ),
  );

  /**
   * A chip picked, from the rail, a pill or the Browse row. It stacks onto the selection, or comes out if it was in
   * it, and whatever it can't stand beside gives way, said in the status line. `keepQuery` says whether a typed query
   * stays: a rail genre narrows it, a pill taken out leaves it; anything else opens the selection's feed in the
   * query's place — a new entry, so Back returns to the search.
   */
  const narrowsTyped = (id: string) => slotOf(id) === 'genre' || slotOf(id) === 'history';
  function pick(id: string, keepQuery = typing && narrowsTyped(id)) {
    const { href, note } = picking(id, keepQuery);
    status = note;
    navigate(href);
  }
  /** Where picking `id` leads, and what the status line then says gave way to it. */
  function picking(id: string, keepQuery = typing && narrowsTyped(id)) {
    const { set, removed } = applyPick(selection, id, exploreType, filtered);
    const label = known.find((c) => c.id === id)?.label ?? '';
    return {
      href: searchHref(keepQuery ? query : '', { type: explore.type, chips: set }),
      note: removed.length ? `${label} replaced ${names(removed)}.` : '',
    };
  }

  /** What the rail treats as picked: everything, or while typing only the genres that narrow the results. */
  const shownSelection = $derived(typing ? selection.filter(narrowsTyped) : selection);
  /**
   * Every pick, over the grid, a kind's values side by side where atlas's filter takes them as either-or. While a
   * query is typed, all but the genres wait: shown, but paused.
   */
  const picked = $derived(
    pillOrder(selection, (id) => (filtered ? groupKind(id, exploreType) : undefined)).flatMap(
      ({ id, or }) =>
        chipsOf([id], known).map((chip) => ({
          chip,
          or,
          paused: typing && !narrowsTyped(chip.id),
        })),
    ),
  );

  /** Every pick taken out at once, the query left as it is. */
  function clearAll() {
    status = '';
    go({ type: explore.type, chips: [] }, typing ? query : '');
  }
  /**
   * atlas's counts beside the selection (`filterRoutes.ts`): one request per selection, asked at once, the last one
   * dropped when the next begins. They judge what would show nothing only beside the selection they were
   * counted for; the options they list, and the pills' names, stay from the last answer until the next.
   *
   * Under All, where atlas has no `all` route, each type the grid shows is counted beside the selection as that type
   * asks it (`perType`), and an option is judged empty only where both say so (`countedEmptyAcross`).
   */
  $effect(() => {
    const here = atlas;
    const type = exploreType;
    const key = `${type}|${selectionKey}`;
    const set = catalogSelection;
    if (!here) return;
    // Country results use TMDB's strict origin-country query. Atlas counts use every Wikidata co-production
    // country, so showing them beside this selection would describe a different result set.
    if (set.some((id) => slotOf(id) === 'country' || slotOf(id) === 'region')) {
      filterAnswer = null;
      filtered = false;
      return;
    }
    const ask = new AbortController();
    const signal = ask.signal;
    const timer = setTimeout(async () => {
      const answer = await contentFilterCounts(content, type, countItems(set, type), signal);
      let next: typeof filterAnswer = answer ? { key, answers: [answer] } : null;
      if (!answer && type === 'all' && !signal.aborted) {
        const sides = await Promise.all(
          perType(set)
            .filter((side) => !side.dropped.length)
            .map(async (side) => ({
              type: side.type,
              counts: await contentFilterCounts(
                content,
                side.type,
                countItems(side.set, side.type),
                signal,
              ),
            })),
        );
        const answers = sides.flatMap((side) => side.counts ?? []);
        next = answers.length ? { key, answers, sides } : null;
      }
      if (signal.aborted) return;
      filterAnswer = next;
      if (next) filtered = true;
    });
    return () => {
      clearTimeout(timer);
      ask.abort();
    };
  });
  const current = $derived(
    filterAnswer?.key === `${exploreType}|${selectionKey}` ? filterAnswer : null,
  );
  const counts = $derived(current && !current.sides ? (current.answers[0]?.kinds ?? null) : null);
  const split = $derived(selection.length && current ? filterCountSplit(current.answers) : '');
  const counted = $derived.by(() => {
    const sides = current?.sides?.map((side) => ({
      type: side.type,
      counts: side.counts?.kinds ?? null,
    }));
    return sides ? (id: string) => countedEmptyAcross(id, sides) : null;
  });

  /**
   * People and characters the typed text names, from atlas's filter, beside the selection: a person by name as a
   * maker ("director/writer") or else as cast ("actor"), a character from three letters. Asked on every letter, the
   * last ask dropped when the next begins; none where atlas has no such route. Under All, where atlas has no `all`
   * route, each type's answers together.
   */
  let found = $state.raw<Chip[]>([]);
  $effect(() => {
    const text = query.trim();
    const here = atlas;
    const type = exploreType;
    const set = catalogSelection;
    found = [];
    if (!here || text.length < 2) return;
    const ask = new AbortController();
    const timer = setTimeout(async () => {
      const options = { signal: ask.signal };
      const values = async (kind: string) => {
        const answer = await contentFilterValues(
          content,
          type,
          kind,
          text,
          filterItems(set, type) ?? [],
          options.signal,
        );
        if (answer || type !== 'all') return answer ?? [];
        const sides = perType(set).filter((side) => !side.dropped.length);
        return mergeFilterValues(
          await Promise.all(
            sides.map((side) =>
              contentFilterValues(
                content,
                side.type,
                kind,
                text,
                filterItems(side.set, side.type) ?? [],
                options.signal,
              ),
            ),
          ),
        );
      };
      const [made, cast, characters] = await Promise.all([
        values('made'),
        values('cast'),
        values('character'),
      ]);
      if (ask.signal.aborted) return;
      const makers = new Set(made.map((value) => value.id));
      const people = [...made, ...cast.filter((value) => !makers.has(value.id))].map(
        (value): Chip => ({
          id: `person-${value.id}`,
          label: value.name,
          group: 'people',
          kind: makers.has(value.id) ? 'director/writer' : 'actor',
        }),
      );
      found = [
        ...people,
        ...characters.map((value): Chip => ({
          id: `character-${value.id}`,
          label: value.name,
          group: 'character',
        })),
      ].filter((chip) => FACET.test(chip.id));
    });
    return () => {
      clearTimeout(timer);
      ask.abort();
    };
  });

  /** A typeahead's pick, followed: its name is kept, for its pill, as a "Like"'s is. */
  function pickFound(chip: Chip) {
    if (chip.group === 'people' || chip.group === 'character')
      named = { ...named, [chip.id]: chip };
    status = picking(chip.id, false).note;
  }
  /**
   * Options not worth offering: any that can't stand beside the selection, and any that would show nothing beside
   * it (`emptyOptions`: atlas's counts, and the feed's loaded titles). Judged while a query is typed too: a pick from
   * the Browse row lands in the paused selection's feed, whose loaded titles are still here.
   */
  const empty = $derived(
    emptyOptions(
      selection,
      feedHits.map((hit) => (hit.kind === 'title' ? hit.title : null)).filter((t) => t !== null),
      feed.pager.exhausted,
      listed,
      { counts, counted, type: exploreType, filtered },
    ),
  );
  /**
   * Hidden: what can't stand beside the selection, any other value of a one-value kind already picked — paused or not,
   * so a paused language still keeps the Browse row from offering a second — and what would show nothing.
   */
  const hidden = (id: string) =>
    !offered(shownSelection, id, exploreType, filtered) ||
    taken(selection, id, filtered) ||
    empty.has(id);
  /**
   * The pick to take out when the selection shows nothing: the latest, since it is what emptied a feed that had
   * titles before it. (atlas's counts say what adding an option leaves, not what removing a pick would bring back,
   * and asking TMDB once per pick to find out is more than an empty page is worth.)
   */
  const culprit = $derived(chipsOf(selection.slice(-1), known)[0]);

  /**
   * The ways to browse the typed text points at, offered above its results: the categories it names, local, instant
   * and uncapped; then the people and characters atlas finds by it.
   */
  const browse = $derived(
    typing
      ? [...browseChips(query, searchable), ...found].filter(
          (c, at, all) =>
            !selection.includes(c.id) &&
            !hidden(c.id) &&
            all.findIndex((other) => other.id === c.id) === at,
        )
      : [],
  );
</script>

<!-- The type and the rail. While a query is typed the rail follows the results in the page, so they come first in
     focus order; a wide screen still draws it down the side. -->
{#snippet rail()}
  <div class="rail" class:after={typing} data-spatial-rail>
    {#if !typing}
      <TypeFilter
        value={explore.type ?? null}
        onchange={chooseType}
        href={typeHref}
        label="Browse movies, series or both"
      />
    {/if}
    <ExploreChips
      chips={listed}
      expandedChips={searchable}
      selected={shownSelection}
      {hidden}
      {typing}
      href={(id) => picking(id).href}
      onchange={(id) => (status = picking(id).note)}
    />
  </div>
{/snippet}

<section
  class="search"
  aria-label={typing ? 'Search results' : 'Explore'}
  aria-busy={typing ? pending : feed.pager.page === 0 && !feed.pager.done}
>
  {#if __DEN_TV__}
    <form
      class="tv-search-editor"
      role="search"
      onsubmit={(event) => {
        event.preventDefault();
        const input = event.currentTarget.elements.namedItem(
          'tv-search',
        ) as HTMLInputElement | null;
        if (input && input.value.trim().length >= 2) rememberSearch(input.value);
        input?.blur();
      }}
    >
      <svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true"
        ><circle cx="10.5" cy="10.5" r="6.5" /><path d="m16 16 4 4" /></svg
      >
      <input
        class="tv-search-input"
        name="tv-search"
        type="search"
        value={query}
        aria-label="Search titles, people, moods, languages…"
        placeholder="Movies, series, people, moods, languages…"
        autocomplete="off"
        enterkeyhint="search"
        oninput={(event) => changeTVQuery(event.currentTarget.value)}
        onkeydown={leaveTVSearchField}
      />
    </form>
  {/if}
  {#if typing}
    <h1>Search</h1>
  {:else}
    <ExploreTabs
      current="explore"
      explore={searchHref('', explore)}
      people={peopleHref(peopleFromExplore(explore))}
    />
  {/if}
  <div class="explore" data-spatial-split>
    {#if !typing}{@render rail()}{/if}
    <div class="feed">
      {#if typing}
        <div class="controls">
          <TypeFilter
            value={explore.type ?? null}
            onchange={chooseType}
            href={typeHref}
            label="Show in search results"
          />
        </div>
      {/if}
      <!-- The picks, over what they pick, at every width: quiet, since the grid is what they are about. -->
      <Picks picks={picked} onremove={(id) => pick(id, typing)} onclear={clearAll} />
      <p class="status" role="status">{[status, scope, split].filter(Boolean).join(' ')}</p>
      {#if typing}
        <!-- Picking one turns the query into it: the query goes, the pick stays, Back brings the query back. -->
        <FacetSuggestions
          chips={browse}
          {query}
          href={(chip) => picking(chip.id, false).href}
          onpick={pickFound}
        />
        {#if hits === null}
          <Loading label="Searching" />
        {:else if historyUnavailable}
          <p class="note" role="status">Link a library to filter titles by what you’ve seen.</p>
        {:else if typedHits.length}
          <div class:stale={pending}>
            <SearchResults hits={typedHits} onopen={() => rememberSearch(query)} />
          </div>
        {:else if !pending}
          <p class="note" role="status">
            {failed ? 'Couldn’t search right now. Try again in a moment.' : 'No matches.'}
          </p>
        {/if}
      {:else}
        {#if !selection.length}
          <div class="prompts" role="group" aria-label="Try describing it">
            <span class="try">Try describing it</span>
            {#each PROMPTS as prompt (prompt)}
              <a href={searchHref(prompt, { type: explore.type })}>“{prompt}”</a>
            {/each}
          </div>
        {/if}
        {#if historyUnavailable}
          <p class="note" role="status">Link a library to filter titles by what you’ve seen.</p>
        {:else if feedHits.length}
          <SearchResults hits={feedHits} onend={() => void feed.pager.more()} />
        {:else if feed.pager.done && !feed.pager.failed && culprit}
          <p class="note empty" role="status">
            No results with {culprit.label}.
            <button type="button" class="clear" onclick={() => pick(culprit.id, false)}
              >Remove {culprit.label}</button
            >
          </p>
        {:else if feed.pager.done && !feed.pager.failed}
          <p class="note">Nothing here yet. Try taking a pick out.</p>
        {:else if !feed.pager.done}
          <Loading label="Loading" />
        {/if}
        {#if feed.pager.failed}
          <!-- A page that didn't load says so where the grid stopped, rather than the grid simply ending. -->
          <p class="note" role="status">
            Couldn’t load {feedHits.length ? 'more' : 'these'}.
            <button type="button" class="clear" onclick={() => void feed.pager.retry()}
              >Try again</button
            >
          </p>
        {/if}
      {/if}
    </div>
    {#if typing}{@render rail()}{/if}
  </div>
</section>

<style>
  h1 {
    font-size: 28px;
    margin: 8px 0 16px;
  }

  .note {
    color: var(--muted);
  }

  .status {
    margin: 0;
    color: var(--muted);
    font-size: 14px;
  }

  /* The empty state's way out: a quiet underlined word, read at the sentence's size. */
  .clear {
    min-height: 28px;
    margin-left: 6px;
    padding: 0;
    border: 0;
    background: none;
    color: var(--muted);
    font: inherit;
    text-decoration: underline;
    text-underline-offset: 3px;
    cursor: pointer;
  }

  .clear:hover {
    color: var(--fg);
  }

  .clear:focus-visible {
    outline: var(--ring-width) solid var(--focus-ring);
    outline-offset: -2px;
  }

  .status:not(:empty) {
    margin-bottom: 12px;
  }

  /* The last results, while the next ones load. */
  .stale {
    opacity: 0.6;
    transition: opacity 120ms;
  }

  /* A phone and a tablet: the type and one line of chips over the grid. Not pinned: only the bar stays on screen,
     so a phone keeps its height for the grid, and nothing draws a band under the bar's glass. */
  .rail {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 8px;
    margin: 0 0 12px;
  }

  .controls {
    display: flex;
    margin: 0 0 12px;
  }

  .prompts {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 8px;
    margin: 0 0 18px;
  }

  .try {
    flex-shrink: 0;
    margin-right: 2px;
    color: var(--muted);
    font-size: 14px;
  }

  /* A phone: the prompts are one line that scrolls sideways too, so the grid starts on the first screen. */
  @media (width <= 759px) {
    .prompts {
      flex-wrap: nowrap;
      margin-inline: calc(-1 * var(--gutter));
      padding-inline: var(--gutter);
      overflow-x: auto;
      scrollbar-width: none;
    }

    .prompts::-webkit-scrollbar {
      display: none;
    }

    .prompts a {
      flex-shrink: 0;
      white-space: nowrap;
    }
  }

  /* Each a link to its search, its line centred by its line height: the pill's height less its border. */
  .prompts a {
    display: inline-block;
    min-height: 30px;
    padding: 0 10px;
    border: 1px dashed var(--line);
    border-radius: 999px;
    background: transparent;
    color: var(--fg);
    font-size: 14px;
    line-height: 28px;
    text-align: center;
    text-decoration: none;
    cursor: pointer;
  }

  .prompts a:hover {
    border-color: var(--muted);
  }

  /* Inset: on a phone this row scrolls sideways, and would clip a ring drawn outside it. */
  .prompts a:focus-visible {
    outline: var(--ring-width) solid var(--focus-ring);
    outline-offset: -2px;
  }

  /* A wide screen: a rail down the side, as the TV's is, with the grid beside it. */
  @media (width >= 1100px) {
    .explore {
      display: grid;
      grid-template-columns: 220px minmax(0, 1fr);
      gap: 32px;
      align-items: start;
    }

    /* The rail keeps its column whether it comes before the results in the page or after them. */
    .rail {
      position: sticky;
      top: var(--bar-space);
      grid-column: 1;
      grid-row: 1;
      gap: 18px;
      max-height: calc(100vh - var(--bar-space) - 16px);
      margin: 0;
      padding: 0 4px 16px 0;
      overflow: hidden auto;
      overscroll-behavior: contain;
      scrollbar-width: thin;
    }

    /* Every rail item paints inside its own shape. The rail must clip horizontally to remain a fixed sidebar, so
       an outer ring would be cut at either edge and focusing a wide item could scroll the column sideways. */
    .rail :global(a:focus-visible),
    .rail :global(button:focus-visible) {
      outline: var(--ring-width) solid var(--focus-ring);
      outline-offset: calc(-1 * var(--ring-width));
    }

    .feed {
      grid-column: 2;
      grid-row: 1;
    }
  }
</style>
