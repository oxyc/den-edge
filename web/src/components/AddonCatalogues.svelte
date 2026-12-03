<script lang="ts">
  import {
    addonContentHref,
    contentIdentityKey,
    type AddonCatalog,
    type AddonReadClient,
    type CatalogItem,
    type ReadAddon,
  } from '../lib/addonContent';

  let { client }: { client: AddonReadClient } = $props();

  type Shelf = {
    key: string;
    addon: ReadAddon;
    catalog: AddonCatalog;
    arguments: Record<string, string | string[]>;
    items: CatalogItem[];
    loading: boolean;
    error?: string;
  };

  let shelves = $state<Shelf[]>([]);
  let addons = $state<ReadAddon[]>([]);
  let unavailable = $state(false);

  const supportsPagination = (catalog: AddonCatalog) =>
    catalog.extras.some((extra) => extra.name === 'skip');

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
          addon.catalogs.map((catalog) => ({
            key: `${addon.authority}:${catalog.type}:${catalog.id}`,
            addon,
            catalog,
            arguments: initialArguments(catalog),
            items: [],
            loading: true,
          })),
        );
        await Promise.all(
          shelves.map(async (shelf) => {
            try {
              const items = await here.catalog(
                shelf.addon.authority,
                shelf.catalog,
                shelf.arguments,
                request.signal,
              );
              if (!request.signal.aborted)
                shelves = shelves.map((candidate) =>
                  candidate.key === shelf.key ? { ...candidate, items, loading: false } : candidate,
                );
            } catch {
              if (!request.signal.aborted)
                shelves = shelves.map((candidate) =>
                  candidate.key === shelf.key
                    ? { ...candidate, loading: false, error: 'This catalog is unavailable.' }
                    : candidate,
                );
            }
          }),
        );
      } catch {
        if (!request.signal.aborted) unavailable = true;
      }
    })();
    return () => request.abort();
  });

  async function reload(shelf: Shelf, form: HTMLFormElement) {
    const data = new FormData(form);
    const arguments_: Record<string, string | string[]> = {};
    for (const extra of shelf.catalog.extras) {
      if (extra.name === 'skip') continue;
      const values = data
        .getAll(extra.name)
        .filter((value): value is string => typeof value === 'string' && value.length > 0)
        .slice(0, extra.maximumSelections ?? 1);
      if (values.length) arguments_[extra.name] = values.length === 1 ? values[0]! : values;
    }
    shelves = shelves.map((candidate) =>
      candidate.key === shelf.key
        ? { ...candidate, arguments: arguments_, loading: true, error: undefined }
        : candidate,
    );
    try {
      const items = await client.catalog(shelf.addon.authority, shelf.catalog, arguments_);
      shelves = shelves.map((candidate) =>
        candidate.key === shelf.key
          ? { ...candidate, arguments: arguments_, items, loading: false }
          : candidate,
      );
    } catch {
      shelves = shelves.map((candidate) =>
        candidate.key === shelf.key
          ? { ...candidate, loading: false, error: 'This catalog is unavailable.' }
          : candidate,
      );
    }
  }

  async function more(shelf: Shelf) {
    if (!supportsPagination(shelf.catalog)) return;
    const arguments_ = { ...shelf.arguments, skip: String(shelf.items.length) };
    shelves = shelves.map((candidate) =>
      candidate.key === shelf.key ? { ...candidate, loading: true, error: undefined } : candidate,
    );
    try {
      const items = await client.catalog(shelf.addon.authority, shelf.catalog, arguments_);
      shelves = shelves.map((candidate) =>
        candidate.key === shelf.key
          ? { ...candidate, items: [...candidate.items, ...items], loading: false }
          : candidate,
      );
    } catch {
      shelves = shelves.map((candidate) =>
        candidate.key === shelf.key
          ? { ...candidate, loading: false, error: 'The next page is unavailable.' }
          : candidate,
      );
    }
  }
</script>

{#if unavailable}
  <section class="addon-unavailable" aria-label="Addon catalogs">
    <h2>Addon catalogs</h2>
    <p>Configured addon catalogs are unavailable.</p>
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
        {unsupported.map((resource) => resource.name).join(', ')}
        {unsupported.length === 1 ? ' is' : ' are'} advertised by this addon but not supported here.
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
                  {#each extra.choices as choice (choice)}<option value={choice}>{choice}</option
                    >{/each}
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
    {#if shelf.items.length}
      <div class="addon-row">
        {#each shelf.items as item (contentIdentityKey(item.identity))}
          <a class="addon-card" href={addonContentHref(item.identity)} aria-label={item.name}>
            {#if item.artwork?.poster}
              <img src={item.artwork.poster} alt="" loading="lazy" />
            {:else}
              <span class="poster-placeholder" aria-hidden="true"></span>
            {/if}
            <strong>{item.name}</strong>
            {#if item.facts?.releaseInfo}<small>{String(item.facts.releaseInfo)}</small>{/if}
          </a>
        {/each}
      </div>
      {#if supportsPagination(shelf.catalog)}
        <button
          class="more"
          type="button"
          disabled={shelf.loading}
          onclick={() => void more(shelf)}
        >
          {shelf.loading ? 'Loading…' : 'More'}
        </button>
      {/if}
    {:else if shelf.loading}
      <p class="status">Loading {shelf.catalog.name}…</p>
    {:else if !shelf.error}
      <p class="status">No titles in this catalog.</p>
    {/if}
    {#if shelf.error}<p class="status" role="alert">{shelf.error}</p>{/if}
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
  .visually-hidden {
    clip: rect(0 0 0 0);
    clip-path: inset(50%);
    height: 1px;
    overflow: hidden;
    position: absolute;
    white-space: nowrap;
    width: 1px;
  }
</style>
