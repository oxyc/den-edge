<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import {
    AddonPlaybackActivitySession,
    addonActivityTarget,
    type AddonActivityService,
  } from '../lib/addonActivity';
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
    addonActivity = null,
    activityProfileId = null,
    active,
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
    addonActivity?: AddonActivityService | null;
    activityProfileId?: string | null;
    active: boolean;
    onclose: () => void;
  } = $props();

  let element = $state<HTMLVideoElement>();
  let session = $state.raw<Session>();
  let opening = $state(false);
  let failure = $state<string>();
  let externalAction = $state<string>();
  let selectedSubtitle = $state('off');
  let avplay = $state.raw<SamsungAvplayAdapter>();
  let selectedSource = $state.raw<SourceOption>();
  let playerRoot = $state<HTMLElement>();
  let playing = $state(false);
  let lastSavedSecond = 0;
  let activitySession: AddonPlaybackActivitySession | null = null;

  const currentSeconds = () =>
    element && Number.isFinite(element.currentTime) ? element.currentTime : 0;
  const currentDuration = () =>
    element && Number.isFinite(element.duration) ? element.duration : 0;

  function ensureActivitySession(): AddonPlaybackActivitySession | null {
    if (activitySession) return activitySession;
    if (video.behavior?.isLive === true || !addonActivity || !activityProfileId) return null;
    const target = addonActivityTarget(video.identity.content, video.identity);
    if (!target) return null;
    activitySession = new AddonPlaybackActivitySession(addonActivity, activityProfileId, target);
    return activitySession;
  }

  function endActivitySession() {
    if (!activitySession) return;
    activitySession.end(currentSeconds(), currentDuration());
    activitySession = null;
  }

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
  const hlsSource = (source: SourceOption | undefined, url?: string) => {
    if (url) {
      try {
        const path = new URL(url, location.href).pathname.toLowerCase();
        if (path.endsWith('.m3u8')) return true;
        if (/\.(?:mp4|m4v|webm)$/.test(path)) return false;
      } catch {
        const path = url.split(/[?#]/, 1)[0]?.toLowerCase() ?? '';
        if (path.endsWith('.m3u8')) return true;
        if (/\.(?:mp4|m4v|webm)$/.test(path)) return false;
      }
    }
    const container = source?.media?.container?.toLowerCase();
    if (container === 'hls' || container === 'm3u8') return true;
    return false;
  };
  const deliveryFailure = () =>
    hlsSource(selectedSource, session?.playlist)
      ? 'This HLS stream could not be played.'
      : 'This media file could not be played.';

  async function play(source: SourceOption) {
    if (!answer.contentRef || !canPlay(source)) return;
    opening = true;
    failure = undefined;
    externalAction = undefined;
    selectedSource = source;
    endActivitySession();
    session?.neutral?.close();
    const target = document.createElement('video');
    const nativePlayer =
      (__DEN_TV_PLATFORM__ === 'tizen' &&
        !!(globalThis as typeof globalThis & { webapis?: { avplay?: unknown } }).webapis?.avplay) ||
      (__DEN_TV_PLATFORM__ === 'webos' && /(?:webOS|Web0S)/i.test(navigator.userAgent)) ||
      !hlsSource(source) ||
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
    if (!element) return;
    activitySession?.emitProgress('playing', currentSeconds(), currentDuration());
    if (Math.abs(element.currentTime - lastSavedSecond) < 5) return;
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
    const hlsDelivery = hlsSource(
      untrack(() => selectedSource),
      current.playlist,
    );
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
        try {
          await adapter.start();
          if (!gone) ready();
        } catch {
          if (!gone) failure = deliveryFailure();
          cleanup();
        }
      });
    } else if (!hlsDelivery || webos || nativeHls(target)) {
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
          failure = 'Release unavailable';
          return;
        }
        const hls = new Hls(hlsConfig(resume, 'page'));
        hls.loadSource(current.playlist);
        hls.attachMedia(target);
        hls.on(Hls.Events.MANIFEST_PARSED, () => void target.play().catch(() => {}));
        hls.on(Hls.Events.ERROR, (_event, data) => {
          if (!data.fatal) return;
          failure = 'This HLS stream could not be played.';
          hls.destroy();
        });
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
      track.delivery?.url
        ? [{ ...track, value: `resource:${track.id}`, url: track.delivery.url }]
        : [],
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
    if (!target) return;
    const selected = tracks.find((track) => track.value === selectedSubtitle);
    if (avplay) {
      avplay.selectSubtitleLanguage(selected?.language ?? null, selected?.value ?? null);
      return;
    }
    for (const track of Array.from(target.textTracks))
      track.mode = track.label === selectedSubtitle ? 'showing' : 'disabled';
  });

  function seekBy(seconds: number) {
    if (!element) return;
    const duration = Number.isFinite(element.duration) ? element.duration : 0;
    element.currentTime = Math.max(
      0,
      duration ? Math.min(element.currentTime + seconds, duration) : element.currentTime + seconds,
    );
  }

  function togglePlaying() {
    if (!element) return;
    if (element.paused) void element.play();
    else element.pause();
  }

  $effect(() => {
    if (!__DEN_TV__) return;
    let ended = false;
    let uninstall: (() => void) | undefined;
    void import('../tv/player/remote').then(({ installTvRemote }) => {
      if (ended) return;
      uninstall = installTvRemote({
        close: closePlayer,
        pause: () => element?.pause(),
        play: () => element?.play(),
        paused: () => element?.paused ?? true,
        seekBy,
      });
    });
    return () => {
      ended = true;
      uninstall?.();
    };
  });

  $effect(() => {
    if (!__DEN_TV__ || !playerRoot) return;
    const currentSession = session;
    queueMicrotask(() => {
      const target = currentSession
        ? playerRoot?.querySelector<HTMLElement>('.tv-play-pause')
        : playerRoot?.querySelector<HTMLElement>('.sources button:not(:disabled)');
      target?.focus({ preventScroll: true });
    });
  });

  onDestroy(() => {
    endActivitySession();
    session?.dispose?.();
    session?.neutral?.close();
  });

  function closePlayer() {
    endActivitySession();
    saveProgress();
    onclose();
  }

  $effect(() => {
    if (!active) closePlayer();
  });

  function closeOnBack(event: KeyboardEvent) {
    if (__DEN_TV__) return;
    const code = event.keyCode;
    if (event.key !== 'Escape' && event.key !== 'BrowserBack' && code !== 461 && code !== 10009)
      return;
    event.preventDefault();
    event.stopPropagation();
    closePlayer();
  }
</script>

<svelte:window onkeydown={closeOnBack} />

<div
  bind:this={playerRoot}
  class="player"
  role="dialog"
  tabindex="-1"
  aria-modal="true"
  aria-label={video.title ?? 'Addon video'}
>
  <header>
    <h1>{video.title ?? 'Play'}</h1>
    <button type="button" onclick={closePlayer}>Close</button>
  </header>

  {#if session}
    <video
      bind:this={element}
      controls
      crossorigin="anonymous"
      playsinline
      ontimeupdate={progress}
      onplay={() => {
        playing = true;
        ensureActivitySession()?.emitPlay(currentSeconds(), currentDuration());
      }}
      onpause={() => {
        playing = false;
        saveProgress();
        activitySession?.emitProgress('paused', currentSeconds(), currentDuration(), true);
      }}
      onended={() => {
        playing = false;
        saveProgress(true);
        const duration = currentDuration();
        ensureActivitySession()?.emitCompletion(duration || currentSeconds(), duration);
        activitySession = null;
      }}
      onerror={() => (failure = deliveryFailure())}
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
    {#if __DEN_TV__}
      <div class="tv-transport" data-tv-horizontal-group aria-label="Playback controls">
        <button type="button" onclick={() => seekBy(-10)} aria-label="Back 10 seconds">
          −10s
        </button>
        <button class="tv-play-pause" type="button" onclick={togglePlaying}>
          {playing ? 'Pause' : 'Play'}
        </button>
        <button type="button" onclick={() => seekBy(10)} aria-label="Forward 10 seconds">
          +10s
        </button>
      </div>
    {/if}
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
          <button
            type="button"
            disabled={opening || !canPlay(source)}
            onclick={() => void play(source)}
          >
            {label(source)}
          </button>
          <p>
            {sourceStatus(source)}
          </p>
        </div>
      {/each}
      {#if !answer.sources.length}<p>No sources found for this</p>{/if}
      {#each answer.externalActions as action (action)}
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
    <a href={externalAction} target="_blank" rel="noreferrer">Source</a>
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
    place-self: center center;
    background: black;
    height: min(75vh, 56.25vw);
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

  .tv-transport {
    display: flex;
    gap: 0.75rem;
    justify-self: center;
    margin-top: 1rem;
  }

  .failure {
    color: #ffb8b8;
  }
</style>
