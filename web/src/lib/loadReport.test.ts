import { describe, expect, it } from 'vitest';
import {
  browserMemoryOf,
  deviceOf,
  entryOf,
  fileTally,
  loadRouteOf,
  loadSettled,
  MILESTONES,
  netTally,
  platformOf,
} from './loadReport';

const IPHONE_SAFARI =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const IPHONE_CHROME =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/130.0 Mobile/15E148 Safari/604.1';
const IPAD_DESKTOP_MODE =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
const MAC_CHROME =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const ANDROID_CHROME =
  'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36';
const LG_WEBOS =
  'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/87.0.4280.88 Safari/537.36 WebAppManager';
const ANDROID_TV_SHELL =
  'Mozilla/5.0 (Linux; Android 12; BRAVIA 4K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36 DenAndroidTV/1.4';

describe('deviceOf', () => {
  it('names every iPhone browser a WebKit phone, whatever it calls itself', () => {
    expect(deviceOf(IPHONE_SAFARI)).toEqual({ device: 'phone', engine: 'webkit' });
    expect(deviceOf(IPHONE_CHROME)).toEqual({ device: 'phone', engine: 'webkit' });
  });

  it('tells an iPad asking for desktop pages from a Mac by its touch points', () => {
    expect(deviceOf(IPAD_DESKTOP_MODE, 5)).toEqual({ device: 'tablet', engine: 'webkit' });
    expect(deviceOf(IPAD_DESKTOP_MODE, 0)).toEqual({ device: 'desktop', engine: 'webkit' });
  });

  it('names Chrome on a desktop and on Android', () => {
    expect(deviceOf(MAC_CHROME)).toEqual({ device: 'desktop', engine: 'blink' });
    expect(deviceOf(ANDROID_CHROME)).toEqual({ device: 'phone', engine: 'blink' });
  });

  it('names a TV a TV, not the desktop or tablet its browser otherwise reads as', () => {
    expect(deviceOf(LG_WEBOS)).toEqual({ device: 'tv', engine: 'blink' });
    expect(deviceOf(ANDROID_TV_SHELL)).toEqual({ device: 'tv', engine: 'blink' });
  });
});

describe('platformOf', () => {
  it('separates Apple mobile and every TV shell from ordinary web', () => {
    expect(platformOf(IPHONE_SAFARI, 0, 'browser')).toBe('ios');
    expect(platformOf(IPAD_DESKTOP_MODE, 5, 'browser')).toBe('ipados');
    expect(platformOf(LG_WEBOS, 0, 'browser')).toBe('webos');
    expect(platformOf(ANDROID_TV_SHELL, 0, 'browser')).toBe('android_tv');
    expect(platformOf(MAC_CHROME, 0, 'browser')).toBe('web');
  });

  it('trusts the build identity for LG and Samsung packages', () => {
    expect(platformOf(MAC_CHROME, 0, 'webos')).toBe('webos');
    expect(platformOf(MAC_CHROME, 0, 'tizen')).toBe('tizen');
  });
});

describe('browserMemoryOf', () => {
  it('rounds Chromium heap counters to bounded-size megabyte fields', () => {
    const performance = {
      memory: {
        usedJSHeapSize: 12.6 * 1_048_576,
        totalJSHeapSize: 20.2 * 1_048_576,
        jsHeapSizeLimit: 512 * 1_048_576,
      },
    } as unknown as Performance;
    expect(browserMemoryOf(performance)).toEqual({
      jsHeapUsedMb: 13,
      jsHeapTotalMb: 20,
      jsHeapLimitMb: 512,
    });
  });

  it('is absent where the engine exposes no trustworthy heap counters', () => {
    expect(browserMemoryOf({} as Performance)).toBeUndefined();
  });
});

describe('loadRouteOf', () => {
  it('names the kind of page, never the page', () => {
    expect(loadRouteOf('/')).toBe('home');
    expect(loadRouteOf('/series')).toBe('series');
    expect(loadRouteOf('/watchlist')).toBe('watchlist');
    expect(loadRouteOf('/tv/1399-game-of-thrones')).toBe('title');
    expect(loadRouteOf('/settings')).toBe('settings');
    expect(loadRouteOf('/search?q=blade+runner')).toBe('other');
  });
});

describe('entryOf', () => {
  const page = 'https://den.example/tv/90282-the-morning-show';
  it('tells Den’s own release swap from a load the browser made', () => {
    expect(entryOf({ type: 'navigate', name: `${page}?den-retry=m4k2` })).toBe('swap');
    expect(entryOf({ type: 'navigate', name: page })).toBe('navigate');
    expect(entryOf({ type: 'reload', name: page })).toBe('reload');
    expect(entryOf({ type: 'back_forward', name: page })).toBe('back_forward');
  });

  it('sends nothing it does not know', () => {
    expect(entryOf(undefined)).toBeUndefined();
    expect(entryOf({ type: 'prerender', name: page })).toBeUndefined();
  });
});

describe('netTally', () => {
  it('counts and sums the page’s requests by kind, never naming one', () => {
    const tally = netTally([
      { name: 'https://tv.den.example/tmdb/3/movie/550', initiatorType: 'fetch', duration: 210.4 },
      { name: 'https://tv.den.example/tmdb/3/tv/1399', initiatorType: 'fetch', duration: 190.2 },
      { name: 'https://tv.den.example/lib/abc/changes', initiatorType: 'fetch', duration: 80 },
      {
        name: 'https://tv.den.example/ratings/movie/tt1',
        initiatorType: 'xmlhttprequest',
        duration: 40,
      },
      { name: 'https://image.tmdb.org/t/p/w342/x.jpg', initiatorType: 'img', duration: 300 },
      { name: 'https://tv.den.example/assets/index.js', initiatorType: 'script', duration: 500 },
    ]);
    expect(tally).toEqual({ tmdb: [2, 400], lib: [1, 80], meta: [1, 40], image: [1, 300] });
  });

  it('names den-edge’s startup endpoints and source plugins instead of lumping them as other', () => {
    const tally = netTally([
      { name: 'https://tv.den.example/routes', initiatorType: 'fetch', duration: 900 },
      { name: 'https://tv.den.example/config', initiatorType: 'fetch', duration: 120 },
      { name: 'http://192.0.2.1:8094/health', initiatorType: 'fetch', duration: 2000 },
      {
        name: 'https://tv.den.example/capabilities/profiles',
        initiatorType: 'fetch',
        duration: 60,
      },
      {
        name: 'https://tv.den.example/scout/abc/manifest.json',
        initiatorType: 'fetch',
        duration: 30,
      },
      { name: 'https://addon.example/xyz/manifest.json', initiatorType: 'fetch', duration: 40 },
      { name: 'https://tv.den.example/unknown-thing', initiatorType: 'fetch', duration: 5 },
    ]);
    expect(tally).toEqual({
      routes: [1, 900],
      config: [1, 120],
      health: [1, 2000],
      capabilities: [1, 60],
      plugins: [2, 70],
      other: [1, 5],
    });
  });
});

describe('fileTally', () => {
  const origin = 'https://tv.den.example';
  it('counts script and Wasm files by where they came from, and nothing else', () => {
    const tally = fileTally([
      // The HTTP cache: nothing transferred, a body all the same.
      { name: `${origin}/assets/index-a1.js`, transferSize: 0, encodedBodySize: 9_000 },
      { name: `${origin}/assets/den_core_bg-b2.wasm`, transferSize: 0, decodedBodySize: 40_000 },
      { name: `${origin}/assets/worker-c3.js`, transferSize: 300, deliveryType: 'cache' },
      // The network, a revalidation included.
      { name: `${origin}/assets/chunk-d4.js`, transferSize: 9_300, encodedBodySize: 9_000 },
      { name: `${origin}/assets/chunk-e5.mjs`, transferSize: 280, encodedBodySize: 5_000 },
      // A service worker answered.
      {
        name: `${origin}/assets/chunk-f6.js`,
        transferSize: 0,
        encodedBodySize: 1,
        workerStart: 12,
      },
      // The engine says nothing: no sizes at all, or zeros (a cross-origin file without timing access).
      { name: `${origin}/assets/old-tv.js` },
      { name: 'https://cdn.example/x.js', transferSize: 0, encodedBodySize: 0 },
      // Not a script or Wasm file.
      { name: `${origin}/assets/index.css`, transferSize: 0, encodedBodySize: 2_000 },
      { name: `${origin}/lib/abc/changes`, transferSize: 900 },
      { name: `${origin}/js/notes`, transferSize: 900 },
    ]);
    expect(tally).toEqual({ cache: 3, serviceWorker: 1, network: 2, unknown: 2 });
  });

  it('is absent when no script or Wasm file loaded', () => {
    expect(fileTally([])).toBeUndefined();
    expect(fileTally([{ name: `${origin}/tmdb/3/movie/550`, transferSize: 0 }])).toBeUndefined();
  });
});

describe('loadSettled', () => {
  const at = (events: Record<string, number>) => (event: string) => events[event];

  it('waits for content, and for a first library read that has started', () => {
    expect(loadSettled(at({}))).toBe(false);
    expect(loadSettled(at({ [MILESTONES.posterMs]: 900 }))).toBe(true);
    expect(loadSettled(at({ [MILESTONES.posterMs]: 900, [MILESTONES.importStartMs]: 100 }))).toBe(
      false,
    );
    expect(
      loadSettled(
        at({
          [MILESTONES.posterMs]: 900,
          [MILESTONES.importStartMs]: 100,
          [MILESTONES.importMs]: 118_000,
        }),
      ),
    ).toBe(true);
  });

  it('waits on Home for its shelves, which can follow its first poster by seconds', () => {
    expect(loadSettled(at({ [MILESTONES.posterMs]: 900 }), 'home')).toBe(false);
    expect(
      loadSettled(at({ [MILESTONES.posterMs]: 900, [MILESTONES.shelvesMs]: 13_000 }), 'home'),
    ).toBe(true);
    expect(loadSettled(at({ [MILESTONES.posterMs]: 900 }), 'title')).toBe(true);
  });
});
