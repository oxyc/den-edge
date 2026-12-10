<script lang="ts">
  import {
    addonActivityTarget,
    makeActivityId,
    type AddonActivityService,
  } from '../lib/addonActivity';
  import { savedAddonContent, setAddonContentSaved } from '../lib/addonState';
  import {
    addonDenTitle,
    contentIdentityKey,
    addonContentHref,
    openedCatalogItem,
    type AddonMetadata,
    type AddonReadClient,
    type AddonVideo,
    type ContentIdentity,
    type SourceAnswer,
    type SubtitleTrack,
    validVideoIdentity,
  } from '../lib/addonContent';
  import type { Immutable, LibraryModel } from '../lib/libraryModel.svelte';
  import type { HearthJobsStore } from '../lib/hearthJobs.svelte';
  import type { MediaType } from '../lib/library';
  import type { SettingsView } from '../lib/libraryServiceProtocol';
  import { navigate } from '../lib/navigation';
  import { named } from '../lib/pageTitle';
  import { titleHref } from '../lib/route';
  import { nameTab } from '../lib/tabName.svelte';
  import AddonPlayer from './AddonPlayer.svelte';

  let {
    client,
    identity,
    requestedVideoId,
    playback,
    locale,
    stateScope,
    model,
    addonState,
    addonActivity = null,
    activityProfileId = null,
    jobs = null,
    active,
    resolveImdb,
  }: {
    client: AddonReadClient;
    identity: ContentIdentity;
    requestedVideoId?: string;
    playback?: string;
    locale: string;
    stateScope: string | null;
    model: LibraryModel | null;
    addonState?: Immutable<NonNullable<SettingsView['addonState']>>;
    addonActivity?: AddonActivityService | null;
    activityProfileId?: string | null;
    jobs?: HearthJobsStore | null;
    active: boolean;
    /** The TMDB id of the film or series an IMDb id names; null when there is none, or it can't be found now. */
    resolveImdb: (type: MediaType, imdbId: string, signal: AbortSignal) => Promise<number | null>;
  } = $props();

  let metadata = $state.raw<AddonMetadata>();
  let failure = $state<string>();
  let saved = $state(false);
  let player = $state.raw<{
    video: AddonVideo;
    answer: SourceAnswer;
    subtitles: SubtitleTrack[];
  }>();
  let opening = $state(false);
  let downloadingVideo = $state<string | null>(null);

  $effect(() => {
    if (!active || !jobs) return;
    return jobs.observe();
  });

  async function downloadVideo(video: AddonVideo) {
    if (!jobs || !jobs.canMutate || downloadingVideo) return;
    downloadingVideo = video.identity.id;
    failure = undefined;
    try {
      await jobs.startAddonVideo(video.identity, identity.type === 'movie' ? 'film' : 'episode');
    } catch {
      failure = 'Couldn’t start that download. Try again.';
    } finally {
      downloadingVideo = null;
    }
  }

  $effect(() => {
    const content = identity;
    saved = model
      ? (addonState?.saved[contentIdentityKey(content)]?.saved ?? false)
      : savedAddonContent(stateScope, content);
  });

  $effect(() => {
    const content = identity;
    metadata = undefined;
    failure = undefined;
    player = undefined;
    const request = new AbortController();
    void client.metadata(content, request.signal).then(
      (value) => {
        if (!request.signal.aborted) metadata = value;
      },
      (error) => {
        if (request.signal.aborted) return;
        if (error instanceof Error && error.message === 'resource_not_found')
          void fallBack(content, request.signal);
        else failure = 'Couldn’t load';
      },
    );
    return () => request.abort();
  });

  /**
   * A title from an addon with no `meta` for it opens as the Den title it names, by TMDB id or else IMDb id. One
   * that names neither, or whose IMDb id can't be looked up now, shows what its catalog said about it.
   */
  async function fallBack(content: ContentIdentity, signal: AbortSignal) {
    const item = openedCatalogItem(content);
    const title = addonDenTitle(content, item?.external);
    const tmdb =
      title?.tmdb ??
      (title?.imdb ? await resolveImdb(title.type, title.imdb, signal).catch(() => null) : null);
    if (signal.aborted) return;
    if (title && tmdb) navigate(titleHref({ type: title.type, id: tmdb, title: item?.name }), true);
    else if (item) metadata = item;
    else failure = 'Couldn’t load';
  }

  const orderedVideos = $derived.by(() => {
    const videos = metadata?.videos ?? [];
    const defaultVideo = metadata?.behavior?.defaultVideo;
    if (
      !videos.length &&
      validVideoIdentity(defaultVideo) &&
      contentIdentityKey(defaultVideo.content) === contentIdentityKey(identity)
    )
      return [{ identity: defaultVideo }];
    if (!requestedVideoId) return videos;
    const selected = videos.find((video) => video.identity.id === requestedVideoId);
    return selected ? [selected, ...videos.filter((video) => video !== selected)] : videos;
  });
  nameTab(() => (active && metadata?.name ? named(metadata.name) : null));

  const description = $derived(
    typeof metadata?.facts?.description === 'string' ? metadata.facts.description : undefined,
  );
  const fact = (name: string): string | undefined => {
    const value = metadata?.facts?.[name];
    return typeof value === 'string' || typeof value === 'number' ? String(value) : undefined;
  };

  function captureSaved(
    next: boolean,
    service: AddonActivityService | null,
    profileId: string | null,
    target: ReturnType<typeof addonActivityTarget>,
  ) {
    if (!service || !profileId || !target) return;
    service.capture({
      eventId: `${makeActivityId()}:${next ? 'save' : 'remove'}`,
      profileId,
      kind: next ? 'save' : 'remove',
      target,
      policyAllowed: true,
    });
  }

  function toggleSaved() {
    saved = !saved;
    const next = saved;
    const service = addonActivity;
    const profileId = activityProfileId;
    const target = addonActivityTarget(identity);
    if (!model) {
      setAddonContentSaved(stateScope, identity, next);
      captureSaved(next, service, profileId, target);
      return;
    }
    void model.setAddonContentSaved(identity, next).then(
      () => captureSaved(next, service, profileId, target),
      () => {
        if (saved === next) saved = !next;
        failure = 'Couldn’t save that. Check your connection and try again.';
      },
    );
  }

  async function open(video: AddonVideo) {
    if (!playback) {
      failure = 'Service unavailable';
      return;
    }
    opening = true;
    failure = undefined;
    const [sources, subtitles] = await Promise.allSettled([
      client.sources(video.identity),
      client.subtitles(video.identity),
    ]);
    opening = false;
    const inline = video.sources
      ? {
          sources: video.sources,
          externalActions: video.externalActions ?? [],
          contentRef: video.contentRef,
        }
      : undefined;
    const answer = sources.status === 'fulfilled' ? sources.value : inline;
    if (!answer) {
      failure = 'No sources found for this';
      return;
    }
    player = {
      video,
      answer,
      subtitles: subtitles.status === 'fulfilled' ? subtitles.value.tracks : [],
    };
  }
</script>

{#if failure && !metadata}
  <section class="failure" role="alert">
    <h1>{failure}</h1>
  </section>
{:else if !metadata}
  <div class="loading" data-route-loading>Loading title</div>
{:else}
  <article
    class="detail"
    style:--addon-background={metadata.artwork?.background
      ? `url(${JSON.stringify(metadata.artwork.background)})`
      : undefined}
  >
    <div class="wash"></div>
    <div class="content">
      {#if metadata.artwork?.poster}<img class="poster" src={metadata.artwork.poster} alt="" />{/if}
      <div class="copy">
        <p class="addon-type"><span>Plugin</span> · {identity.type}</p>
        <h1>{metadata.name}</h1>
        <p class="facts">
          {[fact('releaseInfo'), fact('runtime'), fact('country'), fact('language')]
            .filter(Boolean)
            .join(' · ')}
        </p>
        {#if description}<p class="overview">{description}</p>{/if}
        <div class="actions">
          <button type="button" onclick={toggleSaved}>{saved ? 'Saved' : 'Save'}</button>
          {#each metadata.links ?? [] as link (link)}
            {#if link.action.kind === 'external'}
              <a href={link.action.url} target="_blank" rel="noreferrer">{link.label}</a>
            {:else if link.action.kind === 'content'}
              <a href={addonContentHref(link.action.identity, link.action.video)}>{link.label}</a>
            {:else}
              <span class="catalog-action">{link.label}</span>
            {/if}
          {/each}
        </div>
        {#if failure}<p class="inline-failure" role="alert">{failure}</p>{/if}
      </div>
    </div>

    <section class="videos" aria-labelledby="addon-videos-heading">
      <h2 id="addon-videos-heading">Videos</h2>
      {#if orderedVideos.length}
        <div class="video-list">
          {#each orderedVideos as video (video.identity.id)}
            <div class="video-row">
              <button type="button" disabled={opening} onclick={() => void open(video)}>
                {#if video.thumbnail}<img src={video.thumbnail} alt="" />{/if}
                <span>
                  <strong>{video.title ?? video.identity.id}</strong>
                  <small>
                    {video.behavior?.isLive
                      ? 'Live'
                      : video.season !== undefined && video.episode !== undefined
                        ? `Season ${video.season}, episode ${video.episode}`
                        : (video.released ?? '')}
                  </small>
                </span>
              </button>
              {#if jobs?.canMutate && !video.behavior?.isLive}
                <button
                  type="button"
                  class="video-download"
                  disabled={downloadingVideo === video.identity.id}
                  onclick={() => void downloadVideo(video)}
                >
                  {downloadingVideo === video.identity.id ? 'Starting…' : 'Download'}
                </button>
              {/if}
            </div>
          {/each}
        </div>
      {:else}
        <p>No sources found for this</p>
      {/if}
    </section>
  </article>
{/if}

{#if player && playback}
  <AddonPlayer
    {playback}
    video={player.video}
    answer={player.answer}
    resourceSubtitles={player.subtitles}
    {locale}
    {stateScope}
    {model}
    {addonState}
    {addonActivity}
    {activityProfileId}
    {active}
    onclose={() => (player = undefined)}
  />
{/if}

<style>
  .detail {
    --addon-background: none;

    background-image:
      linear-gradient(90deg, #090909 15%, rgb(9 9 9 / 0.55), #090909), var(--addon-background);
    background-position: center top;
    background-size: cover;
    min-height: 100vh;
    padding: clamp(5rem, 10vh, 9rem) var(--page-padding, 5vw) 4rem;
  }

  .content {
    align-items: end;
    display: flex;
    gap: clamp(1.25rem, 3vw, 3rem);
    max-width: 70rem;
  }

  .poster {
    border-radius: 0.5rem;
    max-width: min(24vw, 15rem);
  }

  h1 {
    font-size: clamp(2rem, 5vw, 4.5rem);
    margin: 0.2rem 0;
  }

  .addon-type,
  .facts,
  small {
    color: #bbb;
  }

  .overview {
    font-size: 1.05rem;
    line-height: 1.5;
    max-width: 50rem;
  }

  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.65rem;
  }

  button,
  a,
  .catalog-action {
    background: #efefef;
    border: 0;
    border-radius: 0.35rem;
    color: #111;
    display: inline-block;
    padding: 0.7rem 1rem;
    text-decoration: none;
  }

  .catalog-action {
    background: #444;
    color: #ddd;
  }

  .videos {
    margin-top: 3rem;
  }

  .video-list {
    display: grid;
    gap: 0.75rem;
    grid-template-columns: repeat(auto-fill, minmax(15rem, 1fr));
  }

  .video-list button {
    align-items: center;
    background: rgb(35 35 35 / 0.92);
    color: white;
    display: flex;
    gap: 0.8rem;
    text-align: left;
  }

  .video-list img {
    aspect-ratio: 16 / 9;
    object-fit: cover;
    width: 7rem;
  }

  .video-list span {
    display: grid;
    gap: 0.25rem;
  }

  .loading,
  .failure {
    padding: 8rem var(--page-padding, 5vw);
  }

  .inline-failure,
  .failure {
    color: #ffb8b8;
  }

  @media (width <= 42rem) {
    .content {
      align-items: start;
    }

    .poster {
      display: none;
    }
  }
</style>
