<!-- People: the people credited on the titles a selection matches, most prominent first, as Explore browses titles —
     the same rail, pills and endless grid. Its person traits (role, gender, birth years, nationality,
     occupation) lead the rail, then Explore's title facets, which scope which credits count ("directors of Korean
     horror"). Its state is its address (`/people?type=…&c=…&t=…&order=…`), so a view can be linked and Back takes back a pick.
     Text typed in the bar's search field here (`q=`) offers traits and facets by name, as Explore's Browse row does,
     and the people it names. -->
<script lang="ts">
  import { i18n } from '../lib/i18n.svelte';
  import { untrack } from 'svelte';
  import ExploreChips from './ExploreChips.svelte';
  import ExploreTabs from './ExploreTabs.svelte';
  import FacetSuggestions from './FacetSuggestions.svelte';
  import Loading from './Loading.svelte';
  import ServerUnreachable from './ServerUnreachable.svelte';
  import Picks from './Picks.svelte';
  import SearchResults from './SearchResults.svelte';
  import TypeFilter from './TypeFilter.svelte';
  import Select from '../settings/Select.svelte';
  import {
    applyPick,
    chipsOf,
    filterChips,
    offered,
    pendingChip,
    pillOrder,
    remapSet,
    type Chip,
  } from '../lib/explore';
  import { countedEmpty, groupKind } from '../lib/facetCounts';
  import {
    FIRST_BIRTH_YEAR,
    mergeFilterValues,
    type FilterCounts,
    type FilterPerson,
    type FilterValue,
    type PeopleCounts,
  } from '../lib/filterRoutes';
  import {
    contentFilterCounts,
    contentFilterPeople,
    contentFilterValues,
    contentPeopleCounts,
    contentTraitValues,
  } from '../lib/contentAtlas';
  import type { ExploreType, MediaType } from '../lib/library';
  import { navigate } from '../lib/navigation';
  import {
    ORDERS,
    SECTIONS,
    bornRangeId,
    bornRangeOf,
    exploreFromPeople,
    peopleSuggestions,
    pendingTraitChip,
    pickTrait,
    titleChips,
    titleItems,
    traitChip,
    traitChips,
    traitEmpty,
    traitItem,
    traitItems,
    traitOffered,
  } from '../lib/people';
  import { peopleHref, searchHref, type PeopleView } from '../lib/route';
  import type { Hit } from '../lib/search';
  import type { ContentServiceClientPort } from '../lib/contentServiceClient';

  let {
    view = {},
    content,
    atlas,
    atlasReady = true,
    atlasUnreachable = false,
    onretry = () => {},
  }: {
    /** What is browsed, from the address. */
    view?: PeopleView;
    content: ContentServiceClientPort;
    atlas: string | null;
    /** Whether the search for atlas has finished: until then, no atlas is not yet an answer. */
    atlasReady?: boolean;
    /** The search for atlas couldn't reach Den's server (`SessionServices.atlasUnreachable`). */
    atlasUnreachable?: boolean;
    /** Search for atlas again. */
    onretry?: () => void;
  } = $props();

  const type = $derived<ExploreType>(view.type ?? 'all');
  // Strings, so an identical list from a new address is not a new list.
  const chipsKey = $derived((view.chips ?? []).join(','));
  const traitsKey = $derived((view.traits ?? []).join(','));
  const chips = $derived(chipsKey ? chipsKey.split(',') : []);
  const traits = $derived(traitsKey ? traitsKey.split(',') : []);
  const order = $derived(view.order ?? 'prominence');
  const query = $derived(view.query ?? '');
  const typing = $derived(query.trim().length >= 2);

  /** Each pick, type and order is somewhere a person went: its own history entry. What is typed stays. */
  function go(next: PeopleView) {
    navigate(
      peopleHref({ query: view.query, type: view.type, chips, traits, order: view.order, ...next }),
    );
  }

  // The people, a page at a time. Only what reaches atlas starts the list again.
  const feed = $derived(
    atlas
      ? contentFilterPeople(content, type, titleItems(chips, type), traitItems(traits), order)
      : null,
  );
  let people = $state.raw<FilterPerson[]>([]);
  let total = $state<number | null>(null);
  let done = $state(false);
  let failed = $state(false);
  let page = 0;
  let loading = false;
  let current: typeof feed = null;

  /** The next page; and the one after while a page brings no one Den can draw (no TMDB id, no page to open). */
  async function more() {
    const load = current;
    if (!load || loading || done) return;
    loading = true;
    try {
      for (let burst = 0; burst < 3 && !done; burst++) {
        const answer = await load(page + 1);
        if (load !== current) return;
        page++;
        const seen = new Set(people.map((p) => p.id));
        const fresh = answer.people.filter((p) => !seen.has(p.id));
        people = [...people, ...fresh];
        total = answer.total;
        if (!answer.people.length || people.length >= answer.total) done = true;
        if (fresh.some((p) => p.tmdbId !== undefined)) break;
      }
    } catch (error) {
      if (load !== current) return;
      console.warn('people: page', page + 1, 'failed', error);
      failed = true;
      done = true;
    } finally {
      if (load === current) loading = false;
    }
  }

  $effect(() => {
    const load = feed;
    untrack(() => {
      current = load;
      people = [];
      total = null;
      failed = false;
      done = load === null;
      page = 0;
      loading = false;
      void more();
    });
  });

  // A new selection starts at the top of the page, as a new page would. On what was picked, not on the feed: the
  // feed is also rebuilt when atlas answers, and this page stays mounted, hidden, under a title or person opened
  // from it, so a scroll on that would move whichever page is on screen.
  const selected = $derived(`${type}:${chipsKey}:${traitsKey}:${order}`);
  let lastSelected = untrack(() => selected);
  $effect(() => {
    if (selected === lastSelected) return;
    lastSelected = selected;
    window.scrollTo({ top: 0, behavior: 'instant' });
  });

  // Each person's photo, from TMDB as a person's page and search draw them.
  let photos = $state.raw<Record<number, string | null>>({});
  function loadPhoto(id: number) {
    if (id in photos) return;
    photos = { ...photos, [id]: null };
    content
      .query({ kind: 'person', id })
      .then((answer) => {
        if (answer.person.state === 'ready' && answer.person.value.profilePath)
          photos = { ...photos, [id]: answer.person.value.profilePath };
      })
      .catch((error: unknown) => console.warn('people: no photo for', id, error));
  }
  /** People as cards: each once, and only those with a TMDB id, their page's address. */
  const cards = (list: { tmdbId?: number; name: string; knownFor?: { title: string }[] }[]) => {
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- Local to one derivation; nothing renders from it.
    const seen = new Set<number>();
    return list.flatMap((p): Hit[] => {
      if (p.tmdbId === undefined || seen.has(p.tmdbId)) return [];
      seen.add(p.tmdbId);
      return [
        {
          kind: 'person',
          person: {
            id: p.tmdbId,
            name: p.name,
            profilePath: photos[p.tmdbId] ?? undefined,
            ...(p.knownFor ? { knownFor: p.knownFor.map((t) => t.title) } : {}),
          },
        },
      ];
    });
  };
  const hits = $derived(cards(people));

  /**
   * atlas's counts beside the selection, asked at once, the last ask dropped when the next begins: the traits' (who would be left) and the titles'
   * (which title facets have titles). They judge what would leave nothing only beside the selection they were
   * counted for; the options they list stay from the last answer until the next.
   */
  let counts = $state.raw<{
    key: string;
    people: PeopleCounts | null;
    titles: FilterCounts | null;
  } | null>(null);
  const countsKey = $derived(`${type}|${chipsKey}|${traitsKey}`);
  $effect(() => {
    const [here, key, t] = [atlas, countsKey, type];
    const [items, picked] = [titleItems(chips, t), traitItems(traits)];
    if (!here) return;
    const ask = new AbortController();
    const signal = ask.signal;
    const timer = setTimeout(async () => {
      const [byTrait, byTitle] = await Promise.all([
        contentPeopleCounts(content, t, items, picked, signal),
        contentFilterCounts(content, t, items, signal),
      ]);
      if (!signal.aborted) counts = { key, people: byTrait, titles: byTitle };
    });
    return () => {
      clearTimeout(timer);
      ask.abort();
    };
  });
  const fresh = $derived(counts?.key === countsKey ? counts : null);

  const listedGroups = new Set(SECTIONS.map(([group]) => group));
  /** The rail's options: the traits atlas counted, Explore's title facets, and the title facets only atlas lists. */
  const listed = $derived(
    [
      ...(counts?.people ? traitChips(counts.people) : []),
      ...titleChips(type),
      ...(counts?.titles ? filterChips(counts.titles) : []),
    ].filter(
      (chip, at, all) =>
        listedGroups.has(chip.group) && all.findIndex((other) => other.id === chip.id) === at,
    ),
  );
  /** Nationalities and occupations picked from the find field, by id: their names, for their pills. */
  let named = $state.raw<Record<string, Chip>>({});
  const known = $derived.by(() => {
    const all = [...listed, ...Object.values(named)];
    for (const id of [...traits, ...chips]) {
      const pending =
        !all.some((chip) => chip.id === id) && (pendingTraitChip(id) ?? pendingChip(id));
      if (pending) all.push(pending);
    }
    return all;
  });
  const names = (ids: string[]) =>
    chipsOf(ids, known)
      .map((c) => c.label)
      .join(', ');
  /** The kind of OR group a pick joins, a trait's apart from a title facet's; none for a range of birth years. */
  const orKind = (id: string) => {
    const item = traitItem(id);
    if (item) return item.kind === 'born' && item.id.includes('-') ? undefined : `t:${item.kind}`;
    const kind = groupKind(id, type);
    return kind && `c:${kind}`;
  };
  const picked = $derived(
    pillOrder([...traits, ...chips], orKind).flatMap(({ id, or }) =>
      chipsOf([id], known).map((chip) => ({ chip, or })),
    ),
  );

  /**
   * Hidden: a second born value beside a birth-year range, a title facet that can't stand beside the picks, and
   * whatever atlas's counts say would leave nothing (only where they list a kind completely, and never another
   * value of a kind picked, which joins it as either-or).
   */
  const hidden = (id: string) => {
    if (traitItem(id))
      return !traitOffered(traits, id) || (!!fresh?.people && traitEmpty(id, fresh.people, traits));
    if (!offered(chips, id, type, true)) return true;
    const kind = groupKind(id, type);
    if (kind && chips.some((x) => groupKind(x, type) === kind)) return false;
    return !!fresh?.titles && countedEmpty(id, type, fresh.titles.kinds);
  };

  /** What gave way to the last pick, said once. */
  let status = $state('');
  /** A pick from the rail, a pill or the Browse row; `text` is what the search field keeps. */
  function pick(id: string, text = query) {
    const { href, note } = picking(id, text);
    status = note;
    navigate(href);
  }
  /** Where picking `id` leads, and what the status line then says gave way to it. */
  function picking(id: string, text = query) {
    const label = known.find((c) => c.id === id)?.label ?? '';
    const note = (removed: string[]) =>
      removed.length ? `${label} replaced ${names(removed)}.` : '';
    const here = { query: view.query, type: view.type, chips, traits, order: view.order };
    if (traitItem(id)) {
      const next = pickTrait(traits, id);
      return {
        href: peopleHref({ ...here, traits: next, query: text }),
        note: note(traits.filter((x) => x !== id && !next.includes(x))),
      };
    }
    const { set, removed } = applyPick(chips, id, type, true);
    return { href: peopleHref({ ...here, chips: set, query: text }), note: note(removed) };
  }

  /**
   * The birth-year range's fields, as typed; set again from the address whenever it changes. A range is the one
   * `born` pick, so a new range takes the previous range's place.
   */
  let bornFrom = $state('');
  let bornTo = $state('');
  $effect(() => {
    const range = bornRangeOf(traits);
    bornFrom = range?.from?.toString() ?? '';
    bornTo = range?.to?.toString() ?? '';
  });
  function chooseYears() {
    const latest = new Date().getFullYear() + 1;
    const year = (text: string) => (text.trim() ? Number(text.trim()) : undefined);
    const [from, to] = [year(bornFrom), year(bornTo)];
    if (
      [from, to].some(
        (y) => y !== undefined && !(Number.isInteger(y) && y >= FIRST_BIRTH_YEAR && y <= latest),
      )
    ) {
      status = `Born: a year from ${FIRST_BIRTH_YEAR} to ${latest}.`;
      return;
    }
    if (from !== undefined && to !== undefined && from > to) {
      status = `Born: ${from} is after ${to}.`;
      return;
    }
    const id = bornRangeId(from, to);
    const born = traits.filter((x) => traitItem(x)?.kind === 'born');
    // Emptied fields take out a range, and leave a decade be.
    if (!id && !bornRangeOf(traits)) return;
    const next = [...traits.filter((x) => !born.includes(x)), ...(id ? [id] : [])];
    if (next.join(',') === traits.join(',')) return;
    const removed = id ? born.filter((x) => x !== id) : [];
    status = removed.length ? `${pendingTraitChip(id!)?.label} replaced ${names(removed)}.` : '';
    go({ traits: next });
  }

  function chooseType(to: MediaType | null) {
    const next: ExploreType = to ?? 'all';
    const { set, dropped } = remapSet(chips, type, next, titleChips(next));
    status = dropped.length ? `${names(dropped)}: none in that type.` : '';
    go({ type: to ?? undefined, chips: set });
  }

  function clearAll() {
    status = '';
    go({ chips: [], traits: [] });
  }

  /**
   * What the typed text finds, beside the selection, asked on every letter, the last ask dropped when the next
   * begins: nationalities and occupations by
   * name, past the rail's strongest few, and the people credited there by that name. Under All, where atlas may have
   * no `all` route for names, each type's answers together.
   */
  let found = $state.raw<Chip[]>([]);
  let byName = $state.raw<FilterValue[]>([]);
  let finding = $state(false);
  $effect(() => {
    const q = query.trim();
    const [here, t] = [atlas, type];
    const [items, picks] = [titleItems(chips, t), traitItems(traits)];
    found = [];
    byName = [];
    finding = false;
    if (!here || q.length < 2) return;
    finding = true;
    const ask = new AbortController();
    const options = { signal: ask.signal };
    const timer = setTimeout(async () => {
      const kinds = ['citizenship', 'occupation'];
      const names = async () => {
        const answer = await contentFilterValues(content, t, 'person', q, items, options.signal);
        if (answer || t !== 'all') return answer ?? [];
        const sides = await Promise.all(
          (['movie', 'tv'] as const).map((side) =>
            contentFilterValues(
              content,
              side,
              'person',
              q,
              titleItems(chips, side),
              options.signal,
            ),
          ),
        );
        return mergeFilterValues(sides);
      };
      const [answers, people] = await Promise.all([
        Promise.all(
          kinds.map((kind) =>
            contentTraitValues(content, t, kind, q, items, picks, options.signal),
          ),
        ),
        names(),
      ]);
      if (ask.signal.aborted) return;
      found = kinds.flatMap((kind, at) =>
        (answers[at] ?? []).flatMap(
          (value) => traitChip(kind, value.id, { [value.id]: value.name }) ?? [],
        ),
      );
      byName = people;
      finding = false;
    });
    return () => {
      clearTimeout(timer);
      ask.abort();
    };
  });
  const matches = $derived(cards(byName));
  /** The Browse row: what the text names, not yet picked and able to stand beside the picks. */
  const suggested = $derived(
    typing
      ? peopleSuggestions(
          query,
          listed,
          found,
          (id) => ![...traits, ...chips].includes(id) && !hidden(id),
        )
      : [],
  );
  /** A suggestion picked, followed: it joins the picks, and the text it was found by goes. */
  function pickFound(chip: Chip) {
    named = { ...named, [chip.id]: chip };
    status = picking(chip.id, '').note;
  }
</script>

<section
  class="people"
  aria-label="People"
  aria-busy={total === null && !done && !atlasUnreachable}
>
  <ExploreTabs
    current="people"
    explore={searchHref('', exploreFromPeople(view))}
    people={peopleHref({ type: view.type, chips, traits, order: view.order })}
  />
  {#if !atlas && atlasReady}
    <!-- Discovery settled on no catalog service: this Den doesn't have one, so there is nothing to retry. -->
    <p class="note">People needs a catalog service, and this Den doesn’t have one set up.</p>
  {:else if !atlas && atlasUnreachable}
    <ServerUnreachable {onretry} />
  {:else if !atlas}
    <Loading label="Loading" />
  {:else}
    <div class="explore">
      <div class="rail">
        <TypeFilter
          value={view.type ?? null}
          onchange={chooseType}
          label="People in movies, series or both"
        />
        <!-- Taken on Enter, or once focus leaves both fields: moving from one to the other is not a pick. -->
        <div
          class="years"
          role="group"
          aria-label="Born between"
          onfocusout={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) chooseYears();
          }}
        >
          <input
            class="find"
            type="text"
            inputmode="numeric"
            maxlength="4"
            autocomplete="off"
            placeholder="Born from"
            aria-label="Born from (year)"
            bind:value={bornFrom}
            onkeydown={(event) => event.key === 'Enter' && chooseYears()}
          />
          <span aria-hidden="true">–</span>
          <input
            class="find"
            type="text"
            inputmode="numeric"
            maxlength="4"
            autocomplete="off"
            placeholder="to"
            aria-label="Born to (year)"
            bind:value={bornTo}
            onkeydown={(event) => event.key === 'Enter' && chooseYears()}
          />
        </div>
        <ExploreChips
          chips={listed}
          selected={[...traits, ...chips]}
          {hidden}
          sections={SECTIONS}
          strip={['role', 'gender']}
          limits={{
            gender: 3,
            citizenship: 5,
            occupation: 5,
            company: 5,
            network: 5,
            subject: 5,
            place: 5,
            format: 5,
          }}
          href={(id) => picking(id).href}
          onchange={(id) => (status = picking(id).note)}
        />
      </div>
      <div class="feed">
        {#if !typing}
          <div class="bar">
            <p class="total">
              {total === null
                ? ''
                : `${total.toLocaleString()} ${total === 1 ? 'person' : 'people'}`}
            </p>
            <Select
              label="Sort people"
              value={order}
              options={ORDERS}
              onchange={(value) => go({ order: value === 'prominence' ? undefined : value })}
            />
          </div>
        {/if}
        <Picks picks={picked} onremove={(id) => pick(id)} onclear={clearAll} />
        <p class="status" role="status">{i18n.phrase(status)}</p>
        {#if typing}
          <!-- Picking one turns the text into it, as on Explore: the text goes, the pick stays. -->
          <FacetSuggestions
            chips={suggested}
            {query}
            href={(chip) => picking(chip.id, '').href}
            onpick={pickFound}
          />
          {#if matches.length}
            <section aria-label="People by that name">
              <SearchResults hits={matches} onpersonvisible={loadPhoto} />
            </section>
          {:else if finding}
            <Loading label="Searching" />
          {:else}
            <p class="note" role="status">No one by that name.</p>
          {/if}
        {:else if hits.length}
          <SearchResults {hits} onend={() => void more()} onpersonvisible={loadPhoto} />
        {:else if failed}
          <p class="note" role="status">Couldn’t load people right now. Try again in a moment.</p>
        {:else if done}
          <p class="note" role="status">No one matches these picks. Take one out above.</p>
        {:else}
          <Loading label="Loading people" />
        {/if}
      </div>
    </div>
  {/if}
</section>

<style>
  .note,
  .total {
    color: var(--muted);
  }

  .status {
    margin: 0;
    color: var(--muted);
    font-size: 14px;
  }

  .status:not(:empty) {
    margin-bottom: 12px;
  }

  .bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin: 0 0 8px;
  }

  .total {
    margin: 0;
    font-size: 14px;
  }

  /* A phone and a tablet: the type, the birth years and one line of chips over the grid. */
  .rail {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 8px;
    margin: 0 0 12px;
  }

  .find {
    align-self: stretch;
    min-height: 36px;
    padding: 0 12px;
    border: 1px solid var(--line);
    border-radius: 999px;
    background: var(--card);
    color: var(--fg);
    font: inherit;
    font-size: 16px;
  }

  .find:focus-visible {
    outline: var(--ring-width) solid var(--focus-ring);
    outline-offset: -2px;
  }

  /* The birth-year range: two find fields side by side. */
  .years {
    display: flex;
    align-items: center;
    gap: 6px;
    align-self: stretch;
    color: var(--muted);
  }

  .years .find {
    flex: 1;
    min-width: 0;
  }

  /* A wide screen: the rail down the side, as Explore's is, with the grid beside it. */
  @media (width >= 1100px) {
    .explore {
      display: grid;
      grid-template-columns: 220px minmax(0, 1fr);
      gap: 32px;
      align-items: start;
    }

    .rail {
      position: sticky;
      top: var(--bar-space);
      gap: 18px;
      max-height: calc(100vh - var(--bar-space) - 16px);
      margin: 0;
      padding: 0 4px 16px 0;
      overflow-y: auto;
      overscroll-behavior: contain;
      scrollbar-width: thin;
    }

    .find {
      font-size: 14px;
    }
  }
</style>
