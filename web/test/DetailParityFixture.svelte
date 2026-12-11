<script lang="ts">
  import { onMount } from 'svelte';
  import Router from '../src/Router.svelte';
  import Detail from '../src/components/Detail.svelte';
  import Person from '../src/components/Person.svelte';
  import type { EpisodeRow, TitleRow } from '../src/lib/wire';
  import type { Title } from '../src/lib/library';
  import type { TitleSeason } from '../src/lib/route';
  import '../src/app.css';
  import { testLog } from '../src/lib/downloadTestLog';
  import { HearthJobsStore } from '../src/lib/hearthJobs.svelte';
  import { fetchSourceList } from '../src/lib/titleSources';
  import { setToastContext } from '../src/lib/toast';
  import { fixtureLibraryService } from './libraryService';
  import { fixtureContentServiceContext } from './contentService';
  import { i18n } from '../src/lib/i18n.svelte';
  import { LocalizedContent } from '../src/lib/localizedContent';
  import { installKeyboardNavigation } from '../src/lib/keyboardNavigation';

  onMount(installKeyboardNavigation);

  const scout = { install: 'http://scout.internal/config', base: '/scout/config' };
  const routes = { scout: [{ url: 'http://scout.internal' }] };
  const rawContent = fixtureContentServiceContext({
    tmdb: 'fixture-key',
    omdb: 'fixture-omdb',
    atlas: '/atlas',
  });
  const content = new LocalizedContent(rawContent, () => i18n.language);
  // A download is a service command over a library held in memory; the component never sees its rows.
  const library = fixtureLibraryService({
    log: testLog().log,
    // The parity spec changes Scout's answer between opening Sources and using the episode's direct Download action.
    // `?cached-sources` keeps production's plain ask, so the Worker's short-lived source snapshot is in play.
    refreshDownloadSources: !new URLSearchParams(location.search).has('cached-sources'),
    effects: {
      resolve: async (title, fresh, early, signal) =>
        title.imdbId
          ? {
              ...(await fetchSourceList(
                scout,
                title.imdbId,
                routes,
                title.season,
                title.episode,
                signal,
                fetch,
                fresh,
                early,
                false,
                // As `SourceLookupRuntime` asks: in source-presentation-v1 terms, for readiness and actions.
                navigator.language || 'en',
              )),
              imdb: 'resolved' as const,
            }
          : { sources: null, imdb: 'missing' as const },
    },
  });
  const jobs = new URLSearchParams(location.search).has('jobs') ? new HearthJobsStore() : undefined;
  jobs?.configure('/den/config/jobs', () => ({
    interfaceLocale: 'en-US',
    profileId: 'owner',
    contentPolicy: { maximumAge: null, unknownRatings: 'allow', revision: 'p1' },
    kidApprovals: [],
  }));
  // What `Library.svelte` does with a toast: shows it. Detail's episode actions report through it.
  let toast = $state('');
  let toastAction = $state<{ label: string; run: () => void }>();
  setToastContext((message, action) => {
    toast = message;
    toastAction = action;
  });
  const noop = () => {};
  // The season the address names, as `App.svelte` hands it down.
  let address = $state.raw<TitleSeason>();
  const at = [100, 0, 'test'] as const;
  const stamped = <T,>(value: T) => ({ value, at });
  let row = $state<TitleRow>({
    kind: 'rec',
    schema: 2,
    title: { type: 'tv', id: 9 },
    status: stamped('inProgress'),
    resume: { value: 0, at, viewing: 1 },
    reaction: stamped(null),
    deleted: stamped(false),
    dismissed: stamped(false),
    episodesReset: null,
    addedAt: 1,
    watchedAt: null,
  });
  let episodes = $state(
    new Map<string, EpisodeRow>([
      [
        '1:1',
        {
          kind: 'ep',
          schema: 2,
          title: { type: 'tv', id: 9 },
          season: 1,
          episode: 1,
          progress: { value: 0.4, at, viewing: 1 },
        },
      ],
    ]),
  );
  function play(t: Title, s?: number, e?: number, filename?: string) {
    document.dispatchEvent(
      new CustomEvent('fixture:play', { detail: { id: t.id, season: s, episode: e, filename } }),
    );
  }
  function seen(t: Title, s: number, e: number, value: boolean) {
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- Match production immutable snapshot updates through state assignment.
    episodes = new Map(episodes).set(`${s}:${e}`, {
      kind: 'ep',
      schema: 2,
      title: t,
      season: s,
      episode: e,
      progress: { value: value ? 1 : 0, at: [200, 0, 'test'], viewing: 1 },
    });
  }
  function seenSeason(t: Title, s: number, numbers: number[], value: boolean) {
    for (const number of numbers) seen(t, s, number, value);
  }
  const noDirectPlayback = new URLSearchParams(location.search).has('no-play');
</script>

<main style="padding:var(--bar-space) var(--gutter);max-width:1400px;margin:0 auto;overflow-x:clip">
  <Router
    onchange={(route) => {
      if (route.page === 'title') address = route;
    }}
  >
    {#snippet children(route, active)}
      {#if route.page === 'person'}<Person id={route.id} {content} {active} />
      {:else if route.page === 'title'}
        <Detail
          ref={{ type: route.type, id: route.id }}
          {address}
          playRequest={route.play ? route : undefined}
          trailerRequested={route.trailer === true}
          {active}
          {content}
          atlas="/atlas"
          region="FI"
          {scout}
          {routes}
          {row}
          {episodes}
          continued={{ episode: { season: 1, episode: 1 }, fraction: 0.4 }}
          busy={false}
          failure={null}
          notice={null}
          onwatchlist={noop}
          onseen={noop}
          onreact={(title, value) => (row = { ...row, reaction: stamped(value) })}
          onplay={noDirectPlayback
            ? undefined
            : (_tv: string, t: Title, s?: number, e?: number) => play(t, s, e)}
          tvs={[{ id: 'aaaa000000000001', name: 'Living room', play: 'A'.repeat(43) }]}
          onplayhere={noDirectPlayback ? undefined : play}
          onepisode={seen}
          onseason={seenSeason}
          model={library.model}
          {jobs}
        />
      {/if}
    {/snippet}
  </Router>
  {#if toast}<div class="fixture-toast" role="status">
      <span>{toast}</span>{#if toastAction}<button type="button" onclick={toastAction.run}>
          {toastAction.label}
        </button>{/if}
    </div>{/if}
</main>
