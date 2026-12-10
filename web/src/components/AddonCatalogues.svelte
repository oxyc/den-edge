<script lang="ts">
  import {
    addonCatalogPages,
    contentIdentityKey,
    noteOpenedCatalogItem,
    type AddonCatalog,
    type AddonReadClient,
    type CatalogItem,
    type ReadAddon,
  } from '../lib/addonContent';
  import { Pager } from '../lib/pager.svelte';
  import { addonItemHref } from '../lib/route';

  let { client }: { client: AddonReadClient } = $props();

  type Shelf = {
    key: string;
    addon: ReadAddon;
    catalog: AddonCatalog;
    arguments: Record<string, string | string[]>;
    pager: Pager<CatalogItem>;
  };

  let shelves = $state.raw<Shelf[]>([]);
  let addons = $state<ReadAddon[]>([]);
  let unavailable = $state(false);

  /** `addonCatalogPages` returns only titles the shelf does not hold yet. */
  const concat = (held: readonly CatalogItem[], next: readonly CatalogItem[]) => [...held, ...next];

  function shelf(
    here: AddonReadClient,
    addon: ReadAddon,
    catalog: AddonCatalog,
    arguments_: Record<string, string | string[]>,
  ): Shelf {
    const pager = new Pager<CatalogItem>(
      addonCatalogPages(here, addon.authority, catalog, arguments_),
      () => true,
      concat,
    );
    void pager.more();
    return {
      key: `${addon.authority}:${catalog.type}:${catalog.id}`,
      addon,
      catalog,
      arguments: arguments_,
      pager,
    };
  }

  /** The next page is asked for two row-widths before the shelf's end, as a browse row does (`BrowseRow`). */
  function loadsAtEnd(end: HTMLElement, pager: Pager<CatalogItem>) {
    $effect(() => {
      void pager.titles.length;
      const scroller = end.parentElement;
      if (!scroller) return;
      const tail = new IntersectionObserver(
        (entries) => {
          if (pager.page > 0 && entries.some((entry) => entry.isIntersecting)) void pager.more();
        },
        { root: scroller, rootMargin: '0px 200%' },
      );
      tail.observe(end);
      return () => tail.disconnect();
    });
  }

  const initialArguments = (catalog: AddonCatalog): Record<string, string | string[]> =>
    Object.fromEntries(
      catalog.extras.flatMap((extra) =>
        extra.name !== 'skip' && extra.required && extra.choices?.[0]
          ? [[extra.name, extra.choices[0]]]
          : [],
      ),
    );

  $effect(() => {
    const here = client;
    const request = new AbortController();
    unavailable = false;
    addons = [];
    shelves = [];
    void (async () => {
      try {
        addons = await here.addons(request.signal);
        if (request.signal.aborted) return;
        shelves = addons.flatMap((addon) =>
          addon.catalogs.map((catalog) => shelf(here, addon, catalog, initialArguments(catalog))),
        );
      } catch {
        if (!request.signal.aborted) unavailable = true;
      }
    })();
    return () => {
      request.abort();
      for (const held of shelves) held.pager.dispose();
    };
  });

  function reload(current: Shelf, form: HTMLFormElement) {
    const data = new FormData(form);
    const arguments_: Record<string, string | string[]> = {};
    for (const extra of current.catalog.extras) {
      if (extra.name === 'skip') continue;
      const values = data
        .getAll(extra.name)
        .filter((value): value is string => typeof value === 'string' && value.length > 0)
        .slice(0, extra.maximumSelections ?? 1);
      if (values.length) arguments_[extra.name] = values.length === 1 ? values[0]! : values;
    }
    current.pager.dispose();
    const next = shelf(client, current.addon, current.catalog, arguments_);
    shelves = shelves.map((candidate) => (candidate.key === current.key ? next : candidate));
  }
</script>

{#if unavailable}
  <section class="addon-unavailable" aria-label="Addon catalogs">
    <h2>Addon catalogs</h2>
    <p>Service unavailable</p>
  </section>
{/if}

{#each addons as addon (addon.authority)}
  {@const unsupported = addon.resources.filter(
    (resource) => resource.support !== 'tested' && resource.support !== 'executable',
  )}
  {#if unsupported.length}
    <aside class="resource-notice" aria-label={`${addon.name} unsupported resources`}>
      <strong>{addon.name}</strong>
      <span>
        {unsupported.map((resource) => resource.name).join(', ')}: <span>Unavailable</span>
      </span>
    </aside>
  {/if}
{/each}

{#each shelves as shelf (shelf.key)}
  <section class="addon-shelf" aria-labelledby={`addon-heading-${shelf.key}`} data-addon-catalog>
    <header>
      <div>
        <h2 id={`addon-heading-${shelf.key}`}>{shelf.catalog.name}</h2>
        <p>{shelf.addon.name}</p>
      </div>
      {#if shelf.catalog.extras.some((extra) => extra.name !== 'skip')}
        <form
          aria-label={`Filter ${shelf.catalog.name}`}
          onsubmit={(event) => {
            event.preventDefault();
            void reload(shelf, event.currentTarget);
          }}
        >
          {#each shelf.catalog.extras.filter((extra) => extra.name !== 'skip') as extra (extra.name)}
            {#if extra.name === 'search'}
              <label>
                <span class="visually-hidden">Search</span>
                <input name={extra.name} type="search" placeholder="Search" />
              </label>
            {:else if extra.choices?.length}
              <label>
                <span>{extra.name}</span>
                <select
                  name={extra.name}
                  required={extra.required}
                  multiple={(extra.maximumSelections ?? 1) > 1}
                >
                  {#if !extra.required}<option value="">All</option>{/if}
                  {#each extra.choices as choice (choice)}<option value={choice}>
                      {choice}
                    </option>{/each}
                </select>
              </label>
            {:else if extra.required}
              <label>
                <span>{extra.name}</span>
                <input name={extra.name} required />
              </label>
            {/if}
          {/each}
          <button type="submit">Apply</button>
        </form>
      {/if}
    </header>
    {#if shelf.pager.titles.length}
      <div class="addon-row">
        {#each shelf.pager.titles as item (contentIdentityKey(item.identity))}
          <a
            class="addon-card"
            href={addonItemHref(shelf.addon, item)}
            aria-label={item.name}
            onclick={() => noteOpenedCatalogItem(item)}
          >
            {#if item.artwork?.poster}
              <img src={item.artwork.poster} alt="" loading="lazy" />
            {:else}
              <span class="poster-placeholder" aria-hidden="true"></span>
            {/if}
            <strong>{item.name}</strong>
            {#if item.facts?.releaseInfo}<small>{String(item.facts.releaseInfo)}</small>{/if}
          </a>
        {/each}
        {#if shelf.pager.failed}
          <!-- A page that didn't load says so where the shelf stopped, rather than the shelf simply ending. -->
          <button class="more" type="button" onclick={() => void shelf.pager.retry()}>
            Try again
          </button>
        {/if}
        <span class="end" aria-hidden="true" use:loadsAtEnd={shelf.pager}></span>
      </div>
      {#if shelf.pager.failed}
        <p class="status" role="alert">The next page is unavailable.</p>
      {/if}
    {:else if !shelf.pager.done}
      <p class="status">Loading {shelf.catalog.name}…</p>
    {:else if shelf.pager.failed}
      <p class="status" role="alert">This catalog is unavailable.</p>
      <button class="more" type="button" onclick={() => void shelf.pager.retry()}>Try again</button>
    {:else}
      <p class="status">No titles in this catalog.</p>
    {/if}
  </section>
{/each}

<style>
  .addon-shelf,
  .addon-unavailable,
  .resource-notice {
    margin: 2rem 0;
    padding-inline: var(--page-padding, 4vw);
  }

  .resource-notice {
    background: #242424;
    display: flex;
    gap: 0.5rem;
    padding-block: 0.75rem;
  }

  header {
    align-items: end;
    display: flex;
    gap: 1rem;
    justify-content: space-between;
  }

  h2,
  p {
    margin: 0;
  }

  header p,
  small,
  .status,
  .addon-unavailable p {
    color: var(--text-muted, #aaa);
  }

  form {
    align-items: end;
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }

  label {
    display: grid;
    font-size: 0.75rem;
    gap: 0.2rem;
  }

  input,
  select,
  button {
    background: #252525;
    border: 1px solid #666;
    border-radius: 0.35rem;
    color: inherit;
    min-height: 2.35rem;
    padding: 0.45rem 0.75rem;
  }

  .addon-row {
    display: grid;
    gap: 1rem;
    grid-auto-columns: clamp(8rem, 13vw, 12rem);
    grid-auto-flow: column;
    margin-top: 0.75rem;
    overflow-x: auto;
    padding: 0.25rem 0 0.75rem;
  }

  .addon-card {
    color: inherit;
    display: grid;
    gap: 0.35rem;
    text-decoration: none;
  }

  .addon-card img,
  .poster-placeholder {
    aspect-ratio: 2 / 3;
    background: #292929;
    border-radius: 0.45rem;
    object-fit: cover;
    width: 100%;
  }

  .addon-card:focus-visible img,
  .addon-card:focus-visible .poster-placeholder {
    outline: 0.2rem solid white;
    outline-offset: 0.2rem;
  }

  .more {
    margin-top: 0.5rem;
  }

  .addon-row .more {
    align-self: start;
    margin-top: 0;
  }

  .end {
    width: 1px;
  }

  .visually-hidden {
    clip-path: inset(50%);
    height: 1px;
    overflow: hidden;
    position: absolute;
    white-space: nowrap;
    width: 1px;
  }
</style>
