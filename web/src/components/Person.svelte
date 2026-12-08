<script lang="ts">
  import { i18n } from '../lib/i18n.svelte';
  import Loading from './Loading.svelte';
  import Button from './Button.svelte';
  import PosterCard from './PosterCard.svelte';
  import TypeFilter from './TypeFilter.svelte';
  import { titleHref } from '../lib/route';
  import {
    filmographyMediaTypes,
    groupFilmographyByRole,
    type FilmCredit,
    type PersonDetail,
  } from '../lib/detail';
  import type { ContentServiceClientPort } from '../lib/contentServiceClient';
  import type { MediaType, Title } from '../lib/library';
  import { named } from '../lib/pageTitle';
  import { nameTab } from '../lib/tabName.svelte';

  let {
    id,
    content,
    active = true,
    following = false,
    onfollow,
  }: {
    id: number;
    content: ContentServiceClientPort;
    active?: boolean;
    shown?: (title: Title) => boolean;
    /** Whether the profile follows this person (den-spec follows-v1); no Follow without `onfollow`. */
    following?: boolean;
    onfollow?: (on: boolean) => void | Promise<unknown>;
  } = $props();
  /** A Follow press, shown until its save ends. */
  let followPressed = $state<boolean | null>(null);
  const followed = $derived(followPressed ?? following);
  async function toggleFollow() {
    if (!onfollow || followPressed !== null) return;
    followPressed = !followed;
    try {
      await onfollow(followPressed);
    } finally {
      followPressed = null;
    }
  }
  const panel = $props.id();
  let person = $state<PersonDetail | null | undefined>();
  // The page names itself once it knows whose it is; until then the address is all anything has to go on.
  nameTab(() => (active && person?.name ? named(person.name) : null));
  let films = $state<FilmCredit[] | null | undefined>();
  let expanded = $state(false);
  let mediaType = $state<MediaType | null>(null);
  let counts = $state.raw<Record<string, number>>({});
  let personRetry = $state(0),
    filmsRetry = $state(0);
  $effect(() => {
    void id;
    expanded = false;
    mediaType = null;
    counts = {};
  });
  $effect(() => {
    const current = id;
    void personRetry;
    const ask = new AbortController();
    person = undefined;
    void content
      .query({ kind: 'person', id: current }, ask.signal)
      .then((answer) => {
        if (!ask.signal.aborted)
          person = answer.person.state === 'ready' ? answer.person.value : null;
      })
      .catch(() => {
        if (!ask.signal.aborted) person = null;
      });
    return () => ask.abort();
  });
  $effect(() => {
    const current = id;
    void filmsRetry;
    const ask = new AbortController();
    films = undefined;
    void content
      .query({ kind: 'person.filmography', id: current }, ask.signal)
      .then((answer) => {
        if (!ask.signal.aborted)
          films = answer.credits.state === 'ready' ? answer.credits.value : null;
      })
      .catch(() => {
        if (!ask.signal.aborted) films = null;
      });
    return () => ask.abort();
  });

  // Explicit person pages include their full career, just as on TV; discovery hide rules must not erase credits.
  const safeCredits = $derived((films ?? []).filter((credit) => !credit.title.adult));
  const mediaTypes = $derived(filmographyMediaTypes(safeCredits));
  const groups = $derived(
    groupFilmographyByRole(safeCredits, person?.knownFor)
      .map((group) => ({
        ...group,
        films: group.films.filter(
          (credit) => mediaType === null || credit.title.type === mediaType,
        ),
      }))
      .filter((group) => group.films.length > 0),
  );
  function more(group: string) {
    counts = { ...counts, [group]: (counts[group] ?? 20) + 20 };
  }
  function reachEnd(node: HTMLElement, params: { group: string; total: number; active: boolean }) {
    let current = params;
    const observer = new IntersectionObserver(
      (entries) => {
        if (
          current.active &&
          entries.some((entry) => entry.isIntersecting) &&
          (counts[current.group] ?? 20) < current.total
        ) {
          more(current.group);
        }
      },
      { rootMargin: '200px' },
    );
    observer.observe(node);
    return {
      update(next: typeof params) {
        current = next;
      },
      destroy() {
        observer.disconnect();
      },
    };
  }
</script>

{#if person === undefined}
  <Loading label="Loading person" page />
{:else if person === null}
  <p class="note">Couldn’t load this person from TMDB.</p>
  <button class="more" onclick={() => personRetry++}>Try again</button>
{:else}
  <header class="head">
    <span class="portrait">
      {#if person.profilePath}<img
          src="https://image.tmdb.org/t/p/h632{person.profilePath}"
          alt=""
          width="260"
          height="390"
        />{/if}
    </span>
    <div class="identity">
      <h1>{person.name}</h1>
      {#if person.knownFor}<p class="known">{person.knownFor}</p>{/if}
      {#if onfollow}
        <Button
          variant="stateful"
          class={followed ? 'follow on' : 'follow'}
          icon="bell"
          iconFilled={followed}
          label="Follow"
          pressed={followed}
          busy={followPressed !== null}
          saving={followPressed !== null}
          onclick={() => void toggleFollow()}
        />
      {/if}
      {#if person.biography}
        <p class="bio" class:expanded>{person.biography}</p>
        {#if person.biography.length > 400}
          <Button
            variant="secondary"
            size="compact"
            class="bio-more"
            label={expanded ? 'Less' : 'More'}
            aria-expanded={expanded}
            onclick={() => (expanded = !expanded)}
          />
        {/if}
      {/if}
    </div>
  </header>
  <section aria-label="Filmography">
    <div class="heading">
      <h2>Filmography</h2>
      {#if mediaTypes.length > 1}
        <TypeFilter
          value={mediaType}
          onchange={(value) => {
            mediaType = value;
            counts = {};
          }}
          label="Show in Filmography"
        />
      {/if}
    </div>
    <div id={panel}>
      {#if films === undefined}<Loading label="Loading filmography" />
      {:else if films === null}<p class="note">Couldn’t load the filmography.</p>
        <button class="more" onclick={() => filmsRetry++}>Try again</button>
      {:else if !groups.length}<p class="note">No credits available yet.</p>
      {:else}
        {#each groups as group (group.id)}
          <section class="role" aria-labelledby={`${panel}-${group.id}`}>
            <h3 id={`${panel}-${group.id}`}>{i18n.phrase(group.label)}</h3>
            <div class="films" data-spatial-grid>
              {#each group.films.slice(0, counts[group.id] ?? 20) as c (`${c.title.type}:${c.title.id}`)}
                <!-- No ⋯ here: this grid sits behind the swipe-back/forward preview (`actor-history.spec.mjs`),
                     which freezes a pixel snapshot of it and later diffs that against the live DOM: the menu's own
                     corner button made the two disagree by a few stray pixels (focus/hover state the clone doesn't
                     carry the same way), without changing either page's actual content. -->
                <PosterCard title={c.title} href={titleHref(c.title)} menu={false} />
              {/each}
            </div>
            {#if (counts[group.id] ?? 20) < group.films.length}
              <button
                class="more load-more"
                use:reachEnd={{ group: group.id, total: group.films.length, active }}
                onclick={() => more(group.id)}
              >
                Show more ({group.films.length - (counts[group.id] ?? 20)})
              </button>
            {/if}
          </section>
        {/each}
      {/if}
    </div>
  </section>
{/if}

<style>
  .head {
    display: flex;
    gap: 40px;
    align-items: start;
    margin: 24px 0 40px;
  }

  .portrait {
    display: block;
    flex: 0 0 auto;
    width: clamp(180px, 22vw, 260px);
    aspect-ratio: 2/3;
    overflow: hidden;
    border-radius: 16px;
    background: var(--card);
    box-shadow: 0 12px 32px #0005;
  }

  img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
  }

  .identity {
    min-width: 0;
  }

  h1 {
    margin: 0;
    font-size: var(--person-title-size, clamp(28px, 3.4vw, 44px));
    line-height: 1.12;
  }

  .known {
    margin: 16px 0 0;
    color: var(--muted);
    font-weight: 600;
  }

  .bio {
    display: -webkit-box;
    max-width: 900px;
    margin: 20px 0 0;
    overflow: hidden;
    white-space: pre-line;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 6;
    line-clamp: 6;
    line-height: 1.55;
  }

  .bio.expanded {
    display: block;
  }

  :global(.bio-more) {
    margin-top: 10px;
  }

  .identity :global(.follow) {
    margin-top: 16px;
  }

  .more {
    min-height: 44px;
    padding: 8px 0;
    border: 0;
    background: none;
    color: var(--accent);
    cursor: pointer;
  }

  .more:focus-visible {
    outline: var(--ring-width) solid var(--focus-ring);
    outline-offset: 3px;
  }

  h2 {
    margin: 0;
    font-size: 24px;
  }

  .heading {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px 16px;
    margin-bottom: 20px;
  }

  .role + .role {
    margin-top: 36px;
  }

  h3 {
    margin: 0 0 12px;
    color: var(--muted);
    font-size: 17px;
  }

  .films {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(170px, 1fr));
    gap: 28px 24px;

    --card-w: 100%;
  }

  .load-more {
    display: block;
    margin: 24px auto;
  }

  .note {
    color: var(--muted);
  }

  @media (width <= 759px) {
    .head {
      gap: 20px;
      margin: 12px 0 32px;
    }

    .portrait {
      width: clamp(96px, 26vw, 160px);
      border-radius: 12px;
    }

    .known {
      margin-top: 8px;
    }

    .bio {
      margin-top: 12px;
    }

    .films {
      grid-template-columns: repeat(auto-fill, minmax(125px, 1fr));
      gap: 24px 16px;
    }
  }
</style>
