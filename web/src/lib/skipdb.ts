// SkipDB's intro/recap/outro segments, as den-edge keeps them (`/skipdb/<tt…>[/<season>/<episode>]`).
//
// Asked of THIS origin, never of api.skipdb.tv: the policy served with the app names no third-party origin in
// `connect-src`, and widening it for one feature is a poor trade — while den-edge keeping the answer means one
// household's first play warms it for every later viewer and every other browser.
//
// Plain `fetch`, not `relayFetch`: SkipDB's read API takes no key and den-edge's route asks for no membership,
// so there is no household credential to attach. `/skipdb/` is deliberately absent from that module's relayed
// allow-list for the same reason — the list is a security boundary, and a path belongs on it only when a
// credential must travel with it.

export type SkipKind = 'intro' | 'recap' | 'outro' | 'preview';

export interface SkipSegment {
  kind: SkipKind;
  /** Seconds, so they line up with the video's `currentTime`. SkipDB reports milliseconds. */
  start: number;
  end: number;
  /** SkipDB's 0…1 confidence for the segment; 1 where it says nothing. */
  confidence: number;
}

/** What a Skip button says for each kind — the same words the Apple TV uses. `Button` translates them (`i18n.phrase`). */
export const SKIP_LABEL: Record<SkipKind, string> = {
  intro: 'Skip Intro',
  recap: 'Skip Recap',
  outro: 'Skip Credits',
  preview: 'Skip Preview',
};

/** Intro and recap win a tie over a preview, as on the TV; they do not overlap in practice. */
const KINDS: SkipKind[] = ['intro', 'recap', 'outro', 'preview'];

/**
 * The confidence an automatic skip needs.
 *
 * SkipDB scores a segment by how well its community times fit THIS encode: 0.9 where the runtime matched
 * exactly, 0.82 where it was within about ten seconds and the times were shifted to fit, and 0.75 where no
 * runtime was sent and the times are the reference encode's, unadjusted. A button offering a skip a few seconds
 * off costs a press; jumping there unasked costs the viewer the end of the episode. The tvOS app draws the line
 * in the same place (`SkipSegment.autoSkipConfidence`), and the two must agree or the same release behaves
 * differently on the TV and in the browser.
 */
export const AUTO_SKIP_CONFIDENCE = 0.8;

/** Whether this segment may be skipped without the viewer asking. Below the bar it still offers its button. */
export const canAutoSkip = (segment: SkipSegment): boolean =>
  segment.confidence >= AUTO_SKIP_CONFIDENCE;

/**
 * How long an automatic skip waits, visibly, before it seeks: the Apple TV's `PlayerModel.autoSkipCountdown`.
 * Long enough to refuse a bad boundary through ordinary playback interaction, short enough not to slow an intro.
 */
export const AUTO_SKIP_GRACE_MS = 8_000;

/**
 * How close to the runtime a skip may land before it is taken as the end of the title instead: the Apple apps'
 * `AutoSkipPolicy.toEndSlack`. Credits that run that close to the end finish the title (`skipTarget`).
 */
export const SKIP_TO_END_SLACK = 5;

/**
 * A skip at the very start of an item can be undone by the player's own opening scrub. One still inside its segment
 * `SKIP_RETRY_DELAY_MS` on is tried again, up to `SKIP_MAX_ATTEMPTS` within `SKIP_RETRY_WINDOW_MS`; after that, being
 * back in the segment means the viewer scrubbed there. The Apple apps' `AutoSkipPolicy` numbers.
 */
export const SKIP_RETRY_DELAY_MS = 2_000;
export const SKIP_RETRY_WINDOW_MS = 10_000;
export const SKIP_MAX_ATTEMPTS = 3;

/** The skips made of one kind this playback, on the monotonic clock: when the first and the latest, and how many. */
export interface SkipTries {
  readonly first: number;
  last: number;
  count: number;
}

/** Records a skip of `kind` at `now`, from the Skip button or the countdown alike. */
export function noteSkip(
  tries: Partial<Record<SkipKind, SkipTries>>,
  kind: SkipKind,
  now: number,
): void {
  const known = tries[kind];
  if (known) {
    known.last = now;
    known.count += 1;
  } else tries[kind] = { first: now, last: now, count: 1 };
}

/**
 * Where skipping `segment` goes: just past it, or `'finish'` when it runs to the end of the title. A seek to the last
 * frame is not served everywhere, so credits that reach the end take the natural-end path instead — which marks the
 * title watched and hands over to the next episode. An unknown runtime seeks to the segment's end.
 */
export const skipTarget = (segment: SkipSegment, duration: number): number | 'finish' =>
  duration <= 0
    ? segment.end
    : segment.end >= duration - SKIP_TO_END_SLACK
      ? 'finish'
      : Math.min(duration, segment.end);

/** An automatic skip the player has announced and not yet made. `deadline` is on a monotonic clock. */
export interface PendingAutoSkip {
  readonly segment: SkipSegment;
  readonly deadline: number;
}

const sameSegment = (a: SkipSegment, b: SkipSegment): boolean =>
  a.kind === b.kind && a.start === b.start && a.end === b.end;

/**
 * One progress tick of auto-skip, as the Apple apps' `AutoSkipPolicy.update` decides it: nothing, a countdown, or the
 * skip.
 *
 * `settled` is a kind this playback already skipped, cancelled or tried to auto-skip: scrubbing back into it, or
 * pausing during its countdown, leaves it to the Skip button. A segment below `AUTO_SKIP_CONFIDENCE` only ever
 * offers that button. Entering a segment (or a different one) starts its countdown; leaving it drops the countdown,
 * and coming back starts a new one. `now` is a monotonic clock (`performance.now()`), so a wall-clock change can
 * neither shorten nor extend the warning. The same `pending` is returned while it waits, so a caller can keep it.
 *
 * `tries` is what this kind already skipped (`noteSkip`): a skip the player undid is made again (`'skip'`) after
 * `SKIP_RETRY_DELAY_MS`, within the retry window and `SKIP_MAX_ATTEMPTS`, and is otherwise left alone.
 */
export function nextAutoSkip(
  enabled: boolean,
  active: SkipSegment | null,
  settled: boolean,
  pending: PendingAutoSkip | null,
  now: number,
  tries?: SkipTries,
): PendingAutoSkip | 'skip' | null {
  if (!enabled || !active || !canAutoSkip(active)) return null;
  if (tries)
    return tries.count < SKIP_MAX_ATTEMPTS &&
      now - tries.first < SKIP_RETRY_WINDOW_MS &&
      now - tries.last >= SKIP_RETRY_DELAY_MS
      ? 'skip'
      : null;
  if (settled) return null;
  if (!pending || !sameSegment(pending.segment, active))
    return { segment: active, deadline: now + AUTO_SKIP_GRACE_MS };
  return now >= pending.deadline ? 'skip' : pending;
}

/** The whole seconds a countdown shows: 8 when it starts, never 0 — the skip itself replaces the 1. */
export const autoSkipCountdown = (pending: PendingAutoSkip, now: number): number =>
  Math.max(1, Math.ceil((pending.deadline - now) / 1000));

/**
 * Whether a viewer's play/pause (`at` omitted) or seek to `at` cancels the countdown, as a Play/Pause or arrow press
 * does on the Apple TV. A seek that lands inside the segment means they are watching it; one that leaves it only
 * drops the countdown (`nextAutoSkip`), as scrubbing away does there.
 */
export const cancelsAutoSkip = (pending: PendingAutoSkip | null, at?: number): boolean =>
  !!pending && (at === undefined || (at >= pending.segment.start && at < pending.segment.end));

/**
 * The segment under the playhead, if any — what a Skip button should offer. An outro cannot be credits in the
 * front half of a title, so one starting there is ignored (button and auto-skip alike), and an outro is withheld
 * until the duration is known. An outro that runs to the end is offered only when `allowsEndSkip`, a next episode to
 * hand over to: skipping a finale's credits would only close the player. As the Apple apps'
 * `AutoSkipPolicy.active(in:chapters:time:duration:allowsEndSkip:)` does, minus its credits-chapter fallback: a browser
 * exposes no container chapters to stand in for a missing outro.
 */
export function activeAt(
  segments: readonly SkipSegment[],
  time: number,
  duration: number,
  allowsEndSkip: boolean,
): SkipSegment | null {
  const under =
    segments.find(
      (one) =>
        time >= one.start &&
        time < one.end &&
        (one.kind !== 'outro' || (duration > 0 && one.start >= duration / 2)),
    ) ?? null;
  return under &&
    (under.kind !== 'outro' || allowsEndSkip || under.end < duration - SKIP_TO_END_SLACK)
    ? under
    : null;
}

interface Answer {
  segments: SkipSegment[];
  /** Whether SkipDB named any segment at all, however it matched — see `fetchSkipSegments`. */
  named: boolean;
}

function parse(body: unknown): Answer {
  const raw = (body as { segments?: Record<string, unknown> } | null)?.segments;
  if (!raw || typeof raw !== 'object') return { segments: [], named: false };
  let named = false;
  const segments: SkipSegment[] = [];
  for (const kind of KINDS) {
    const one = raw[kind] as Record<string, unknown> | null | undefined;
    if (!one) continue;
    named = true;
    // `out-of-range` times are deliberately left unadjusted: SkipDB declined to fit them to this encode, so
    // acting on them would skip to the wrong place. Dropping them is what makes the retry below worth making.
    if (one.match === 'out-of-range') continue;
    const start = Number(one.start_ms);
    const end = Number(one.end_ms);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    const confidence = Number(one.confidence);
    segments.push({
      kind,
      start: start / 1000,
      end: end / 1000,
      confidence: Number.isFinite(confidence) ? confidence : 1,
    });
  }
  return { segments, named };
}

async function ask(path: string, signal: AbortSignal | undefined, fetchImpl: typeof fetch) {
  try {
    const res = await fetchImpl(path, { signal, headers: { accept: 'application/json' } });
    // A miss is a normal empty result, never an error: skip is an enhancement, not a required path. `settled` is
    // den-edge's word that no scan will change it (`skipdb.rs::detected`): scanned with nothing found, or no scan to
    // be had. A pending scan is never said, so only these two stop a re-ask (`recheckDue`).
    return {
      ...parse(res.ok ? ((await res.json()) as unknown) : null),
      settled: /^(none|unavailable)$/.test(res.headers.get('x-den-skipdb')!),
    };
  } catch {
    return null;
  }
}

/** What `fetchSkipSegments` found, and whether den-edge said no scan will add to it. */
export interface SkipAnswer {
  segments: SkipSegment[];
  settled: boolean;
}

/**
 * Whether this tick asks an episode's miss again, on the Apple TV's schedule (`refreshSkipSegmentsAfterScan`): 45 s
 * and 120 s after the first answer, while a scan den-edge started for this play may land, then once in the last 12
 * minutes — three re-asks at most. `made` is the re-asks made, `since` the seconds since the first answer and
 * `at`/`length` the playhead and runtime. The caller stops at any segments (remux keeps a scan's intro and credits as
 * one result, and a SkipDB answer is never remux's) and at a settled miss.
 */
export const recheckDue = (made: number, since: number, at: number, length: number): boolean =>
  made < 2 ? since >= (made ? 120 : 45) : made < 3 && length > 0 && at >= length - 720;

/**
 * The skip segments for what is playing, best aligned to this release.
 *
 * The runtime is sent because SkipDB aligns its community times to the encode you name. For an arbitrary
 * release that runtime is routinely more than ten seconds from the encode the community timed, and SkipDB then
 * answers `out-of-range` with the times unadjusted — which `parse` drops, leaving nothing. So an answer that
 * HELD segments and lost every one of them is asked again with no runtime, which returns the reference times as
 * `agnostic`: worth a button, and too uncertain to fire on their own (`canAutoSkip`).
 *
 * Only that case. A title SkipDB knows nothing about would otherwise be asked for twice every time it played.
 */
export async function fetchSkipSegments(
  imdb: string,
  {
    season,
    episode,
    durationSeconds,
    signal,
    fetchImpl = fetch,
  }: {
    season?: number;
    episode?: number;
    durationSeconds?: number;
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<SkipAnswer> {
  const episodePath = season !== undefined && episode !== undefined ? `/${season}/${episode}` : '';
  const base = `/skipdb/${encodeURIComponent(imdb)}${episodePath}`;
  const runtime =
    durationSeconds && Number.isFinite(durationSeconds) && durationSeconds > 0
      ? Math.round(durationSeconds)
      : undefined;

  const aligned = await ask(runtime ? `${base}?duration=${runtime}` : base, signal, fetchImpl);
  const settled = !!aligned?.settled;
  if (aligned?.segments.length || !runtime || !aligned?.named)
    return { segments: aligned?.segments ?? [], settled };
  return { segments: (await ask(base, signal, fetchImpl))?.segments ?? [], settled };
}
