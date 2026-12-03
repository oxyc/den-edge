<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import { addonVideoProgress, setAddonVideoProgress } from '../lib/addonState';
  import {
    addonContentHref,
    videoIdentityKey,
    type AddonVideo,
    type SourceAnswer,
    type SourceOption,
    type SubtitleTrack,
  } from '../lib/addonContent';
  import type { Immutable, LibraryModel } from '../lib/libraryModel.svelte';
  import type { SettingsView } from '../lib/libraryServiceProtocol';
  import { hlsConfig } from '../lib/hlsConfig';
  import { nativeHls } from '../lib/nativeHls';
  import { startPlayback } from '../lib/playback';
  import type { Session } from '../lib/remux';
  import type { SamsungAvplayAdapter } from '../tv/player/avplay';

  let {
    playback,
    video,
    answer,
    resourceSubtitles,
    locale,
    stateScope,
    model,
    addonState,
    onclose,
  }: {
    playback: string;
    video: AddonVideo;
    answer: SourceAnswer;
    resourceSubtitles: SubtitleTrack[];
    locale: string;
    stateScope: string | null;
    model: LibraryModel | null;
    addonState?: Immutable<NonNullable<SettingsView['addonState']>>;
    onclose: () => void;
  } = $props();

  let element = $state<HTMLVideoElement>();
  let session = $state.raw<Session>();
  let opening = $state(false);
  let failure = $state<string>();
  let externalAction = $state<string>();
  let selectedSubtitle = $state('off');
  let avplay = $state.raw<SamsungAvplayAdapter>();
  let lastSavedSecond = 0;

  const canPlay = (source: SourceOption) =>
    source.readiness === 'ready' && source.actions.includes('play') && !!answer.contentRef;
  const label = (source: SourceOption) =>
    source.name ?? source.legacyTitle ?? source.description ?? 'Source';
  const sourceStatus = (source: SourceOption) => {
    if (source.description) return source.description;
    if (source.readiness === 'preparing') return 'Preparing';
    if (source.readiness === 'unknown') return 'Readiness is unknown.';
    if (
      source.readiness === 'unavailable' ||
      !source.actions.includes('play') ||
      !answer.contentRef
    )
      return 'This source cannot be played here.';
    return '';
  };
  const localDelivery = () => {
    const host = globalThis.location?.hostname ?? '';
    return !__DEN_TV_PACKAGED__ &&
      (host === 'localhost' ||
        host === '127.0.0.1' ||
        host === '::1' ||
        /^10\.|^192\.168\.|^172\.(?:1[6-9]|2\d|3[01])\./.test(host))
      ? 'lan'
      : 'remote';
  };

  async function play(source: SourceOption) {
    if (!answer.contentRef || !canPlay(source)) return;
    opening = true;
    failure = undefined;
    externalAction = undefined;
    session?.neutral?.close();
    const target = document.createElement('video');
    const nativePlayer =
      (__DEN_TV_PLATFORM__ === 'tizen' &&
        !!(globalThis as typeof globalThis & { webapis?: { avplay?: unknown } }).webapis?.avplay) ||
      (__DEN_TV_PLATFORM__ === 'webos' && /(?:webOS|Web0S)/i.test(navigator.userAgent)) ||
      nativeHls(target);
    const result = await startPlayback(playback, {
      contentRef: answer.contentRef,
      selection: { mode: 'explicit', sourceOptionId: source.sourceOptionId },
      delivery: localDelivery(),
      release: {
        label: label(source),
        filename: video.title ?? video.identity.id,
        size: source.media?.sizeBytes,
        description: source.description,
        readiness: source.readiness,
      },
      interfaceLocale: locale,
      player: nativePlayer ? 'native' : 'hls.js',
    });
    opening = false;
    if ('failure' in result) {
      failure = result.displayText ?? 'This source could not be played.';
      return;
    }
    if (result.externalAction) {
      failure = 'This source opens outside Den.';
      externalAction = result.externalAction;
      result.neutral?.close();
      return;
    }
    session = result;
  }

  function saveProgress(complete = false) {
    if (!element) return;
    const seconds = complete ? element.duration || element.currentTime : element.currentTime;
    const fraction = complete
      ? 1
      : Number.isFinite(element.duration) && element.duration > 0
        ? seconds / element.duration
        : 0;
    if (model) {
      void model.recordAddonProgress(video.identity, fraction, seconds).catch(() => {});
    } else {
      setAddonVideoProgress(stateScope, video.identity, fraction, seconds);
    }
  }

  function progress() {
    if (!element || Math.abs(element.currentTime - lastSavedSecond) < 5) return;
    lastSavedSecond = element.currentTime;
    saveProgress();
  }

  $effect(() => {
    const current = session;
    const target = element;
    if (!current || !target) return;
    const resume = untrack(() =>
      model
        ? (addonState?.progress[videoIdentityKey(video.identity)]?.seconds ?? 0)
        : (addonVideoProgress(stateScope, video.identity)?.seconds ?? 0),
    );
    let gone = false;
    let cleanup = () => {};
    const ready = () => {
      if (resume > 0 && Number.isFinite(target.duration) && resume < target.duration - 5)
        target.currentTime = resume;
      void target.play().catch(() => {});
    };
    const samsung =
      __DEN_TV_PLATFORM__ === 'tizen' &&
      !!(globalThis as typeof globalThis & { webapis?: { avplay?: unknown } }).webapis?.avplay;
    const webos = __DEN_TV_PLATFORM__ === 'webos' && /(?:webOS|Web0S)/i.test(navigator.userAgent);
    if (samsung) {
      void import('../tv/player/avplay').then(async ({ mountSamsungAvplay }) => {
        if (gone) return;
        const adapter = mountSamsungAvplay({
          element: target,
          url: current.playlist,
          audioTrack: current.audioTrack,
          subtitleLanguage: null,
        });
        avplay = adapter;
        cleanup = () => {
          if (avplay === adapter) avplay = undefined;
          adapter.destroy();
        };
        await adapter.start();
        ready();
      });
    } else if (webos || nativeHls(target)) {
      target.src = current.playlist;
      target.addEventListener('loadedmetadata', ready, { once: true });
      cleanup = () => {
        target.pause();
        target.removeAttribute('src');
        target.load();
      };
    } else {
      void import('hls.js').then(({ default: Hls }) => {
        if (gone) return;
        if (!Hls.isSupported()) {
          failure = 'This browser cannot play this source.';
          return;
        }
        const hls = new Hls(hlsConfig(resume, 'page'));
        hls.loadSource(current.playlist);
        hls.attachMedia(target);
        hls.on(Hls.Events.MANIFEST_PARSED, () => void target.play().catch(() => {}));
        cleanup = () => hls.destroy();
      });
    }
    return () => {
      gone = true;
      cleanup();
    };
  });

  const tracks = $derived([
    ...resourceSubtitles.flatMap((track) =>
      track.delivery?.url ? [{ ...track, value: `resource:${track.id}`, url: track.delivery.url }] : [],
    ),
    ...(session?.externalSubtitles ?? []).map((track) => ({
      id: track.value,
      value: track.value,
      language: track.language,
      label: track.name,
      url: track.url,
    })),
  ]);

  $effect(() => {
    const target = element;
    selectedSubtitle;
    if (!target) return;
    const selected = tracks.find((track) => track.value === selectedSubtitle);
    if (avplay) {
      avplay.selectSubtitleLanguage(selected?.language ?? null, selected?.value ?? null);
      return;
    }
    for (const track of Array.from(target.textTracks))
      track.mode = track.label === selectedSubtitle ? 'showing' : 'disabled';
  });

  onDestroy(() => {
    saveProgress();
    session?.dispose?.();
    session?.neutral?.close();
  });

  function closeOnBack(event: KeyboardEvent) {
    const code = event.keyCode;
    if (event.key !== 'Escape' && event.key !== 'BrowserBack' && code !== 461 && code !== 10009)
      return;
    event.preventDefault();
    event.stopPropagation();
    onclose();
  }
</script>

<svelte:window onkeydown={closeOnBack} />

<div class="player" role="dialog" aria-modal="true" aria-label={video.title ?? 'Addon video'}>
  <header>
    <h1>{video.title ?? 'Play'}</h1>
    <button type="button" onclick={onclose}>Close</button>
  </header>

  {#if session}
    <video
      bind:this={element}
      controls
      crossorigin="anonymous"
      playsinline
      ontimeupdate={progress}
      onpause={() => saveProgress()}
      onended={() => saveProgress(true)}
    >
      {#each tracks as track (track.value)}
        <track
          kind="subtitles"
          src={track.url}
          srclang={track.language}
          label={track.value}
          default={track.value === selectedSubtitle}
        />
      {/each}
    </video>
    {#if tracks.length}
      <label class="subtitle">
        Subtitles
        <select bind:value={selectedSubtitle}>
          <option value="off">Off</option>
          {#each tracks as track (track.value)}
            <option value={track.value}>{track.label ?? track.language}</option>
          {/each}
        </select>
      </label>
    {/if}
  {:else}
    <div class="sources">
      <h2>Sources</h2>
      {#each answer.sources as source (source.sourceOptionId)}
        <div class="source">
          <button type="button" disabled={opening || !canPlay(source)} onclick={() => void play(source)}>
            {label(source)}
          </button>
          <p>
            {sourceStatus(source)}
          </p>
        </div>
      {/each}
      {#if !answer.sources.length}<p>No sources were returned.</p>{/if}
      {#each answer.externalActions as action}
        {#if action.kind === 'external' && action.url}
          <a href={action.url} target="_blank" rel="noreferrer">{action.label}</a>
        {:else if action.kind === 'content' && action.identity}
          <a href={addonContentHref(action.identity, action.video)}>{action.label}</a>
        {/if}
      {/each}
    </div>
  {/if}
  {#if failure}<p class="failure" role="alert">{failure}</p>{/if}
  {#if externalAction}
    <a href={externalAction} target="_blank" rel="noreferrer">Open this source</a>
  {/if}
</div>

<style>
  .player {
    background: #080808;
    display: grid;
    inset: 0;
    overflow: auto;
    padding: max(1rem, 4vw);
    position: fixed;
    z-index: 200;
  }
  header {
    align-items: center;
    display: flex;
    justify-content: space-between;
  }
  video {
    align-self: center;
    background: black;
    height: min(75vh, 56.25vw);
    justify-self: center;
    max-width: 100%;
    width: min(90rem, 100%);
  }
  button,
  select,
  a {
    background: #292929;
    border: 1px solid #777;
    border-radius: 0.35rem;
    color: white;
    display: inline-block;
    padding: 0.65rem 1rem;
  }
  button:disabled {
    opacity: 0.5;
  }
  .sources {
    align-self: start;
    margin-top: 2rem;
    max-width: 52rem;
  }
  .source {
    align-items: center;
    display: flex;
    gap: 1rem;
    margin-block: 0.75rem;
  }
  .source p {
    color: #bbb;
    margin: 0;
  }
  .subtitle {
    justify-self: center;
    margin-top: 1rem;
  }
  .failure {
    color: #ffb8b8;
  }
</style>
