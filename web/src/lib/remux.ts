// Playback in this browser through den-remux (oxyc/den-remux, issue #11): it copies the video, makes the audio AAC
// and serves HLS. This page names the title and the library's scout install; den-remux picks a cached release it can
// play, and keeps scout's tickets and the debrid's links to itself. Its routes are on this origin under /remux
// (tailscale serve), and a cookie from a one-time browser key lets this browser start sessions.

import { sharedInstallOf } from './grants';
import { ipv4Hint } from './ipv4';
import { linkRate, SPEED_PROBE_BYTES } from './linkRate';
import type { Playable } from './playable';
import type { PlaybackEvidence } from './playbackStats';
import { retryAfterMs } from './retryAfter';
import { relayFetch } from './relayFetch';
import { serviceOrigin } from './runtimeUrl';
import { syncPolicy } from './syncCore';

export { nativeHls } from './nativeHls';

export interface Session {
  /** Neutral Hearth session controls. Handles and actions are opaque; clients never infer a provider from them. */
  neutral?: {
    sessionId: string;
    continuityId: string;
    allowedActions: string[];
    audioHandles: string[];
    subtitleHandles: string[];
    selectedAudio: string;
    selectedSubtitle: string;
    /** Whether Hearth served the source directly or through Den Remux conversion. */
    deliveryMode?: 'direct' | 'converted';
    /** Whether this caller (household member/owner) can explicitly switch between direct and converted delivery. */
    canConvert?: boolean;
    /** Segment container advertised by Hearth for HLS deliveries, so Cast receivers parse fMP4 vs TS accurately. */
    segmentFormat?: 'fmp4' | 'ts';
    /** Expiry of the replaceable delivery URLs, not of the stable session or track handles. */
    expiresAt?: number;
    close: () => void;
    selectTracks: (audio: string, subtitle: string, startAt?: number) => Promise<Session | null>;
    renew: (startAt?: number) => Promise<Session | null>;
    heartbeat?: (signal?: AbortSignal) => Promise<'alive' | 'expired' | 'error'>;
  };
  /** A session-bound alignment control; never the source URL or an addon credential. */
  subtitleResync?:
    { supported: true; url: string } | { supported: false; reason: 'managed_delivery' };
  /** A URL Hearth returned without a Remux lifecycle. Client-only; never sent by Hearth. */
  external?: boolean;
  /** Neutral Hearth action that leaves the in-page player instead of pretending the URL is media. */
  externalAction?: string;
  /** Blob-backed WebVTT tracks fetched through Den, optionally staged for a Cast receiver. */
  externalSubtitles?: {
    value: string;
    language: string;
    name: string;
    url: string;
    castUrl?: string;
    /** Measured baseline already baked into this sidecar, in seconds. */
    alignedOffset?: number;
  }[];
  /** Materializes one selected external subtitle language; repeated calls reuse its blob. */
  loadExternalSubtitle?: (value: string) => Promise<{
    value: string;
    language: string;
    name: string;
    url: string;
    castUrl?: string;
  } | null>;
  /** Releases client-owned media artifacts such as external subtitle blob URLs. */
  dispose?: () => void;
  /** Explicit Remux lifecycle capabilities returned by Hearth's playback facade. */
  control?: {
    end?: string;
    heartbeat?: string;
    report?: string;
  };
  /** den-remux's id for the session, which a replacement names (`Want.replaces`). */
  sid?: string;
  /** `/remux/s/<sid>/<sig>/master.m3u8`: a signed URL, so AirPlay can play it too. */
  playlist: string;
  /** Session-bound bandwidth probe under the same signature as the playlist. */
  speed?: string;
  /** The public origin (an address or a name), present only on a member-gated relayed session. */
  publicBase?: string;
  /** The same den-remux on the home network over https: reachable from home Wi-Fi, where the router does not loop
   * a request for the public address back in. The sender tries it first and falls back to the public one. */
  lanBase?: string;
  /** This session's playlist on `lanBase`, made absolute the same way as `playlist` is on the public origin. */
  lanPlaylist?: string;
  /** Static keyless iframe origin that owns browser-away and Cast media requests. */
  castOrigin?: string;
  /** Set when den-edge opened the media listener for the `ipv4Hint` this page sent rather than the address it saw. */
  hinted?: boolean;
  /** Set when den-edge opened a member's media listener for the one address it saw this page come from. */
  narrow?: boolean;
  /** Hearth tried TorBox first and fell back to this Remux session: TorBox's closed reason (`PlaybackCause`). */
  directFailure?: string;
  /** The same reason as Hearth's neutral alias (`source_auth_refused`, …), sent beside `directFailure`. */
  directFailureNeutral?: string;
  /** Seconds. */
  duration: number;
  release: {
    label: string;
    filename: string;
    size: number;
    /** Hearth-localized source copy and neutral readiness. */
    description?: string;
    readiness?: 'ready' | 'preparing' | 'unavailable' | 'unknown';
    /** Set when den-remux opened this release instead of the one asked for, with why it couldn't play that one. */
    requested?: { filename: string; why?: string };
  };
  /** What plays: the codec, the size it plays at, and whether den-remux converted and tone-mapped it. */
  video?: {
    codec: string;
    transcoded: boolean;
    width?: number;
    height?: number;
    tonemapped?: boolean;
  };
  /** The audio track playing, by index into `audioTracks`: one per session, re-encoded to AAC. */
  audioTrack: number;
  /** The channels the session's audio carries; absent from a den-remux before it said so. */
  audioChannels?: number;
  audioTracks: AudioTrack[];
  /**
   * The subtitle renditions in the playlist, in the order den-remux wrote them.
   *
   * den-remux has always sent these and this interface never declared them, so the app threw them away and
   * the player had no picker. One document per language: den-remux exposes the best match it found, which is
   * why `maxSubtitlesPerLanguage` cannot be honoured here however it is set.
   */
  subtitles?: {
    /** Stable picker identity. Older Remux answers omit it and use the language. */
    value?: string;
    language: string;
    name: string;
    /** A quiet second line for Den's picker: source, release match and provider quality signals. */
    description?: string;
    /** Where this concrete picker row gets its cues. */
    source?: 'built-in' | 'opensubtitles';
    hashMatch?: boolean;
    resyncSupported?: boolean;
    rendition?: number;
    /** A complete VTT capability that can be switched without replacing the video stream. */
    url?: string;
    delivery?: 'sidecar' | 'torbox';
    /** Burn-in fallback when this sidecar cannot be fetched or rendered. */
    fallbackTorboxTrack?: number;
    /** TorBox's embedded stream index; selecting it creates another direct TorBox playlist. */
    torboxTrack?: number;
  }[];
  /** Embedded TorBox stream selected into this managed playlist, or null/absent for none. */
  torboxSubtitle?: number | null;
  /**
   * `den_subtitles` when this session was opened with a den-subtitles install offered as a candidate
   * (`startSession`) — never which install — for the player's own den-edge outcome report
   * (`diagnosticsReport.ts`). Absent otherwise; the player decides `release` itself from whether a subtitle is
   * actually showing (`subtitleChoice`), which this alone cannot say.
   */
  subtitleSource?: 'den_subtitles';
  /** Bits a second a copy needs to start within 10 s and never run dry; null for a transcode or an unknown one. */
  need?: number | null;
  /** Seconds to wait before playing, on the link this browser named, so it then plays through; null or absent: none. */
  prebuffer?: number | null;
  /**
   * Seconds of media that wait buys, buffered ahead: what the start is held for (`PrebufferHold`), the wait being only
   * its countdown. Absent from older den-remux builds, whose hold is on `prebuffer`; null for a transcode.
   */
  prebufferLead?: number | null;
  /** Each segment's `[start, bytes]` of a copy: the demand the player weighs its live rate against (`switchPolicy`). */
  segments?: [number, number][] | null;
  /**
   * Not den-remux's: this page's own read of the 201's `Server-Timing` header (`resolve;dur=…,open;dur=…,…`),
   * for den-edge#234's startup-timing report. Absent from older den-remux builds, and never serialized back.
   */
  startupTiming?: string;
}

export interface AudioTrack {
  language?: string | null;
  name?: string | null;
  channels: number;
  commentary: boolean;
}

export interface Want {
  imdb: string;
  /** Library identity used only by Hearth's encrypted completion receipt; never forwarded to a provider. */
  title?: { type: 'movie' | 'tv'; id: number };
  season?: number;
  episode?: number;
  /** Scout's install URL from the library. */
  scout: string;
  /** Install URLs that may be den-subtitles', tried in turn: only den-remux can tell which is. */
  subtitles: string[];
  subtitleLanguages: string[];
  /**
   * The title's original language (TMDB's `original_language`): den-remux reads audio in any other language as a
   * dub, where a forced subtitle track is the right one, and audio in it as original, where the full track is.
   */
  originalLanguage?: string;
  /** The player's languages, most wanted first. */
  audio: string[];
  /** What this browser decodes: `h264`, and `hevc` when it can — what a den-remux before `playable` reads. */
  videoCodecs: string[];
  /** What this browser decodes, level by level (`playable`), so den-remux converts only what won't play here. */
  playable?: Playable;
  /** Another track of an earlier session's release: its index there, and that release's filename. */
  audioTrack?: number;
  /** TorBox embedded subtitle index. Omitted means no embedded track in its managed playlist. */
  subtitleTrack?: number;
  filename?: string;
  /** The second playback starts at, which den-remux names in the playlist (`EXT-X-START`) for a native player. */
  startAt?: number;
  /** Bits a second a session may need, away from home (`linkLimit`): den-remux picks a release, or a transcode, that fits. */
  maxBitrate?: number;
  /** The HLS player this page chose (`nativeHls`), for den-remux's session log. */
  player?: 'native' | 'hls.js' | 'cast' | 'airplay';
  /** TV packaging target, kept separate from the playback engine so Hearth can apply platform workarounds narrowly. */
  platform?: 'webos' | 'tizen';
  /**
   * This browser's IPv4 address (`ipv4.ts`), for den-edge alone: added by `startSession` only when den-edge sees the
   * page over IPv6 and asks for it (`ipv4_hint_wanted`).
   */
  ipv4Hint?: string;
  /** Asked again after a hinted session never played, or when no address was found: den-edge uses no hint for it. */
  noHint?: boolean;
  /** Asked again after a `narrow` session never played: den-edge opens a member's media listener to every address. */
  wideListener?: boolean;
  /** Releases not to open: the ones this player switched away from. */
  exclude?: string[];
  /**
   * `never`: no transcode for this request — every one made once playback has started, which a conversion never
   * replaces. Absent, den-remux's selection decides, a transcode included, before the first frame.
   */
  transcode?: 'never';
  /** Only a copy that fits `maxBitrate`, or nothing (`noFit`): a switch away from a release the link can't carry. */
  fitsOnly?: boolean;
  /**
   * The session this one replaces mid-film: den-remux keeps it playing, one past this browser's share, until this one
   * serves media, instead of ending it as soon as this is asked for.
   */
  replaces?: string;
  /** Play anyway on a title with only cinema recordings: Scout's recovery list instead of its ordinary one. */
  allowCinema?: boolean;
}

export type Failure =
  | 'login'
  | 'none'
  | 'busy'
  /** This same browser or install already has one being set up (`starting_already`) — not the server being
   * full: waiting the moment for it to finish opening, succeed or fail, is what frees the next attempt. */
  | 'starting'
  | 'transcode'
  | 'unreachable'
  /** Hearth rejected a well-formed browser request. Usually a Web/Hearth version mismatch. */
  | 'request'
  /** Hearth reached neither a usable managed source nor a usable Remux source. */
  | 'sourceUnavailable'
  /** Hearth's bounded playback operation expired before either delivery path was ready. */
  | 'timedOut'
  /** Hearth is up but cannot serve playback yet. The caller waits out Retry-After before asking again. */
  | 'temporarilyUnavailable'
  /** A successful Hearth response did not match the public playback contract. */
  | 'protocol'
  | 'ended'
  | 'public'
  | 'ipv6'
  | 'cast'
  /** Nothing plays here as it is, and no transcode can be had now (the GPU in use, or `transcode: 'never'`). */
  | 'noCopy'
  /** No other release fits the link as it is (`fitsOnly`). */
  | 'noFit';

/**
 * An invited guest's play away from home meets two known limits, not faults: the media address is IPv4-only, and a
 * Cast receiver would need the listener opened wider than a guest is ever given.
 */
export const guestLimits: Record<'ipv6' | 'cast', string> = {
  ipv6: 'Playing away from home needs an IPv4 connection for now. Try another network (a phone hotspot often works).',
  cast: 'Casting isn’t available for invited guests yet — play it in this browser instead.',
};

/** A refusal, and — when den-remux said so — how long it asked to be left alone for. */
export interface Refused {
  failure: Failure;
  /** The terminal HTTP answer, when one was received. The response body and URL never leave this module. */
  httpStatus?: number;
  /** From its `Retry-After`; absent when it named none, and the caller's own interval stands. */
  retryMs?: number;
}

/**
 * How long a session, a release list or a failed-source check may take to answer before it counts as out of reach.
 * den-edge's relay gives den-remux 30 s for an answer's head, after up to 5 s waiting for a slot (relay.rs), so a
 * relayed call hears the relay's own refusal first; a direct route has no bound of its own but this one.
 */
export const REMUX_ANSWER_MS = 60_000;

// A cross-site remux cannot rely on cookies. Keep its short-lived signed credential in this page's
// memory, scoped to exactly the service that issued it; never persist the browser's login key.
const browserTokens = new Map<string, string>();
const browserBase = (base: string) =>
  new URL(base, globalThis.location?.href ?? 'https://den.invalid/').href.replace(/\/$/, '');

/** Forget page-local credentials (tests). */
export function forgetBrowserTokens(): void {
  browserTokens.clear();
}

function browserHeaders(base: string): Record<string, string> {
  const token = browserTokens.get(browserBase(base));
  return {
    'content-type': 'application/json',
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
}

function forgetRefusedToken(base: string, response: Response): void {
  if (response.status === 401) browserTokens.delete(browserBase(base));
}

export {
  findRemux,
  localNetworkRefused,
  mayUseLocalNetwork,
  REMUX_PROBE_TIMEOUT_MS,
} from './remuxRoute';
export { linkRate, SPEED_PROBE_BYTES };
/** Time enough to measure a slow link by what arrived, rather than wait out all of it before playing. */
const SPEED_READ_MS = 4_000;
/** A probe that hasn't finished by then is given up on: playback goes ahead unmeasured. */
export const SPEED_DEADLINE_MS = 10_000;
/** How long a measured link is trusted before a session measures it again. */
export const LINK_TTL_MS = 10 * 60_000;
/**
 * The fewest fragments hls.js has fetched before its bandwidth estimate says anything of the link: its estimate starts
 * from a default and is an average over the fragments it has timed. Six is 36 s of media.
 */
export const ESTIMATE_MIN_FRAGMENTS = 6;

/** Each den-remux's link, timed once and kept for LINK_TTL_MS: when it was asked, and the rate (null: not measured). */
const links = new Map<string, { at: number; rate: Promise<number | null> }>();

/** Forget the measured links (tests). */
export function forgetLinks(): void {
  links.clear();
  premeasured.clear();
}

/**
 * How long this browser remembers a route's link: a later play asks for a session that fits it on its first request,
 * rather than starting one, measuring, and starting another.
 */
export const LINK_MEMORY_MS = 6 * 60 * 60_000;
const LINK_KEY = 'den.remux.link:';

/** A route's link as remembered: when, and the `maxBitrate` it allows — none where den-remux was on the home network. */
export interface RememberedLink {
  at: number;
  maxBitrate?: number;
  /** Set where playback lowered it (`learnLink`) rather than a probe measuring it. */
  lowered?: boolean;
  /** Estimates of the last few clean sessions that qualified (`learnLink`), oldest first: what a raise is taken from. */
  recent?: number[];
}

/** How many clean sessions' estimates a raise looks across, and takes the lowest of. */
export const RECENT_ESTIMATES = 3;
/** The share of the lowest recent estimate a learned link is set to, raised or lowered. */
export const RAISED_LINK_SHARE = 0.85;
/** The fewest clean estimates a raise is taken from: one fast session is a moment, not the link. */
export const MIN_RAISE_ESTIMATES = 2;

/** The link `recent` vouches for: RAISED_LINK_SHARE of its lowest, once it holds MIN_RAISE_ESTIMATES. */
function vouchedLink(recent: number[] | undefined): number | undefined {
  return recent && recent.length >= MIN_RAISE_ESTIMATES
    ? Math.round(Math.min(...recent) * RAISED_LINK_SHARE)
    : undefined;
}

/**
 * How long a link that playback lowered is held before a probe may measure it again: long enough that the next plays
 * ask for what the last one got, short enough that a link which has recovered is not held down for the six hours a
 * probe's is.
 */
export const LOWERED_LINK_MS = 30 * 60_000;

/** Whether the remembered link stands: it is there, and not a lowered one old enough for a probe to retake. */
export function holdsLink(kept: RememberedLink | undefined, now = Date.now()): boolean {
  return kept !== undefined && !(kept.lowered && now - kept.at >= LOWERED_LINK_MS);
}

/** This page's storage, or undefined where the browser refuses it (a blocked or private window). */
function linkStorage(): Storage | undefined {
  try {
    return globalThis.localStorage ?? undefined;
  } catch (error) {
    console.warn('No local storage: the link is measured on every play.', error);
    return undefined;
  }
}

/** The link remembered for den-remux at `base`, when it is younger than LINK_MEMORY_MS. */
export function rememberedLink(
  base: string,
  now = Date.now(),
  storage = linkStorage(),
): RememberedLink | undefined {
  if (!storage) return undefined;
  try {
    const raw = storage.getItem(LINK_KEY + browserBase(base));
    if (!raw) return undefined;
    const kept = JSON.parse(raw) as Partial<RememberedLink> | null;
    if (typeof kept?.at !== 'number' || now - kept.at >= LINK_MEMORY_MS) return undefined;
    const recent = Array.isArray(kept.recent)
      ? kept.recent.filter((n) => typeof n === 'number' && Number.isFinite(n) && n > 0)
      : [];
    return typeof kept.maxBitrate === 'number' && kept.maxBitrate > 0
      ? {
          at: kept.at,
          maxBitrate: kept.maxBitrate,
          ...(kept.lowered === true ? { lowered: true } : {}),
          ...(recent.length ? { recent: recent.slice(-RECENT_ESTIMATES) } : {}),
        }
      : { at: kept.at };
  } catch (error) {
    console.warn('The remembered link could not be read.', error);
    return undefined;
  }
}

/**
 * Remember den-remux at `base` allows `maxBitrate` from here; undefined: it answered on the home network. `recent` is
 * the clean sessions' estimates kept beside it (`learnLink`).
 */
export function rememberLink(
  base: string,
  maxBitrate: number | undefined,
  now = Date.now(),
  storage = linkStorage(),
  lowered = false,
  recent?: number[],
): void {
  try {
    storage?.setItem(
      LINK_KEY + browserBase(base),
      JSON.stringify(
        maxBitrate === undefined
          ? { at: now }
          : {
              at: now,
              maxBitrate,
              ...(lowered ? { lowered: true } : {}),
              ...(recent?.length ? { recent } : {}),
            },
      ),
    );
  } catch (error) {
    console.warn('The measured link could not be remembered.', error);
  }
}

/** The fewest seconds of media a session must have played before its estimate says anything of the link. */
export const ESTIMATE_MIN_PLAYED_SECONDS = 60;
/** An estimate below this is a player starved or stopped, not a link: no release is fitted to less. */
export const ESTIMATE_FLOOR_BPS = 1_000_000;
/**
 * An estimate within this multiple of the stream's own bitrate, from a session that never stalled, is the stream's
 * rate and not the link's: a player that only asks for what it plays at never sees more than that.
 */
export const STREAM_LIMITED_RATIO = 1.25;

/** What a session was, for weighing what its playback says of the link. */
export interface PlayedSession {
  /** den-remux converted it: the rate it ran at was the GPU's and the source's as much as the link's. */
  converted: boolean;
  /** The release's own average, bits a second; absent where its size or length isn't known. */
  mediaBps?: number;
}

/** What `session` was, for `learnLink`. */
export function playedSession(
  session: Pick<Session, 'duration' | 'release' | 'video'>,
): PlayedSession {
  const { size } = session.release;
  return {
    converted: session.video?.transcoded === true,
    ...(size > 0 && session.duration > 0 ? { mediaBps: (size * 8) / session.duration } : {}),
  };
}

/**
 * Move the link remembered for den-remux at `base` to what playback itself got: hls.js's bandwidth estimate over
 * the fragments it fetched. The `/speed` probe is a few seconds of one transfer; a session is minutes of the real ones,
 * from the source den-remux reads and through whatever else the connection carries, and it was 14 Mbit/s against a
 * measured 40 — and 12–16 against a probed 8.75.
 *
 * - An estimate below the remembered link lowers it to RAISED_LINK_SHARE of the estimate, and a lowered link is held
 *   for LOWERED_LINK_MS only, after which a probe measures it again: a ratchet of bad sessions must not hold a
 *   recovered link down. The estimate joins `recent`, so a later raise starts from it.
 * - An estimate at or above it, from a session with no stall that counts (`linkStalls`), joins the last
 *   RECENT_ESTIMATES such estimates (kept beside the link as `recent`); once MIN_RAISE_ESTIMATES are there, the
 *   link rises to RAISED_LINK_SHARE of their lowest. One fast session — a quiet morning — never raises it alone.
 *   A raised link is a measurement from playback and stands as a probe's does, for LINK_MEMORY_MS.
 *
 * Nothing is changed where nothing was remembered (or at home), nor by evidence that doesn't speak for the link:
 *
 * - fewer than ESTIMATE_MIN_FRAGMENTS fragments or ESTIMATE_MIN_PLAYED_SECONDS played, or an estimate under
 *   ESTIMATE_FLOOR_BPS: a stop soon after a stall, while hls.js's average is still the stall's;
 * - a converted session: the GPU's and the source's rate, as much as the link's;
 * - an estimate within STREAM_LIMITED_RATIO of the stream's own bitrate with no stall: the player was stream-limited,
 *   not link-limited. One that stalled was starved, whatever its bitrate.
 */
export function learnLink(
  base: string,
  evidence: PlaybackEvidence,
  session: PlayedSession,
  now = Date.now(),
  storage = linkStorage(),
): void {
  const { bps } = evidence;
  if (
    evidence.fragments < ESTIMATE_MIN_FRAGMENTS ||
    evidence.playedSeconds < ESTIMATE_MIN_PLAYED_SECONDS ||
    !Number.isFinite(bps) ||
    bps < ESTIMATE_FLOOR_BPS ||
    session.converted
  )
    return;
  if (
    session.mediaBps !== undefined &&
    evidence.stalls === 0 &&
    bps < session.mediaBps * STREAM_LIMITED_RATIO
  )
    return;
  const kept = rememberedLink(base, now, storage);
  if (kept?.maxBitrate === undefined) return;
  const recent = [...(kept.recent ?? []), Math.round(bps)].slice(-RECENT_ESTIMATES);
  if (bps < kept.maxBitrate) {
    const lowered = Math.max(ESTIMATE_FLOOR_BPS, Math.round(bps * RAISED_LINK_SHARE));
    rememberLink(base, lowered, now, storage, true, recent);
    return;
  }
  if (evidence.stalls !== 0) return;
  const raised = vouchedLink(recent);
  if (raised !== undefined && raised > kept.maxBitrate)
    rememberLink(base, raised, now, storage, false, recent);
  else rememberLink(base, kept.maxBitrate, kept.at, storage, kept.lowered === true, recent);
}

/**
 * `learnLink` for the route a watcher was made for: bound when it is made, so a route that changes before the
 * watcher stops (Cast, leaving Cast) does not book the estimate to the other route.
 */
export function estimateToLink(
  route: string,
  session: PlayedSession,
  storage = linkStorage(),
): (evidence: PlaybackEvidence) => void {
  return (evidence) => learnLink(route, evidence, session, Date.now(), storage);
}

/**
 * The `maxBitrate` a session through the public relay asks with: the one this player already measured, else the one
 * this browser remembers. Undefined only with neither — and only then is the session's link measured inside it, for the
 * next session to ask with; the one playing is never replaced for it.
 */
export function relayLimit(
  route: string,
  measured: number | undefined,
  storage = linkStorage(),
): number | undefined {
  return measured ?? rememberedLink(route, Date.now(), storage)?.maxBitrate;
}

/** Routes whose link this page has set out to time ahead of a play (`premeasureLink`). */
const premeasured = new Set<string>();

/** Keep a speculative multi-megabyte probe behind the page's first paint and immediate control calls. */
const PREMEASURE_SETTLE_MS = 1_500;

function whenIdle(run: () => void): () => void {
  let idle: number | undefined;
  const timer = setTimeout(() => {
    if (typeof globalThis.requestIdleCallback === 'function')
      idle = requestIdleCallback(run, { timeout: 5_000 });
    else run();
  }, PREMEASURE_SETTLE_MS);
  return () => {
    clearTimeout(timer);
    if (idle !== undefined) cancelIdleCallback(idle);
  };
}

/**
 * Time the link to den-remux at `base` once the page is idle and remember it (`rememberLink`), so the first play asks
 * for a session that fits. Nothing at home, nothing where a link is remembered, and once per route per page. The
 * returned function gives up on it — Play does, which then measures inside its session as it always could.
 */
export function premeasureLink(
  base: string,
  {
    fetchImpl = relayFetch,
    now = () => performance.now(),
    storage = linkStorage(),
    idle = whenIdle,
  }: {
    fetchImpl?: typeof fetch;
    now?: () => number;
    storage?: Storage;
    idle?: (run: () => void) => () => void;
  } = {},
): () => void {
  const key = base && browserBase(base);
  if (
    !key ||
    onLan(base) ||
    premeasured.has(key) ||
    holdsLink(rememberedLink(base, Date.now(), storage))
  )
    return () => undefined;
  premeasured.add(key);
  const controller = new AbortController();
  let done = false;
  const cancelIdle = idle(() => {
    void timeTransferUrl(
      `${base}/speed?bytes=${SPEED_PROBE_BYTES}`,
      fetchImpl,
      now,
      controller.signal,
    ).then((rate) => {
      done = true;
      if (controller.signal.aborted) return;
      if (rate) rememberLink(base, Math.round(rate), Date.now(), storage);
      else console.warn(`The link to ${base} could not be timed ahead of play.`);
    });
  });
  return () => {
    if (done) return;
    cancelIdle();
    controller.abort();
    premeasured.delete(key);
  };
}

/**
 * Whether den-remux at `base` is on the home network — a private IPv4 address or this machine, as the routes table's
 * LAN entry is — where there is no upload link between it and this browser to measure.
 */
export function onLan(
  base: string,
  page = globalThis.location?.href ?? 'https://den.invalid/',
): boolean {
  const host = new URL(base, page).hostname;
  return (
    host === 'localhost' ||
    /^(10|127)\.\d+\.\d+\.\d+$/.test(host) ||
    /^192\.168\.\d+\.\d+$/.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(host)
  );
}

/**
 * Which kind of address `base` is, for den-edge#234's startup-timing report: never the address itself, only
 * which of the three this is — `onLan`'s private ranges, a `.ts.net` tailnet name (`privateAddresses.ts`'s own
 * check), or public (the relay included: a public deployment's own origin).
 */
export function routeKind(
  base: string,
  page = globalThis.location?.href ?? 'https://den.invalid/',
): 'lan' | 'public' | 'tailnet' {
  if (onLan(base, page)) return 'lan';
  try {
    return new URL(base, page).hostname.toLowerCase().endsWith('.ts.net') ? 'tailnet' : 'public';
  } catch {
    return 'public';
  }
}

/**
 * The bits a second den-remux at `base` gets to this browser: its `/speed` timed by `linkRate`, until the end or
 * SPEED_READ_MS. Asked once per LINK_TTL_MS, sessions in between sharing the answer; null when it couldn't be timed.
 */
export function measureLink(
  base: string,
  fetchImpl: typeof fetch = fetch,
  now: () => number = () => performance.now(),
): Promise<number | null> {
  const kept = links.get(base);
  if (kept && now() - kept.at < LINK_TTL_MS) return kept.rate;
  const rate = timeTransfer(base, fetchImpl, now);
  links.set(base, { at: now(), rate });
  return rate;
}

async function timeTransfer(
  base: string,
  fetchImpl: typeof fetch,
  now: () => number,
): Promise<number | null> {
  return timeTransferUrl(`${base}/speed?bytes=${SPEED_PROBE_BYTES}`, fetchImpl, now);
}

/** The rate `url` delivers at; null when it couldn't be timed, or `signal` gave up on it. */
async function timeTransferUrl(
  url: string,
  fetchImpl: typeof fetch,
  now: () => number,
  signal?: AbortSignal,
): Promise<number | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SPEED_DEADLINE_MS);
  const giveUp = () => controller.abort();
  signal?.addEventListener('abort', giveUp, { once: true });
  const chunks: [number, number][] = [];
  try {
    const separator = url.includes('?') ? '&' : '?';
    const speedUrl = url.includes('bytes=') ? url : `${url}${separator}bytes=${SPEED_PROBE_BYTES}`;
    const res = await fetchImpl(speedUrl, {
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!res.ok || !res.body) return null;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const at = now();
      chunks.push([at, value.byteLength]);
      if (at - chunks[0]![0] >= SPEED_READ_MS) {
        void reader.cancel();
        break;
      }
    }
  } catch {
    // Given up on, or cut off: what arrived before still says something.
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', giveUp);
  }
  if (signal?.aborted) return null;
  return linkRate(chunks);
}

/**
 * The `maxBitrate` a session at `base` asks for: the measured link as it is, away from home — den-remux keeps its own
 * headroom under it (`LINK_HEADROOM` there); undefined at home, and wherever the link couldn't be measured —
 * den-remux then picks as it always has. A link remembered in this browser (`rememberedLink`) is taken as it is.
 */
export async function linkLimit(
  base: string,
  fetchImpl: typeof fetch = fetch,
  now?: () => number,
  storage = linkStorage(),
): Promise<number | undefined> {
  if (onLan(base)) return undefined;
  const kept = rememberedLink(base, Date.now(), storage);
  if (holdsLink(kept)) return kept?.maxBitrate;
  const rate = await measureLink(base, fetchImpl, now);
  // A lowered link that has lapsed stands where the probe fails: the last word on the link is still its word.
  if (!rate) return kept?.maxBitrate;
  // A probe is one short transfer and reads low over a long route; the sessions behind it keep their say, so a
  // probe replacing a lapsed link neither forgets them nor lands below what they vouch for.
  const limit = Math.max(Math.round(rate), vouchedLink(kept?.recent) ?? 0);
  rememberLink(base, limit, Date.now(), storage, false, kept?.recent);
  return limit;
}

/** Let this browser in with its key: true, false for a key den-remux doesn't know, null when it can't be reached. */
export async function login(
  key: string,
  fetchImpl: typeof fetch = fetch,
  base = '/remux',
): Promise<boolean | null> {
  try {
    const res = await fetchImpl(`${base}/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key }),
    });
    if (res.ok) {
      const token = res.headers.get('x-den-browser-token');
      if (token) browserTokens.set(browserBase(base), token);
      else browserTokens.delete(browserBase(base)); // an older server still sets its same-origin cookie
      return true;
    }
    forgetRefusedToken(base, res);
    return res.status === 401 ? false : null;
  } catch {
    return null;
  }
}

/**
 * What den-remux said of each install offered as den-subtitles' — taken, or refused — so a later session offers the
 * one it took first and never one it refused: each refusal is a request, and new sessions are rate-limited.
 */
const subtitleVerdicts = new Map<string, boolean>();

/** Forget those verdicts (tests). */
export function forgetSubtitles(): void {
  subtitleVerdicts.clear();
}

/**
 * The languages a session asks for, most wanted first, as ISO 639-1: Settings › Playback's audio language — or, left
 * on Original, the title's own — then this browser's; and the subtitle setting's language alone, or none where
 * subtitles are off.
 */
/** den-remux builds at most this many subtitle renditions for a session (its own `MAX_SUBTITLE_LANGS`). */
const MAX_SUBTITLE_LANGUAGES = 4;

export function wantedLanguages(
  prefs: { audio?: string; subtitle?: string; shownSubtitles?: readonly string[] },
  original: string | undefined,
  browser: readonly string[],
  audible?: string,
): Pick<Want, 'audio' | 'subtitleLanguages'> {
  const base = (tag: string) => tag.split('-')[0]!.toLowerCase();
  // The language heard in the session a replacement takes over from leads, so another release keeps it where it has
  // that track; the preference, original and browser languages stay behind it for a release that lacks it.
  const first = audible ? canonicalLanguage(audible) : (prefs.audio ?? original);
  const behind = audible ? [prefs.audio ?? original] : [];
  // The preferred language leads so it is first among what den-remux offers (`subs::plan` guarantees it, and
  // English right behind it, a place) — but no rendition ever comes up unasked: every one of them is
  // DEFAULT=NO, and it is `pickSubtitleTrack`, not this list's order, that decides what shows without the
  // viewer choosing.
  //
  // Asking for more than one is what gives the player a picker at all: a single rendition would be a choice
  // with nothing to switch to and no Off. And languages are asked for even when the subtitle setting is unset,
  // or "no preferred language" would keep meaning "no subtitles offered", which is not the same thing and is
  // not what the setting says.
  const wanted = [
    ...(prefs.subtitle ? [prefs.subtitle] : []),
    ...(prefs.shownSubtitles ?? []),
    ...browser,
  ];
  return {
    audio: [
      ...new Set(
        [...(first ? [first] : []), ...behind.filter((tag): tag is string => !!tag), ...browser]
          .map(base)
          .filter(Boolean),
      ),
    ],
    subtitleLanguages: [...new Set(wanted.map(base).filter(Boolean))].slice(
      0,
      MAX_SUBTITLE_LANGUAGES,
    ),
  };
}

/**
 * ISO 639-2/B and 639-2/T codes a release may tag a track with, to their ISO 639-1 equivalent: a subtitle
 * rendition's own `language` is already ISO 639-1 (den-remux's `subs::plan` canonicalizes it there before this
 * page ever sees it), but the audio track actually playing is reported as the file tagged it
 * (`Session.audioTracks[].language`), which a Matroska release names the long way as often as the short.
 * Mirrors den-remux's own `lang::canonical` table just far enough to compare the two.
 */
const ISO_639_2: Readonly<Record<string, string>> = {
  eng: 'en',
  fin: 'fi',
  swe: 'sv',
  nor: 'no',
  nob: 'no',
  nno: 'no',
  dan: 'da',
  ice: 'is',
  isl: 'is',
  ger: 'de',
  deu: 'de',
  fre: 'fr',
  fra: 'fr',
  spa: 'es',
  ita: 'it',
  por: 'pt',
  dut: 'nl',
  nld: 'nl',
  pol: 'pl',
  cze: 'cs',
  ces: 'cs',
  slo: 'sk',
  slk: 'sk',
  hun: 'hu',
  rum: 'ro',
  ron: 'ro',
  bul: 'bg',
  hrv: 'hr',
  srp: 'sr',
  slv: 'sl',
  gre: 'el',
  ell: 'el',
  tur: 'tr',
  rus: 'ru',
  ukr: 'uk',
  est: 'et',
  lav: 'lv',
  lit: 'lt',
  ara: 'ar',
  heb: 'he',
  per: 'fa',
  fas: 'fa',
  hin: 'hi',
  tam: 'ta',
  tel: 'te',
  jpn: 'ja',
  kor: 'ko',
  chi: 'zh',
  zho: 'zh',
  tha: 'th',
  vie: 'vi',
  ind: 'id',
  may: 'ms',
  msa: 'ms',
};

/**
 * `tag`'s primary subtag as ISO 639-1, as far as this needs to compare one: a known 639-2 code mapped, else the
 * subtag itself, lower-cased — already what a subtitle rendition's `language` and a BCP-47 browser tag are, so
 * only an audio track's own tag ever actually needs the mapping.
 */
export function canonicalLanguage(tag: string): string {
  const primary = tag.split(/[-_]/)[0]!.toLowerCase();
  return ISO_639_2[primary] ?? primary;
}

type SubtitleTrack = NonNullable<Session['subtitles']>[number];

const unknownSubtitleLanguage = (tag: string): boolean => {
  const language = canonicalLanguage(tag);
  return !language || language === 'und' || language === 'unknown';
};

export function subtitleLanguagesMatch(
  left: string | null | undefined,
  right: string | null,
): boolean {
  if (right === null) return false;
  const a = canonicalLanguage(left ?? '');
  const b = canonicalLanguage(right);
  return a === b || (unknownSubtitleLanguage(a) && unknownSubtitleLanguage(b));
}

/** Apply Settings' picker visibility without hiding untagged tracks that the viewer may need to identify by name. */
export function visibleSubtitleTracks(
  tracks: readonly SubtitleTrack[],
  shownLanguages: readonly string[] | undefined,
  choice: string | null = null,
  maxPerLanguage = 0,
): SubtitleTrack[] {
  const shown = shownLanguages?.length ? new Set(shownLanguages.map(canonicalLanguage)) : undefined;
  const chosen = preferredSubtitleTrack(tracks, choice);
  const counts: Record<string, number> = {};
  return tracks.filter((track) => {
    if (
      track !== chosen &&
      shown &&
      !unknownSubtitleLanguage(track.language) &&
      !shown.has(canonicalLanguage(track.language))
    )
      return false;
    if (maxPerLanguage <= 0 || track.source !== 'opensubtitles') return true;
    const language = track.language.toLowerCase().split('-')[0] ?? track.language;
    const count = counts[language] ?? 0;
    counts[language] = count + 1;
    return track === chosen || count < maxPerLanguage;
  });
}

/** The row a choice names: its exact identity, else the first row of the language it names. */
export function preferredSubtitleTrack(
  tracks: readonly SubtitleTrack[],
  choice: string | null,
): SubtitleTrack | undefined {
  if (choice === null) return undefined;
  const exact = tracks.find((track) => (track.value ?? track.language) === choice);
  if (exact) return exact;
  return tracks.find((track) => subtitleLanguagesMatch(track.language, choice));
}

/** A row's roles, as far as its name says them: Remux and OpenSubtitles carry no flags to the page. */
const named = (track: SubtitleTrack, pattern: RegExp): boolean => pattern.test(track.name);
const FORCED = /\b(?:forced|foreign[ -]parts?)\b/i;
const HEARING_IMPAIRED = /\b(?:sdh|hearing[ -]impaired)\b/i;
const COMMENTARY = /\bcommentary\b/i;

interface SubtitlePick {
  outcome: 'pick' | 'pending' | 'settled';
  source?: 'embedded' | 'external';
  index?: number;
}

/**
 * The row to turn on by den-core's `subtitle_pick`, the Apple apps' rule: `language` is the one asked for (Settings',
 * or the one a replacement session keeps), absent for the automatic choice; `viewer` the viewer's languages, the first
 * deciding; `audio` the language heard, an untagged one being the title's `original`; `filename` the release's file
 * name, which decides what an untagged own row is (English unless the name names another language). Over a dub that
 * is the forced track; over audio in the viewer's own language, none. An OpenSubtitles row is a download, every other
 * row the stream's own. Needs the deferred policy module (`ensureDeferredSyncPolicy`).
 */
export function pickSubtitleTrack(
  tracks: readonly SubtitleTrack[],
  want: {
    language?: string;
    viewer: readonly string[];
    audio?: string | null;
    original?: string;
    filename?: string;
  },
): SubtitleTrack | undefined {
  const own = tracks.filter((track) => track.source !== 'opensubtitles');
  const downloaded = tracks.filter((track) => track.source === 'opensubtitles');
  const answer = syncPolicy<SubtitlePick>({
    op: 'subtitle_pick',
    language: want.language ?? null,
    explicit: want.language !== undefined,
    viewer: want.viewer,
    audio: want.audio ?? null,
    original: want.original ?? null,
    embedded: own.map((track) => ({
      language: track.language,
      forced: named(track, FORCED),
      hearing_impaired: named(track, HEARING_IMPAIRED),
      commentary: named(track, COMMENTARY),
    })),
    external: downloaded.map((track) => ({
      language: track.language,
      partial: named(track, FORCED),
      hash_match: track.hashMatch === true,
    })),
    // Every row arrives with the session: there is no later lookup to wait for.
    settled: true,
    filename: want.filename ?? null,
  });
  if (answer.outcome !== 'pick' || answer.index === undefined) return undefined;
  return (answer.source === 'external' ? downloaded : own)[answer.index];
}

/**
 * A session at den-remux on `base` (`findRemux`); its playlist comes back as a URL this page can play. `lookup` finds
 * this browser's IPv4 address when den-edge asks for it.
 */
export async function startSession(
  want: Want,
  fetchImpl: typeof fetch = relayFetch,
  base = '/remux',
  lookup: () => Promise<string | undefined> = () => ipv4Hint(),
  signal?: AbortSignal,
): Promise<Session | Refused> {
  // `title` and `subtitleTrack` are for Hearth's playback route alone, which takes them out before Remux reads the
  // rest. Remux's own session route refuses a field it doesn't know, so sending them here failed the session (a 400
  // the player could only call "unreachable").
  const {
    subtitles,
    subtitleLanguages,
    title: _title,
    subtitleTrack: _subtitleTrack,
    ...fields
  } = want;
  const offered = subtitles
    .filter((install) => subtitleVerdicts.get(install) !== false)
    .sort(
      (a, b) => Number(subtitleVerdicts.get(b) === true) - Number(subtitleVerdicts.get(a) === true),
    );
  const candidates: (string | undefined)[] = subtitleLanguages.length
    ? [...offered, undefined]
    : [undefined];
  for (const candidate of candidates) {
    const body = candidate ? { ...fields, subtitles: candidate, subtitleLanguages } : fields;
    let res: Response;
    try {
      const deadline = AbortSignal.timeout(REMUX_ANSWER_MS);
      res = await fetchImpl(`${base}/session`, {
        method: 'POST',
        headers: browserHeaders(base),
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      });
    } catch {
      return { failure: 'unreachable' };
    }
    if (res.status === 201) {
      let session: Session;
      try {
        session = (await res.json()) as Session;
      } catch {
        // A body cut off, or past the deadline: nothing to play, and the same answer as no answer.
        return { failure: 'unreachable' };
      }
      // den-edge#234's step 0: den-remux's own resolve/open/init timing, read back for the startup-timing report.
      session.startupTiming = res.headers.get('server-timing') ?? undefined;
      // Only ever `den_subtitles`, and only when this exact session was opened with one: this says nothing about
      // whether a subtitle is actually showing (the player's own choice, `subtitleChoice`), only where this
      // session's own track would come from if one is. The player fills in `release` itself once it knows that.
      session.subtitleSource = candidate ? 'den_subtitles' : undefined;
      if (candidate) subtitleVerdicts.set(candidate, true);
      // den-remux answers with an absolute path on its own host; on another origin it needs that host in front.
      const mediaBase =
        session.publicBase ??
        (/^https?:/.test(base) ? base : __DEN_TV_API_ORIGIN__ ? serviceOrigin() : undefined);
      return mediaBase
        ? {
            ...session,
            playlist: new URL(session.playlist, mediaBase).href,
            speed: session.speed ? new URL(session.speed, mediaBase).href : undefined,
            lanPlaylist: session.lanBase
              ? new URL(session.playlist, session.lanBase).href
              : undefined,
          }
        : session;
    }
    forgetRefusedToken(base, res);
    const error = await errorCode(res);
    if (error === 'bad_subtitles' && candidate) {
      subtitleVerdicts.set(candidate, false); // not den-subtitles: the next, or none
      continue;
    }
    // den-edge sees this page over IPv6 and asks for its IPv4 address. Looked up only now, so a page it sees over
    // IPv4 never makes that third-party request; asked again once, as a page with no address when none was found.
    if (error === 'ipv4_hint_wanted' && !want.ipv4Hint && !want.noHint) {
      const address = signal
        ? await new Promise<string | undefined>((resolve, reject) => {
            const stopped = () => resolve(undefined);
            if (signal.aborted) return stopped();
            signal.addEventListener('abort', stopped, { once: true });
            void lookup().then(
              (found) => {
                signal.removeEventListener('abort', stopped);
                resolve(found);
              },
              (cause) => {
                signal.removeEventListener('abort', stopped);
                reject(cause);
              },
            );
          })
        : await lookup();
      if (signal?.aborted) return { failure: 'unreachable' };
      const again: Want = address ? { ...want, ipv4Hint: address } : { ...want, noHint: true };
      return startSession(again, fetchImpl, base, lookup, signal);
    }
    // Past den-edge's cap on distinct reported addresses: asked once more as a page that reported none.
    if (error === 'hint_limit' && want.ipv4Hint) {
      return startSession(
        { ...want, ipv4Hint: undefined, noHint: true },
        fetchImpl,
        base,
        lookup,
        signal,
      );
    }
    // A zero fallback here means "it named nothing", which is the caller's own interval rather than
    // a wait of no time at all.
    const named = retryAfterMs(res, 0) || undefined;
    return {
      failure: failureOf(res.status, error, !!sharedInstallOf(want.scout)),
      httpStatus: res.status,
      ...(named ? { retryMs: named } : {}),
    };
  }
  return { failure: 'unreachable' };
}

/**
 * What is playing, as the player names it: the release, and — where den-remux couldn't send it as it is — what it
 * came down to, so a converted 4K remux doesn't pass for the 4K it says on the tin.
 */
export function describeRelease(session: Session): string {
  const { converted, release } = releaseParts(session);
  return converted ? `${release} · converted here to ${converted}` : release;
}

/**
 * The same, in its two parts: what den-remux brought the release down to — absent when it sent the release as it
 * is — and the release itself, so the player can lead with what plays and leave the rest quieter.
 */
export function releaseParts(session: Session): { converted?: string; release: string } {
  const video = session.video;
  const release = session.release.label;
  if (!video?.transcoded) return { release };
  const size = video.height ? `${video.height}p ` : '';
  return { converted: `${size}H.264${video.tonemapped ? ' SDR' : ''}`, release };
}

/**
 * What the session carries of a playing track with more channels than that — "Stereo" for surround converted to two
 * channels, "5.1" for a 7.1 track folded to 5.1 — so the player can say so rather than leave it to pass for a fault.
 * Null when the session carries the track's own layout, or den-remux doesn't say.
 */
export function downmixLabel(session: Session): string | null {
  const track = session.audioTracks[session.audioTrack];
  if (!track || session.audioChannels === undefined || session.audioChannels >= track.channels)
    return null;
  return session.audioChannels <= 2 ? 'Stereo' : '5.1';
}

/** Whether this browser plays a release: as it is, after a conversion, or not at all. */
export type Plays = 'yes' | 'convert' | 'no';

/** A release den-remux could play, as it lists them: never a URL. */
export interface Release {
  label: string;
  filename: string;
  size?: number | null;
  /** den-remux's verdict for the claims it was sent; `yes` from a den-remux that gives none. */
  plays: Plays;
  /** A short reason for a `convert` or `no`, when den-remux gives one. */
  why?: string;
  /** Hearth-localized display copy and neutral readiness, present only for source-presentation-v1. */
  description?: string;
  readiness?: 'ready' | 'preparing' | 'unavailable' | 'unknown';
}

/** What a browser decodes, as the session request states it: den-remux judges each release against it. */
export type Claims = Pick<Want, 'videoCodecs' | 'playable'>;

/** The `videoCodecs` a browser's `playable` claims stand for: `h264`, and `hevc` when it decodes it. */
export function videoCodecsOf(can: Playable): string[] {
  return can.hevcMain || can.hevcMain10 ? ['h264', 'hevc'] : ['h264'];
}

/**
 * The releases den-remux could play for a title, in the order it would try them, so the player can pick one by
 * `filename`; null when it can't say. Given the browser's `claims` it also says which of them play here (`plays`).
 */
export async function listReleases(
  title: Pick<Want, 'imdb' | 'season' | 'episode' | 'scout'>,
  fetchImpl: typeof fetch = relayFetch,
  base = '/remux',
  claims?: Claims,
): Promise<Release[] | null> {
  try {
    const res = await fetchImpl(`${base}/releases`, {
      method: 'POST',
      headers: browserHeaders(base),
      body: JSON.stringify(claims ? { ...title, ...claims } : title),
      signal: AbortSignal.timeout(REMUX_ANSWER_MS),
    });
    forgetRefusedToken(base, res);
    if (!res.ok) return null;
    const releases = ((await res.json()) as { releases?: unknown }).releases;
    if (!Array.isArray(releases)) return null;
    return releases
      .filter(
        (r): r is Record<string, unknown> & { label: string; filename: string } =>
          typeof r?.label === 'string' && typeof r?.filename === 'string',
      )
      .map(({ plays, why, ...release }) => ({
        ...(release as Omit<Release, 'plays' | 'why'>),
        plays: plays === 'no' || plays === 'convert' ? plays : 'yes',
        ...(typeof why === 'string' && why ? { why } : {}),
      }));
  } catch {
    return null;
  }
}

/**
 * Whether the cast page plays this session, and so owns its report and its end. It is on the public media address,
 * which this page's `connect-src` does not name: a report or a DELETE from here is refused before it leaves the
 * browser. The cast page may connect there, and sends both itself (web/cast/src/main.ts).
 */
export function playedInCastPage(session: Session): boolean {
  return Boolean(session.castOrigin && session.publicBase);
}

/**
 * End the session, so it stops counting against den-remux's cap — sent even as the page goes away. Not one the cast
 * page plays: that page ends it as its frame is removed.
 *
 * A beacon survives an actual page unload more reliably than a keepalive fetch, and — a plain POST with no custom
 * headers — needs no CORS preflight either, where DELETE always does cross-origin. Beacon is POST-only, so
 * den-remux's `/end` is the beacon-compatible twin of its `DELETE`; the keepalive `DELETE` remains the fallback
 * for a browser with no `sendBeacon` (or whose call to it failed outright).
 */
export interface TerminalEvidence {
  positionSeconds: number;
  durationSeconds: number;
  completed: boolean;
}

export function endSession(
  session: Session,
  fetchImpl: typeof fetch = fetch,
  evidence?: TerminalEvidence,
  /**
   * The session's last playback report (`Watcher.stop`): den-remux answers a report for an ended session 410, and two
   * requests sent one after the other are not served in that order, so the end goes once that was answered. Left out
   * for a page that is going away, which has no time to wait.
   */
  after?: Promise<void>,
): void {
  if (session.neutral) {
    session.dispose?.();
    session.neutral.close();
    return;
  }
  if (session.external) {
    session.dispose?.();
    if (!session.control?.end) return;
  }
  if (playedInCastPage(session)) return;
  const base = session.control?.end ?? session.playlist.replace(/\/master\.m3u8$/, '');
  const body = evidence ? JSON.stringify(evidence) : '';
  const beaconBody = evidence ? new Blob([body], { type: 'application/json' }) : body;
  // A beacon is always sent with credentials, which a media listener answering `Access-Control-Allow-Origin: *`
  // refuses: Chrome blocked every `/end` to the public media address, and those sessions held their slot until idle.
  // The session's signed path is its whole authority, so another origin is sent no cookie: an uncredentialed
  // keepalive POST, which a wildcard answer does allow and which outlives the page as a beacon does.
  const crossOrigin = crossOriginUrl(base);
  const send = () => {
    if (!crossOrigin && globalThis.navigator?.sendBeacon?.(`${base}/end`, beaconBody)) return;
    if (evidence || crossOrigin) {
      void fetchImpl(`${base}/end`, {
        method: 'POST',
        ...(evidence ? { headers: { 'content-type': 'application/json' } } : {}),
        body,
        keepalive: true,
        ...(crossOrigin ? { credentials: 'omit' as const } : {}),
      }).catch(() => undefined);
      return;
    }
    void fetchImpl(base, {
      method: 'DELETE',
      keepalive: true,
    }).catch(
      () => undefined, // it ends on its own once idle
    );
  };
  if (after) void after.then(send);
  else send();
}

/**
 * A paused viewer's own "still here" (`POST …/heartbeat`): den-remux frees a session's slot soon after its last
 * request once nothing has served a segment in a while, which would otherwise mistake a deliberate pause for a
 * closed tab. Player.svelte sends this on an interval while paused — never while actually playing, where the
 * segment requests playback itself makes already say so. Not for a session the cast page plays, which has no
 * pause of this page's own to protect: its own frame, not this one, is what would go away.
 */
export function sendHeartbeat(
  session: Session,
  fetchImpl: typeof fetch = fetch,
  onExpired?: () => void,
): void {
  if (session.external) return;
  if (session.neutral) {
    void session.neutral.heartbeat?.().then((status) => {
      if (status === 'expired') onExpired?.();
    });
    return;
  }
  if (playedInCastPage(session)) return;
  const url =
    session.control?.heartbeat ?? session.playlist.replace(/\/master\.m3u8$/, '/heartbeat');
  void fetchImpl(url, { method: 'POST' }).catch(() => undefined);
}

/**
 * Ask den-edge to open the public media listener again for a session this browser already plays, from whatever
 * address it has now: a viewer who moved from Wi-Fi to mobile mid-film arrives from one the listener never let in,
 * and its segments are dropped until it is. The session's signed playlist is what proves it is this browser's, and
 * `scout` names the install it was started with, so a guest's call carries that grant. Asked again with this
 * browser's IPv4 address when den-edge sees it over IPv6 and wants one, as a session start is. `wide` carries a
 * session start's `wideListener`. Whether it opened; nothing to ask for a session with no public address.
 */
export async function reassertGrant(
  session: Session,
  scout?: string,
  fetchImpl: typeof fetch = relayFetch,
  base = '/remux',
  lookup: () => Promise<string | undefined> = () => ipv4Hint(),
  wide: Pick<Want, 'wideListener'> = {},
): Promise<boolean> {
  if (!session.publicBase) return true;
  let playlist: string;
  try {
    playlist = new URL(session.playlist).pathname;
  } catch {
    return false;
  }
  const ask = (extra: Record<string, unknown> = {}) =>
    fetchImpl(`${base}/grant`, {
      method: 'POST',
      headers: browserHeaders(base),
      body: JSON.stringify({ playlist, ...(scout ? { scout } : {}), ...wide, ...extra }),
    });
  try {
    let res = await ask();
    if (res.status === 428 && (await errorCode(res)) === 'ipv4_hint_wanted') {
      const address = await lookup();
      res = await ask(address ? { ipv4Hint: address } : { noHint: true });
    }
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Tell den-remux this browser couldn't play the session — its MediaError code (0 for hls.js) and message — for its
 * log: the browser's verdict is otherwise seen by nobody. A beacon, so it goes even as the page closes. Not for a
 * session the cast page plays, which reports its own failures and its stats.
 */
export function reportFailure(
  session: Session,
  code: number,
  message: string,
  fetchImpl: typeof fetch = fetch,
): void {
  if (session.neutral || session.external || playedInCastPage(session)) return;
  const url = session.control?.report ?? session.playlist.replace(/\/master\.m3u8$/, '/report');
  const body = JSON.stringify({ code, message: message.slice(0, 200) });
  // Never a (credentialed) beacon to another origin: see `endSession`.
  const crossOrigin = crossOriginUrl(url);
  if (!crossOrigin && globalThis.navigator?.sendBeacon?.(url, body)) return;
  void fetchImpl(url, {
    method: 'POST',
    body,
    keepalive: true,
    ...(crossOrigin ? { credentials: 'omit' as const } : {}),
  }).catch(() => undefined);
}

/** Whether `url` is absolute and on another origin than this page. */
function crossOriginUrl(url: string): boolean {
  return /^https?:\/\//.test(url) && new URL(url).origin !== globalThis.location?.origin;
}

/**
 * Whether this session's bytes have stopped arriving, rather than the player having refused them.
 *
 * `MediaError 3` is reported for both. On Apple's native player the page never sees the segment responses at
 * all, so a dead release and an undecodable one are indistinguishable from here — and the retry that asks for
 * less (`withoutRefused`) is then spent converting a picture that cannot be fetched, on a box that converts
 * one session at a time. Measured 2026-09-16: four refusals read as a codec fault were every one of them a
 * source that had stopped answering.
 *
 * den-remux answers `502 source_failed` for a segment once its job has failed `MAX_FAILURES` times. Ask for
 * the segment the player is stalled on, which is why `at` is required: asking for the first one instead
 * starts a fresh job at the beginning of the film, and that answers about a part of the stream nobody is
 * watching — with a 200.
 *
 * False for anything unclear, a network this browser cannot reach included. Not knowing must never read as a
 * dead release, because the cost of that mistake is refusing a title that would have played.
 */
export async function sourceFailed(
  session: Session,
  at: number,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  if (session.external) return false;
  return (await segmentAnswer(session, at, fetchImpl))?.status === 502;
}

/**
 * How den-remux answers for the segment at `at` (`sourceFailed`): its status, and how long it took to start
 * answering — a segment it is still making takes as long as that does. Undefined for anything unclear.
 */
export async function segmentAnswer(
  session: Session,
  at: number,
  fetchImpl: typeof fetch = fetch,
  deadlineMs = REMUX_ANSWER_MS,
): Promise<{ status: number; ms: number } | undefined> {
  if (session.external) return undefined;
  // One deadline for the whole check: past it, not knowing is the answer.
  const signal = AbortSignal.timeout(deadlineMs);
  try {
    const master = new URL(session.playlist, globalThis.location?.href ?? 'https://den.invalid/');
    const masterAnswer = await fetchImpl(master.href, { signal });
    if (masterAnswer.status === 410 || masterAnswer.status === 502)
      return { status: masterAnswer.status, ms: 0 };
    const variant = (await masterAnswer.text())
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line && !line.startsWith('#'));
    if (!variant) return undefined;
    const media = new URL(variant, master);
    const mediaAnswer = await fetchImpl(media.href, { signal });
    if (mediaAnswer.status === 410 || mediaAnswer.status === 502)
      return { status: mediaAnswer.status, ms: 0 };
    const lines = (await mediaAnswer.text()).split('\n').map((line) => line.trim());
    let start = 0;
    let stalled: string | undefined;
    for (const [index, line] of lines.entries()) {
      if (!line.startsWith('#EXTINF:')) continue;
      const uri = lines[index + 1];
      const span = Number.parseFloat(line.slice('#EXTINF:'.length)) || 0;
      if (uri && !uri.startsWith('#') && at < start + span) {
        stalled = uri;
        break;
      }
      start += span;
    }
    if (!stalled) return undefined;
    const asked = Date.now();
    const answer = await fetchImpl(new URL(stalled, media).href, { cache: 'no-store', signal });
    // The body is never read: a segment is tens of megabytes and the status is the whole answer.
    void answer.body?.cancel();
    return { status: answer.status, ms: Date.now() - asked };
  } catch {
    return undefined;
  }
}

async function errorCode(res: Response): Promise<string | undefined> {
  try {
    const error = ((await res.json()) as { error?: unknown }).error;
    return typeof error === 'string' ? error : undefined;
  } catch {
    return undefined;
  }
}

function failureOf(status: number, error: string | undefined, shared: boolean): Failure {
  if (status === 401) return 'login';
  // A shared library's access ran out (`grant_expired`): not a fault of the player.
  if (status === 410 && error === 'grant_expired') return 'ended';
  if (status === 404 && error === 'no_copy') return 'noCopy';
  if (status === 404 && error === 'no_fitting_copy') return 'noFit';
  // A revoked or unknown grant is a plain 404 from its `~<gid>` base, which reads like a title with no release —
  // den-remux's own answer for that names itself.
  if (status === 404) return shared && error !== 'no_playable_release' ? 'ended' : 'none';
  // Told apart from a genuinely full server: nothing of this browser's or install's own is live yet to make
  // room by ending, since its last attempt hasn't finished opening.
  if (status === 429 && error === 'starting_already') return 'starting';
  if (status === 429) return 'busy';
  if (error === 'transcode_unavailable') return 'transcode';
  // The session has no public address to hand this network.
  if (status === 503 && error === 'public_media_unavailable') return 'public';
  if (status === 503 && error === 'public_media_ipv6') return 'ipv6';
  if (status === 503 && error === 'public_media_cast') return 'cast';
  return 'unreachable';
}
