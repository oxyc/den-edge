import { afterEach, describe, expect, it, vi } from 'vitest';
import { warmHls } from './hlsLoader';
import { PlayerScreen } from './screens.svelte';
import { forgetWarmOnIntent, warmLink, warmOnIntent } from './warmOnIntent';

vi.mock('./hlsLoader', () => ({ warmHls: vi.fn() }));
vi.mock('./screens.svelte', () => ({ PlayerScreen: { load: vi.fn(async () => {}) } }));

/** A press that lands on a link to `href`, or on nothing that is a link at all. */
const press = (on: EventTarget, href: string | null) => {
  const event = new Event('pointerdown');
  // The listener reads `event.target.closest('a[href]')`. An own property shadows the prototype's
  // getter, which is what lets a press be described here without a DOM at all.
  Object.defineProperty(event, 'target', {
    configurable: true,
    value: { closest: () => (href === null ? null : { getAttribute: () => href }) },
  });
  on.dispatchEvent(event);
};

// The listener and the last-pressed title are module state, so one test's registration would otherwise
// decide whether the next one registers a listener of its own.
afterEach(() => {
  forgetWarmOnIntent();
  vi.mocked(warmHls).mockClear();
  vi.mocked(PlayerScreen.load).mockClear();
});

describe('warmOnIntent', () => {
  it('warms the title a press is heading to', () => {
    const warmed: unknown[] = [];
    const on = new EventTarget();
    warmOnIntent((ref) => warmed.push(ref), on);
    press(on, '/movie/42-the-movie');
    expect(warmed).toEqual([{ type: 'movie', id: 42 }]);
  });

  it('starts the split trailer engine only on a title pointerdown, not startup or hover', () => {
    const on = new EventTarget();
    warmOnIntent(() => {}, on);
    expect(warmHls, 'registration is Home startup, not playback intent').not.toHaveBeenCalled();

    on.dispatchEvent(new Event('pointerover'));
    expect(warmHls, 'hover must not add playback network fanout').not.toHaveBeenCalled();

    press(on, '/movie/42-the-movie');
    expect(warmHls).toHaveBeenCalledOnce();
  });

  it('loads the Player module on a title pointerdown, so the Play tap does not fetch it', () => {
    const on = new EventTarget();
    warmOnIntent(() => {}, on);
    expect(PlayerScreen.load, 'registration is Home startup').not.toHaveBeenCalled();

    on.dispatchEvent(new Event('pointerover'));
    expect(PlayerScreen.load, 'hover is not intent').not.toHaveBeenCalled();

    press(on, '/settings');
    expect(PlayerScreen.load, 'only a title leads to playback').not.toHaveBeenCalled();

    press(on, '/movie/42-the-movie');
    expect(PlayerScreen.load).toHaveBeenCalledOnce();
  });

  /**
   * The regression this exists for.
   *
   * `Library` is rendered inside the router's per-route snippet and the router keeps several routes
   * mounted, so this was registered once per instance. Each registration held its own idea of the last
   * title pressed, so none of them de-duplicated the others: measured from a phone, one press produced
   * three `/meta` lookups within 16 ms and three `/sources` asks, and reel resolved the same trailer
   * three times over.
   */
  it('warms once however many callers have asked to be told', () => {
    let warms = 0;
    const on = new EventTarget();
    warmOnIntent(() => warms++, on);
    warmOnIntent(() => warms++, on);
    warmOnIntent(() => warms++, on);
    press(on, '/movie/42-the-movie');
    expect(warms).toBe(1);
  });

  it('is one warm-up for the same title pressed twice, and a new one for the next', () => {
    const warmed: unknown[] = [];
    const on = new EventTarget();
    warmOnIntent((ref) => warmed.push(ref), on);
    press(on, '/movie/42-the-movie');
    press(on, '/movie/42-the-movie');
    expect(warmed, 'a second press tells reel nothing it is not already doing').toHaveLength(1);
    expect(
      warmHls,
      'the shared module load follows the same title de-duplication',
    ).toHaveBeenCalledOnce();
    press(on, '/tv/7-a-series');
    expect(warmed).toEqual([
      { type: 'movie', id: 42 },
      { type: 'tv', id: 7 },
    ]);
  });

  it('ignores a press that is not heading to a title', () => {
    let warms = 0;
    const on = new EventTarget();
    warmOnIntent(() => warms++, on);
    press(on, null);
    press(on, '/settings');
    expect(warms).toBe(0);
  });

  it('keeps listening when a caller the router has dropped tears down', () => {
    let warms = 0;
    const on = new EventTarget();
    const stale = warmOnIntent(() => warms++, on);
    warmOnIntent(() => warms++, on);
    // The instance that registered first goes away. Its teardown must not take the live one's listener.
    stale();
    press(on, '/movie/42-the-movie');
    expect(warms).toBe(1);
  });

  it('warms a link a remote rested on as a press would, with the same de-duplication', () => {
    const warmed: unknown[] = [];
    const on = new EventTarget();
    warmOnIntent((ref) => warmed.push(ref), on);
    warmLink('/movie/42-the-movie');
    press(on, '/movie/42-the-movie');
    warmLink('/settings');
    expect(warmed).toEqual([{ type: 'movie', id: 42 }]);
    expect(warmHls).toHaveBeenCalledOnce();
  });

  it('stops when the caller still in force tears down', () => {
    let warms = 0;
    const on = new EventTarget();
    const stop = warmOnIntent(() => warms++, on);
    stop();
    press(on, '/movie/42-the-movie');
    expect(warms).toBe(0);
  });
});
