// den-spec playback-sessions-v1. Hearth owns source choice, delivery and track handles; this adapter keeps those
// values opaque and projects only the small media shape the shared Web/LG/Samsung player consumes.

import { retryAfterMs } from './retryAfter';
import { relayFetch } from './relayFetch';
import type { Playable } from './playable';
import type { Failure, Session } from './remux';
import { apiUrl, serviceOrigin } from './runtimeUrl';
import { ipv4Hint } from './ipv4';

export const PLAYBACK_SESSIONS_VERSION = 1;
export const PLAYBACK_CLIENT_VERSION = 411;
export const PLAYBACK_ANSWER_MS = 150_000;

export type PlaybackAction = 'close' | 'renew' | 'replace' | 'retry' | 'select_tracks';
export type PlaybackSelection =
  { mode: 'automatic' } | { mode: 'explicit'; sourceOptionId: string };

export interface PlaybackWant {
  contentRef: string;
  selection: PlaybackSelection;
  delivery: 'lan' | 'remote';
  continuityId?: string;
  /** Existing neutral session to replace, only when that session advertised `replace`. */
  replaceSessionId?: string;
  release: {
    label: string;
    filename: string;
    size?: number;
    description?: string;
    readiness?: 'ready' | 'preparing' | 'unavailable' | 'unknown';
  };
  interfaceLocale: string;
  audio?: string[];
  subtitleLanguages?: string[];
  originalLanguage?: string;
  /**
   * `airplay` or `cast`: a remote receiver fetches and decodes the delivery (playback-sessions-v1 receiver intent).
   * Hearth then prepares only what that receiver plays and keeps the intent for the session, through renew, retry,
   * track changes and a replace that omits it. `native` and `hls.js` name this page's own player for Edge's
   * listener boundary; Hearth ignores them.
   */
  player?: 'native' | 'hls.js' | 'cast' | 'airplay';
  playable?: Playable;
  maxBitrate?: number;
  deliveryMode?: 'auto' | 'converted' | 'direct';
  startAt?: number;
  ipv4Hint?: string;
  noHint?: boolean;
  wideListener?: boolean;
}

export interface PlaybackRefused {
  failure: Failure;
  code?: string;
  displayText?: string;
  retryMs?: number;
  httpStatus?: number;
  /** The failure's `scope` (`source`: another source may work). */
  scope?: string;
  /** The source Hearth says it started, when the answer names one. */
  sourceOptionId?: string;
  /** A preparing source's reported `progress.percent`, 0 to 100; absent when Hearth gave none. */
  progressPercent?: number;
}

type Json = Record<string, unknown>;

const record = (value: unknown): Json | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : null;
const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value ? value : undefined;
const startAtField = (value: number | undefined): { startAt?: number } =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? { startAt: value } : {};

function key(): string {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  const bytes = new Uint8Array(16);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
  else
    for (let index = 0; index < bytes.length; index++)
      bytes[index] = Math.floor(Math.random() * 256);
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function playbackHeaders(interfaceLocale: string): Record<string, string> {
  return {
    accept: 'application/json',
    'content-type': 'application/json',
    'x-den-playback-sessions': String(PLAYBACK_SESSIONS_VERSION),
    'x-den-client': 'web',
    'x-den-client-version': String(PLAYBACK_CLIENT_VERSION),
    'x-den-interface-locale': interfaceLocale,
  };
}

function href(value: unknown): string | undefined {
  const raw = text(value);
  if (!raw) return undefined;
  try {
    const absolute = __DEN_TV_API_ORIGIN__
      ? apiUrl(raw)
      : new URL(raw, globalThis.location?.href ?? 'https://den.invalid/').href;
    const url = new URL(absolute);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function origin(value: unknown): string | undefined {
  const absolute = href(value);
  return absolute ? new URL(absolute).origin : undefined;
}

function sidecarHref(value: unknown): string | undefined {
  const absolute = href(value);
  if (!absolute) return undefined;
  const url = new URL(absolute);
  const here = new URL(
    __DEN_TV_PACKAGED__
      ? `${serviceOrigin()}/`
      : (globalThis.location?.href ?? 'https://den.invalid/'),
  );
  return url.origin === here.origin &&
    /^\/den\/(?:~[0-9a-f]{8}\/)?_sidecar\/[A-Za-z0-9_-]{43}\/\d+\.vtt$/.test(url.pathname)
    ? url.href
    : undefined;
}

const ACTIONS = new Set<PlaybackAction>(['close', 'renew', 'replace', 'retry', 'select_tracks']);
const TIZEN3_ACTIONS = new Set<PlaybackAction>(['close', 'renew', 'select_tracks']);

export function supportedPlaybackActions(
  value: unknown,
  legacyTizen = __DEN_TV_LEGACY_JS_CORE__,
): PlaybackAction[] {
  if (!Array.isArray(value)) return [];
  const supported = legacyTizen ? TIZEN3_ACTIONS : ACTIONS;
  return value.filter(
    (action): action is PlaybackAction =>
      typeof action === 'string' &&
      ACTIONS.has(action as PlaybackAction) &&
      supported.has(action as PlaybackAction),
  );
}

function failureOf(status: number, body: Json | null): PlaybackRefused {
  const failure = record(body?.failure);
  const code = text(failure?.code) ?? text(body?.error);
  const scope = text(failure?.scope);
  const mapped: Failure =
    status === 404 && code === 'not_found'
      ? 'none'
      : status === 404
        ? 'sourceUnavailable'
        : status === 410
          ? 'ended'
          : status === 429
            ? 'busy'
            : status === 504
              ? 'timedOut'
              : scope === 'source'
                ? 'sourceUnavailable'
                : scope === 'service' || status === 503
                  ? 'temporarilyUnavailable'
                  : status === 400 || status === 409 || status === 403
                    ? 'request'
                    : 'unreachable';
  const percent = record(body?.progress)?.percent;
  return {
    failure: mapped,
    code,
    displayText: text(failure?.displayText) ?? text(body?.displayText),
    httpStatus: status,
    scope,
    sourceOptionId: text(record(body?.selection)?.sourceOptionId),
    ...(typeof percent === 'number' && Number.isFinite(percent)
      ? { progressPercent: Math.max(0, Math.min(100, Math.round(percent))) }
      : {}),
  };
}

const RELOAD_GUARD = 'den.playback-sessions-v1.reload';

function reloadForMinimumVersion(body: Json | null): boolean {
  if (__DEN_TV__ || text(body?.action) !== 'reload') return false;
  try {
    if (globalThis.sessionStorage?.getItem(RELOAD_GUARD) === '1') return false;
    globalThis.sessionStorage?.setItem(RELOAD_GUARD, '1');
  } catch {
    // The in-memory navigation still occurs; a repeated 426 will be displayed if storage is unavailable.
  }
  globalThis.location?.reload?.();
  return true;
}

async function operation(
  url: string,
  method: 'POST' | 'PUT',
  body: Json,
  locale: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<{ response: Response; body: Json } | PlaybackRefused> {
  const encoded = JSON.stringify(body);
  for (let attempt = 0; attempt < 2; attempt++) {
    let response: Response;
    try {
      const deadline = AbortSignal.timeout(PLAYBACK_ANSWER_MS);
      response = await fetchImpl(url, {
        method,
        headers: playbackHeaders(locale),
        body: encoded,
        cache: 'no-store',
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      });
    } catch {
      if (signal?.aborted || attempt === 1) return { failure: 'unreachable' };
      continue;
    }
    const parsed = record(await response.json().catch(() => null));
    if (response.status === 426) {
      if (reloadForMinimumVersion(parsed)) return { failure: 'unreachable', code: 'reload' };
      return {
        failure: 'protocol',
        code: 'update_required',
        displayText: text(parsed?.displayText) ?? 'Update required.',
        httpStatus: response.status,
      };
    }
    if (!response.ok) {
      const refused = failureOf(response.status, parsed);
      if (response.status === 429 || refused.failure === 'temporarilyUnavailable')
        refused.retryMs = retryAfterMs(response, 0) || undefined;
      return refused;
    }
    if (parsed) return { response, body: parsed };
    if (attempt === 1)
      return { failure: 'protocol', code: 'unexpected_response', httpStatus: response.status };
  }
  return { failure: 'unreachable' };
}

interface SharedOperation {
  base: string;
  want: PlaybackWant;
  fetchImpl: typeof fetch;
}

function sessionOf(shared: SharedOperation, answer: Json, timing?: string | null): Session | null {
  if (answer.availability !== 'ready') return null;
  const delivery = record(answer.delivery);
  const external = record(answer.externalAction);
  const playlist = href(delivery?.url ?? external?.url);
  const sessionId = text(answer.sessionId);
  const continuityId = text(answer.continuityId);
  if (!playlist || !sessionId || !continuityId) return null;
  const tracks = record(answer.tracks);
  const selection = record(tracks?.selection);
  const audioSelection = record(selection?.audio);
  const subtitleSelection = record(selection?.subtitle);
  const audio = Array.isArray(tracks?.audio)
    ? tracks.audio.flatMap((candidate) => {
        const track = record(candidate);
        const handle = text(track?.handle);
        if (!handle) return [];
        return [
          {
            handle,
            language: text(track?.language),
            name: text(track?.label),
            channels: 0,
            commentary: false,
          },
        ];
      })
    : [];
  const subtitles = Array.isArray(tracks?.subtitles)
    ? tracks.subtitles.flatMap((candidate) => {
        const track = record(candidate);
        const handle = text(track?.handle);
        const language = text(track?.language);
        const label = text(track?.label);
        if (!handle || !language || !label) return [];
        const trackDelivery = record(track?.delivery);
        const url = trackDelivery?.kind === 'sidecar' ? sidecarHref(trackDelivery.url) : undefined;
        return [
          {
            value: handle,
            language,
            name: label,
            ...(url ? { url, delivery: 'sidecar' as const } : {}),
          },
        ];
      })
    : [];
  const selectedAudio = text(audioSelection?.active) ?? 'automatic';
  const selectedSubtitle = text(subtitleSelection?.active) ?? 'off';
  const allowedActions = supportedPlaybackActions(answer.allowedActions);
  const externalSubtitles = subtitles.flatMap((track) =>
    track.url
      ? [{ value: track.value, language: track.language, name: track.name, url: track.url }]
      : [],
  );
  const resolvedRelease = record(answer.release);
  const resolvedFilename = text(resolvedRelease?.filename);
  const sameRelease = !resolvedFilename || resolvedFilename === shared.want.release.filename;
  const resolvedLabel = sameRelease ? undefined : text(resolvedRelease?.label);
  const resolvedSize =
    typeof resolvedRelease?.size === 'number' && Number.isFinite(resolvedRelease.size)
      ? resolvedRelease.size
      : undefined;
  const session: Session = {
    external: !!external,
    externalAction: external ? playlist : undefined,
    playlist,
    duration: 0,
    release: {
      label: resolvedLabel ?? shared.want.release.label,
      filename: resolvedFilename ?? shared.want.release.filename,
      size: resolvedSize ?? shared.want.release.size ?? 0,
      description: shared.want.release.description,
      readiness: shared.want.release.readiness,
    },
    audioTrack: Math.max(
      0,
      audio.findIndex((track) => track.handle === selectedAudio),
    ),
    audioTracks: audio,
    subtitles,
    externalSubtitles,
    loadExternalSubtitle: async (value) =>
      externalSubtitles.find((track) => track.value === value) ?? null,
    startupTiming: timing ?? undefined,
    sid: sessionId,
    hinted: answer.hinted === true || undefined,
    narrow: answer.narrow === true || undefined,
    publicBase: href(answer.publicBase),
    lanBase: href(answer.lanBase),
    castOrigin: origin(answer.castOrigin),
  };
  if (session.lanBase)
    session.lanPlaylist = new URL(new URL(playlist).pathname, session.lanBase).href;
  const deliveryModeRaw = text(delivery?.mode);
  const deliveryMode =
    deliveryModeRaw === 'direct' || deliveryModeRaw === 'converted' ? deliveryModeRaw : undefined;
  const segmentFormatRaw = text(delivery?.segmentFormat);
  const segmentFormat =
    segmentFormatRaw === 'fmp4' || segmentFormatRaw === 'ts' ? segmentFormatRaw : undefined;
  session.neutral = {
    sessionId,
    continuityId,
    allowedActions,
    audioHandles: audio.map((track) => track.handle),
    subtitleHandles: subtitles.map((track) => track.value),
    selectedAudio,
    selectedSubtitle,
    ...(deliveryMode ? { deliveryMode } : {}),
    ...(typeof delivery?.canConvert === 'boolean' ? { canConvert: delivery.canConvert } : {}),
    ...(segmentFormat ? { segmentFormat } : {}),
    expiresAt: typeof delivery?.expiresAt === 'number' ? delivery.expiresAt : undefined,
    close: () => void closeSession(shared, sessionId, allowedActions),
    selectTracks: (nextAudio, nextSubtitle, startAt) =>
      selectTracks(shared, sessionId, allowedActions, nextAudio, nextSubtitle, startAt),
    renew: (startAt) => renewSession(shared, sessionId, allowedActions, startAt),
    heartbeat: (signal) => heartbeatSession(shared, sessionId, signal),
  };
  return session;
}

async function closeSession(
  shared: SharedOperation,
  sessionId: string,
  actions: PlaybackAction[],
): Promise<void> {
  if (!actions.includes('close')) return;
  void shared
    .fetchImpl(`${shared.base}/sessions/${encodeURIComponent(sessionId)}/close`, {
      method: 'POST',
      headers: playbackHeaders(shared.want.interfaceLocale),
      body: JSON.stringify({ requestId: key(), v: 1 }),
      cache: 'no-store',
      keepalive: true,
    })
    .catch(() => {});
}

async function selectTracks(
  shared: SharedOperation,
  sessionId: string,
  actions: PlaybackAction[],
  audio: string,
  subtitle: string,
  startAt?: number,
): Promise<Session | null> {
  if (!actions.includes('select_tracks')) return null;
  const result = await operation(
    `${shared.base}/sessions/${encodeURIComponent(sessionId)}/tracks`,
    'PUT',
    { audio, requestId: key(), subtitle, ...startAtField(startAt), v: 1 },
    shared.want.interfaceLocale,
    shared.fetchImpl,
  );
  return 'failure' in result
    ? null
    : sessionOf(shared, result.body, result.response.headers.get('server-timing'));
}

async function renewSession(
  shared: SharedOperation,
  sessionId: string,
  actions: PlaybackAction[],
  startAt?: number,
): Promise<Session | null> {
  if (!actions.includes('renew')) return null;
  const result = await operation(
    `${shared.base}/sessions/${encodeURIComponent(sessionId)}/renew`,
    'POST',
    { requestId: key(), ...startAtField(startAt), v: 1 },
    shared.want.interfaceLocale,
    shared.fetchImpl,
  );
  return 'failure' in result
    ? null
    : sessionOf(shared, result.body, result.response.headers.get('server-timing'));
}

async function heartbeatSession(
  shared: SharedOperation,
  sessionId: string,
  signal?: AbortSignal,
): Promise<'alive' | 'expired' | 'error'> {
  try {
    const deadline = AbortSignal.timeout(10_000);
    const response = await shared.fetchImpl(
      `${shared.base}/sessions/${encodeURIComponent(sessionId)}/heartbeat`,
      {
        method: 'POST',
        headers: playbackHeaders(shared.want.interfaceLocale),
        body: JSON.stringify({ v: 1 }),
        cache: 'no-store',
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      },
    );
    if (response.ok) return 'alive';
    if (response.status === 410) return 'expired';
    if (response.status === 404) {
      const body = record(await response.json().catch(() => null));
      if (body?.v === 1 && body.error === 'not_found') return 'expired';
    }
    return 'error';
  } catch {
    return 'error';
  }
}

export async function startPlayback(
  base: string,
  want: PlaybackWant,
  fetchImpl: typeof fetch = relayFetch,
  signal?: AbortSignal,
): Promise<Session | PlaybackRefused> {
  const replace = want.replaceSessionId;
  let result = await operation(
    replace ? `${base}/sessions/${encodeURIComponent(replace)}/replace` : `${base}/sessions`,
    'POST',
    {
      ...(!replace ? { contentRef: want.contentRef } : {}),
      selection: want.selection,
      delivery: want.delivery,
      ...(!replace && want.continuityId ? { continuityId: want.continuityId } : {}),
      ...(want.audio?.length ? { audio: want.audio } : {}),
      ...(want.subtitleLanguages !== undefined
        ? { subtitleLanguages: want.subtitleLanguages }
        : {}),
      ...(want.originalLanguage ? { originalLanguage: want.originalLanguage } : {}),
      ...(want.player ? { player: want.player } : {}),
      ...(want.playable ? { playable: want.playable } : {}),
      ...(typeof want.maxBitrate === 'number' &&
      Number.isFinite(want.maxBitrate) &&
      want.maxBitrate > 0
        ? { maxBitrate: Math.round(want.maxBitrate) }
        : {}),
      ...(want.deliveryMode ? { deliveryMode: want.deliveryMode } : {}),
      ...startAtField(want.startAt),
      ...(want.ipv4Hint ? { ipv4Hint: want.ipv4Hint } : {}),
      ...(want.noHint ? { noHint: true } : {}),
      ...(want.wideListener ? { wideListener: true } : {}),
      requestId: key(),
      v: 1,
    },
    want.interfaceLocale,
    fetchImpl,
    signal,
  );
  if ('failure' in result) {
    if (result.httpStatus === 428 && !want.ipv4Hint && !want.noHint) {
      const hint = await ipv4Hint();
      return startPlayback(
        base,
        { ...want, ...(hint ? { ipv4Hint: hint } : { noHint: true }) },
        fetchImpl,
        signal,
      );
    }
    return result;
  }
  const shared = { base, want, fetchImpl };
  const representedSelection = record(result.body.selection);
  if (
    want.selection.mode === 'explicit' &&
    text(representedSelection?.sourceOptionId) !== want.selection.sourceOptionId
  ) {
    if (replace)
      return {
        failure: 'sourceUnavailable',
        code: 'replacement_unavailable',
      };
    const unexpectedSession = text(result.body.sessionId);
    if (unexpectedSession)
      void closeSession(
        shared,
        unexpectedSession,
        supportedPlaybackActions(result.body.allowedActions),
      );
    return { failure: 'protocol', code: 'unexpected_selection' };
  }
  const representedMode = text(record(result.body.delivery)?.mode);
  if (
    replace &&
    want.deliveryMode &&
    want.deliveryMode !== 'auto' &&
    representedMode &&
    representedMode !== want.deliveryMode
  ) {
    return {
      failure: 'sourceUnavailable',
      code: 'replacement_unavailable',
    };
  }
  let session = sessionOf(shared, result.body, result.response.headers.get('server-timing'));
  if (session) return session;
  const sessionId = text(result.body.sessionId);
  const actions = supportedPlaybackActions(result.body.allowedActions);
  if (sessionId && actions.includes('retry')) {
    const retried = await operation(
      `${base}/sessions/${encodeURIComponent(sessionId)}/retry`,
      'POST',
      { requestId: key(), v: 1 },
      want.interfaceLocale,
      fetchImpl,
      signal,
    );
    if ('failure' in retried) {
      void closeSession(shared, sessionId, actions);
      return retried;
    }
    result = retried;
    session = sessionOf(shared, result.body, result.response.headers.get('server-timing'));
    if (session) return session;
  }
  if (sessionId) void closeSession(shared, sessionId, actions);
  const refused = failureOf(result.response.status, result.body);
  if (result.body.availability === 'preparing') refused.failure = 'starting';
  return refused;
}
