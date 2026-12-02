import { describe, expect, it } from 'vitest';
import {
  activeAt,
  AUTO_SKIP_GRACE_MS,
  autoSkipCountdown,
  canAutoSkip,
  cancelsAutoSkip,
  fetchSkipSegments,
  nextAutoSkip,
  noteSkip,
  recheckDue,
  SKIP_LABEL,
  skipTarget,
  type PendingAutoSkip,
  type SkipKind,
  type SkipSegment,
  type SkipTries,
} from './skipdb';
import { sourcePhrases as spanish } from './messages/phrases/es';
import { sourcePhrases as swedish } from './messages/phrases/sv';

const segment = (over: Partial<SkipSegment> = {}): SkipSegment => ({
  kind: 'outro',
  start: 100,
  end: 200,
  confidence: 0.9,
  ...over,
});

/** SkipDB's own shape: milliseconds, and a `match` saying how well the times fit the encode we named. */
const body = (segments: Record<string, unknown>) => JSON.stringify({ segments });

const answering = (...bodies: string[]): { fetchImpl: typeof fetch; asked: string[] } => {
  const asked: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    asked.push(String(input));
    const next = bodies[Math.min(asked.length - 1, bodies.length - 1)] ?? '{}';
    return new Response(next, { status: 200 });
  };
  return { fetchImpl, asked };
};

describe('fetchSkipSegments', () => {
  it('reads milliseconds as seconds and names the episode and the runtime', async () => {
    const { fetchImpl, asked } = answering(
      body({
        intro: { start_ms: 61_000, end_ms: 91_000, match: 'exact', confidence: 0.93 },
        outro: { start_ms: 2_760_000, end_ms: 2_820_000, match: 'shifted', confidence: 0.82 },
      }),
    );
    const found = await fetchSkipSegments('tt0903747', {
      season: 1,
      episode: 1,
      durationSeconds: 2820,
      fetchImpl,
    });

    expect(found.segments.map((one) => [one.kind, one.start, one.end])).toEqual([
      ['intro', 61, 91],
      ['outro', 2760, 2820],
    ]);
    expect(asked[0]).toBe('/skipdb/tt0903747/1/1?duration=2820');
  });

  /**
   * The release is usually not the encode SkipDB's community timed, and it answers `out-of-range` then — times
   * it deliberately leaves unadjusted. Dropping them used to mean no button and nothing to say why.
   */
  it('asks again without the runtime when everything came back out-of-range', async () => {
    const { fetchImpl, asked } = answering(
      body({
        outro: { start_ms: 8_331_300, end_ms: 8_552_600, match: 'out-of-range', confidence: 0.6 },
      }),
      body({
        outro: { start_ms: 8_331_300, end_ms: 8_552_600, match: 'agnostic', confidence: 0.75 },
      }),
    );
    const found = await fetchSkipSegments('tt0111161', { durationSeconds: 8520, fetchImpl });

    expect(found.segments).toEqual([
      { kind: 'outro', start: 8331.3, end: 8552.6, confidence: 0.75 },
    ]);
    expect(asked).toEqual(['/skipdb/tt0111161?duration=8520', '/skipdb/tt0111161']);
  });

  /** A title SkipDB holds nothing for must not be asked twice every time it plays. */
  it('asks once when SkipDB names no segment at all', async () => {
    const { fetchImpl, asked } = answering(
      body({ intro: null, recap: null, outro: null, preview: null }),
    );
    expect(await fetchSkipSegments('tt0111161', { durationSeconds: 8520, fetchImpl })).toEqual({
      segments: [],
      settled: false,
    });
    expect(asked).toHaveLength(1);
  });

  it('is empty rather than an error when den-edge cannot answer, and may be asked again', async () => {
    const refused: typeof fetch = async () => new Response('{}', { status: 502 });
    const empty = { segments: [], settled: false };
    expect(await fetchSkipSegments('tt0111161', { fetchImpl: refused })).toEqual(empty);
    const threw: typeof fetch = async () => {
      throw new Error('offline');
    };
    expect(await fetchSkipSegments('tt0111161', { fetchImpl: threw })).toEqual(empty);
  });

  /** den-edge marks a miss no scan will change; a pending scan's miss is unmarked (`skipdb.rs::detected`). */
  it('reads whether a miss is settled', async () => {
    const miss =
      (said?: string): typeof fetch =>
      async () =>
        new Response('{"error":"not_found"}', {
          status: 404,
          headers: said ? { 'x-den-skipdb': said } : {},
        });
    const at = (said?: string) =>
      fetchSkipSegments('tt0903747', { season: 1, episode: 1, fetchImpl: miss(said) });
    expect((await at('none')).settled).toBe(true);
    expect((await at('unavailable')).settled).toBe(true);
    expect((await at()).settled).toBe(false);
    expect((await at('hit')).settled).toBe(false);
  });
});

/**
 * The Apple TV's `refreshSkipSegmentsAfterScan` (`PlayerView+SkipSegments.swift`): a miss asked again ~45 s and ~120 s
 * after its first answer, then once in the last 12 minutes — never more.
 */
describe('re-asking a miss', () => {
  const length = 2700;

  it('asks at 45 s and 120 s after the first answer, then near the end', () => {
    expect(recheckDue(0, 44.9, 50, length)).toBe(false);
    expect(recheckDue(0, 45, 50, length)).toBe(true);
    expect(recheckDue(1, 119, 125, length)).toBe(false);
    expect(recheckDue(1, 120, 125, length)).toBe(true);
    // The third waits for the last 12 minutes, however long ago the first answer was.
    expect(recheckDue(2, 900, 1979, length)).toBe(false);
    expect(recheckDue(2, 900, 1980, length)).toBe(true);
  });

  it('keeps the order: a play resumed near the end still waits out the first two', () => {
    expect(recheckDue(0, 10, 2650, length)).toBe(false);
    expect(recheckDue(2, 10, 2650, length)).toBe(true);
  });

  it('stops after three, and never asks near an end it does not know', () => {
    expect(recheckDue(3, 5_000, 2699, length)).toBe(false);
    expect(recheckDue(2, 900, 10, 0)).toBe(false);
  });
});

describe('what may be skipped unasked', () => {
  /**
   * The line has to sit where the tvOS app's does, or the same release behaves differently on the TV and in
   * the browser: exact (0.9) and shifted (0.82) were aligned to this encode, agnostic (0.75) was not.
   */
  it('acts only on times aligned to this encode, and offers the rest', () => {
    expect(canAutoSkip(segment({ confidence: 0.9 }))).toBe(true);
    expect(canAutoSkip(segment({ confidence: 0.82 }))).toBe(true);
    expect(canAutoSkip(segment({ confidence: 0.75 }))).toBe(false);
    // Still under the playhead, whatever its confidence — a button is offered where a jump is not.
    expect(activeAt([segment({ confidence: 0.75 })], 150, 200, true)?.kind).toBe('outro');
  });

  it('finds the segment under the playhead, and none between them', () => {
    const list = [segment({ kind: 'intro', start: 60, end: 90 }), segment()];
    expect(activeAt(list, 75, 200, true)?.kind).toBe('intro');
    expect(activeAt(list, 150, 200, true)?.kind).toBe('outro');
    expect(activeAt(list, 95, 200, true)).toBeNull();
    expect(activeAt(list, 200, 200, true)).toBeNull();
  });

  it('ignores an outro in the front half of the title, or before the duration is known', () => {
    const early = segment({ start: 100, end: 200, confidence: 0.9 });
    expect(activeAt([early], 150, 1_320, true)).toBeNull();
    expect(activeAt([early], 150, 0, true)).toBeNull();
    const late = segment({ start: 1_250, end: 1_320 });
    expect(activeAt([late], 1_260, 0, true)).toBeNull();
    expect(activeAt([late], 1_260, 1_320, true)).toBe(late);
    const intro = segment({ kind: 'intro', start: 10, end: 40 });
    expect(activeAt([intro], 20, 0, true)).toBe(intro);
  });
});

/**
 * Shared vectors with the Apple apps: the cases of DenKit's `AutoSkipPolicyTests` (`Tests/DenKitTests/SkipDB`), played
 * through the web's own functions. The two implementations are separate code, so a rule changed on one side shows up
 * here as a vector that no longer agrees. The credits-chapter fallback has no web counterpart (a browser exposes no
 * container chapters), so its vector is absent.
 */
describe('AutoSkipPolicy vectors', () => {
  const length = 2_400;
  const intro = segment({ kind: 'intro', start: 10, end: 70 });
  const recap = segment({ kind: 'recap', start: 80, end: 120 });

  /** A playback's skip state, driven the way `Player.svelte`'s tick, Skip button and viewer actions drive it. */
  function playback(duration = length) {
    const tries: Partial<Record<SkipKind, SkipTries>> = {};
    const settled: Partial<Record<SkipKind, true>> = {};
    let pending: PendingAutoSkip | null = null;
    return {
      /** One tick at `seconds` of the monotonic clock: a countdown's whole seconds, `'skip'`, or null. */
      tick(active: SkipSegment | null, seconds: number, enabled = true): number | 'skip' | null {
        const now = seconds * 1_000;
        const next = nextAutoSkip(
          enabled,
          active,
          !!active && !!settled[active.kind],
          pending,
          now,
          active ? tries[active.kind] : undefined,
        );
        if (next === 'skip') {
          this.skipped(active!, seconds);
          return 'skip';
        }
        pending = next;
        return next && autoSkipCountdown(next, now);
      },
      /** The Skip button, or the countdown's own skip: what to do, remembered. */
      skipped(segment: SkipSegment, seconds: number) {
        pending = null;
        settled[segment.kind] = true;
        noteSkip(tries, segment.kind, seconds * 1_000);
        return skipTarget(segment, duration);
      },
      cancel() {
        if (!pending) return;
        settled[pending.segment.kind] = true;
        pending = null;
      },
      viewerSeeked(to: number) {
        if (cancelsAutoSkip(pending, to)) this.cancel();
        else pending = null;
      },
      reset() {
        pending = null;
        for (const kind of Object.keys(settled) as SkipKind[]) delete settled[kind];
        for (const kind of Object.keys(tries) as SkipKind[]) delete tries[kind];
      },
    };
  }

  it('an eight-second countdown, then the skip at the exact deadline', () => {
    const play = playback();
    expect(play.tick(intro, 0)).toBe(8);
    expect(play.tick(intro, 7)).toBe(1);
    expect(play.tick(intro, 8)).toBe('skip');
  });

  it('cancel keeps that kind offer-only for the rest of the play; another kind still counts down', () => {
    const play = playback();
    play.tick(intro, 0);
    play.cancel();
    expect(play.tick(intro, 8)).toBeNull();
    expect(play.tick(null, 9)).toBeNull();
    expect(play.tick(intro, 10)).toBeNull();
    expect(play.tick(recap, 11)).toBe(8);
  });

  it('a seek inside the counting-down segment cancels it; one outside only drops the countdown', () => {
    const play = playback();
    play.tick(intro, 0);
    play.viewerSeeked(intro.end + 1);
    expect(play.tick(intro, 1)).toBe(8);
    play.viewerSeeked(intro.start + 1);
    expect(play.tick(intro, 2)).toBeNull();
    play.viewerSeeked(intro.end + 1);
    expect(play.tick(intro, 3)).toBeNull();
  });

  it('leaving a segment mid-countdown drops it; coming back starts over', () => {
    const play = playback();
    play.tick(intro, 0);
    play.tick(null, 5);
    expect(play.tick(intro, 6)).toBe(8);
  });

  it('a skip the engine undid is retried twice, two seconds apart, inside ten seconds', () => {
    const play = playback();
    play.tick(intro, 0);
    expect(play.tick(intro, 8)).toBe('skip');
    expect(play.tick(intro, 9)).toBeNull();
    expect(play.tick(intro, 10)).toBe('skip');
    expect(play.tick(intro, 12)).toBe('skip');
    expect(play.tick(intro, 14)).toBeNull();
  });

  it('scrubbing back into a skipped segment later is left alone, manual or automatic', () => {
    const play = playback();
    expect(play.skipped(intro, 0)).toBe(intro.end);
    expect(play.tick(intro, 30)).toBeNull();
  });

  it('credits that run to the end finish the title instead of seeking past it', () => {
    const credits = segment({ start: 3_298, end: 3_379.8 });
    expect(skipTarget(credits, 3_379.07)).toBe('finish');
    expect(skipTarget(segment({ start: 3_298, end: 3_340 }), 3_379.07)).toBe(3_340);
    expect(skipTarget(segment({ kind: 'intro', start: 0, end: 90 }), 0)).toBe(90);
    // Five seconds is the line: a segment ending exactly that far from the end already finishes it.
    expect(skipTarget(segment({ end: 3_375 }), 3_380)).toBe('finish');
    expect(skipTarget(segment({ end: 3_374.9 }), 3_380)).toBe(3_374.9);
  });

  it('disabled, low confidence and reset', () => {
    const play = playback();
    expect(play.tick(segment({ kind: 'preview', start: 140, end: 170, confidence: 0.79 }), 0)).toBe(
      null,
    );
    expect(play.tick(recap, 1, false)).toBeNull();
    play.tick(recap, 2);
    play.cancel();
    play.reset();
    expect(play.tick(recap, 3)).toBe(8);
  });

  it('credits to the end are offered only with a next episode to hand over to', () => {
    const credits = [segment({ start: 3_298, end: 3_379.8 })];
    expect(activeAt(credits, 3_299, 3_379.07, false)).toBeNull();
    expect(activeAt(credits, 3_299, 3_379.07, true)?.kind).toBe('outro');
    const stinger = [segment({ start: 3_298, end: 3_340 })];
    expect(activeAt(stinger, 3_299, 3_379.07, false)?.kind).toBe('outro');
  });

  it('an outro in the front half, or before the duration is known, is never offered', () => {
    const early = [segment({ start: 120, end: 150 })];
    expect(activeAt(early, 130, 1_320, true)).toBeNull();
    const late = [segment({ start: 1_200, end: 1_250 })];
    expect(activeAt(late, 1_210, 0, true)).toBeNull();
  });
});

/**
 * The Apple TV's `maybeAutoSkip` (`PlayerModel+Watchdog.swift`), tick by tick: an 8 s visible countdown from the first
 * tick inside an eligible segment, the skip on the first tick at or after its deadline, and nothing for low confidence,
 * a disabled setting or a kind this playback already settled.
 */
describe('auto-skip grace', () => {
  const intro = segment({ kind: 'intro', start: 0, end: 40 });

  it('counts down for 8 seconds, then skips on the first tick at or past the deadline', () => {
    const started = nextAutoSkip(true, intro, false, null, 1_000);
    expect(started).toEqual({ segment: intro, deadline: 1_000 + AUTO_SKIP_GRACE_MS });
    const pending = started as PendingAutoSkip;
    expect(autoSkipCountdown(pending, 1_000)).toBe(8);
    // The same object while it waits, so the player keeps one pending skip rather than allocating per tick.
    expect(nextAutoSkip(true, intro, false, pending, 1_250)).toBe(pending);
    expect(autoSkipCountdown(pending, 1_250)).toBe(8);
    expect(autoSkipCountdown(pending, 2_000)).toBe(7);
    expect(autoSkipCountdown(pending, 8_999)).toBe(1);
    expect(nextAutoSkip(true, intro, false, pending, 8_999.9)).toBe(pending);
    expect(nextAutoSkip(true, intro, false, pending, 9_000)).toBe('skip');
    // A stalled player's next tick, long after the deadline, still skips once rather than restarting.
    expect(nextAutoSkip(true, intro, false, pending, 60_000)).toBe('skip');
  });

  it('matches the same segment by value, so a refetched list keeps the countdown', () => {
    const pending = nextAutoSkip(true, intro, false, null, 0) as PendingAutoSkip;
    expect(nextAutoSkip(true, { ...intro }, false, pending, 4_000)).toBe(pending);
    const moved = nextAutoSkip(true, { ...intro, end: 45 }, false, pending, 4_000);
    expect(moved).toEqual({ segment: { ...intro, end: 45 }, deadline: 4_000 + AUTO_SKIP_GRACE_MS });
  });

  it('never acts on low confidence, a disabled setting or a settled kind', () => {
    expect(nextAutoSkip(true, segment({ confidence: 0.75 }), false, null, 0)).toBeNull();
    expect(nextAutoSkip(false, intro, false, null, 0)).toBeNull();
    expect(nextAutoSkip(true, intro, true, null, 0)).toBeNull();
    expect(nextAutoSkip(true, null, false, null, 0)).toBeNull();
    const pending = nextAutoSkip(true, intro, false, null, 0) as PendingAutoSkip;
    // Turning the setting off, or the kind being settled, retires a countdown already running — even past its deadline.
    expect(nextAutoSkip(false, intro, false, pending, 9_000)).toBeNull();
    expect(nextAutoSkip(true, intro, true, pending, 9_000)).toBeNull();
  });

  it('drops the countdown on leaving the segment and starts a fresh one on coming back', () => {
    const pending = nextAutoSkip(true, intro, false, null, 0) as PendingAutoSkip;
    expect(nextAutoSkip(true, null, false, pending, 5_000)).toBeNull();
    expect(nextAutoSkip(true, intro, false, null, 6_000)).toEqual({
      segment: intro,
      deadline: 6_000 + AUTO_SKIP_GRACE_MS,
    });
  });

  it('is cancelled by play/pause and by a seek inside the segment, not by one that leaves it', () => {
    const pending = nextAutoSkip(true, intro, false, null, 0) as PendingAutoSkip;
    expect(cancelsAutoSkip(pending)).toBe(true);
    expect(cancelsAutoSkip(pending, 10)).toBe(true);
    expect(cancelsAutoSkip(pending, 0)).toBe(true);
    expect(cancelsAutoSkip(pending, 40)).toBe(false);
    expect(cancelsAutoSkip(pending, 120)).toBe(false);
    expect(cancelsAutoSkip(null)).toBe(false);
  });

  it('has Spanish and Swedish for every Skip label', () => {
    for (const label of Object.values(SKIP_LABEL)) {
      expect(spanish[label], label).toBeTruthy();
      expect(swedish[label], label).toBeTruthy();
    }
  });
});
