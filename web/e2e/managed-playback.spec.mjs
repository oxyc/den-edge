// Hearth's neutral source/session contract through the shared browser, LG and Samsung player. These fixtures keep
// provider identity out of the client while covering the user-visible start, recovery, source, track and renewal paths.
import { test, expect, chromium, webkit } from '@playwright/test';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { E2E_ORIGIN as ORIGIN } from './base-url.mjs';
import { guardNetwork, routeTmdb } from './network.mjs';
import {
  clickPlayerControl,
  openOptionsPage,
  showsSubtitles,
  subtitleChoice,
  subtitlesButton,
} from './player-options.mjs';

const hls = new URL('./media/hls/', import.meta.url);
const CDN = 'https://media.example.invalid/opaque';
const CAST = 'https://cast.test';
const CHROME_MAC =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36';
const token = 'e'.repeat(43);
const sources = [
  {
    title: 'home.mkv',
    name: 'Home cinema',
    description: 'Best picture, ready now',
    url: 'http://scout.test/config/play/home-ticket',
    behaviorHints: { filename: 'home.mkv' },
    attributes: { sizeBytes: 1 },
    denSource: {
      sourceOptionId: 'source-home',
      contentRef: 'content-film',
      readiness: 'ready',
      actions: ['play'],
    },
  },
  {
    title: 'travel.mkv',
    name: 'Travel copy',
    description: 'Smaller picture, ready now',
    url: 'http://scout.test/config/play/travel-ticket',
    behaviorHints: { filename: 'travel.mkv' },
    attributes: { sizeBytes: 1 },
    denSource: {
      sourceOptionId: 'source-travel',
      contentRef: 'content-film',
      readiness: 'ready',
      actions: ['play'],
    },
  },
];

function neutralSession({
  sessionId = 'session-home',
  selection = { mode: 'automatic' },
  audio = [{ handle: 'audio-en', language: 'en', label: 'English' }],
  selectedAudio = audio[0]?.handle ?? 'automatic',
  subtitles = [],
  selectedSubtitle = 'off',
  expiresAt,
  deliveryMode,
  deliveryUrl = `${CDN}/master.m3u8`,
} = {}) {
  return {
    v: 1,
    availability: 'ready',
    allowedActions: ['close', 'renew', 'replace', 'select_tracks'],
    sessionId,
    continuityId: 'continuity-film',
    receiptId: 'receipt-film',
    selection,
    delivery: {
      kind: 'remote',
      url: deliveryUrl,
      ...(deliveryMode ? { mode: deliveryMode } : {}),
      ...(expiresAt ? { expiresAt } : {}),
    },
    tracks: {
      audio,
      subtitles,
      selection: {
        audio: { active: selectedAudio, requested: selectedAudio, fallback: false },
        subtitle: {
          active: selectedSubtitle === 'off' ? null : selectedSubtitle,
          requested: selectedSubtitle,
          fallback: false,
        },
      },
    },
  };
}

async function mockNeutralPlayer(page, answer = async () => neutralSession(), { castOrigin } = {}) {
  await guardNetwork(page);
  await routeTmdb(page, (route) => route.fulfill({ json: { imdb_id: 'tt42' } }));
  await page.route(`${ORIGIN}/skipdb/**`, (route) => route.fulfill({ status: 404, json: {} }));
  await page.route(`${ORIGIN}/config`, (route) =>
    route.fulfill({ json: castOrigin ? { castOrigin } : {} }),
  );
  await page.route(`${ORIGIN}/scout/config/stream/movie/tt42.json*`, (route) =>
    route.fulfill({ json: { streams: sources } }),
  );
  await page.route(`${ORIGIN}/den/config/subtitles/**`, (route) =>
    route.fulfill({ json: { subtitles: [] } }),
  );
  await page.route(`${ORIGIN}/direct/releases`, (route) =>
    route.fulfill({ json: { releases: [] } }),
  );
  await page.route(`${ORIGIN}/playback/**`, (route) => route.fulfill({ status: 204 }));
  const operations = [];
  await page.route(`${ORIGIN}/den/config/playback/**`, async (route) => {
    const request = route.request();
    const operation = {
      method: request.method(),
      path: new URL(request.url()).pathname,
      body: request.postDataJSON(),
      headers: request.headers(),
    };
    operations.push(operation);
    const response = await answer(operation, operations.length);
    return route.fulfill(response.status ? response : { json: response });
  });
  const media = [];
  await page.route(`${CDN}/**`, async (route) => {
    const request = route.request();
    media.push(request);
    const name = new URL(request.url()).pathname.split('/').pop();
    if (name === 'report') return route.fulfill({ status: 204 });
    const file = name === 'master.m3u8' ? 'media.m3u8' : name;
    return route.fulfill({
      headers: {
        'access-control-allow-origin': ORIGIN,
        'content-type': file.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp4',
      },
      body: await readFile(new URL(file, hls)),
    });
  });
  await page.route(`${ORIGIN}/den/_sidecar/**`, (route) =>
    route.fulfill({
      contentType: 'text/vtt; charset=utf-8',
      body: 'WEBVTT\n\n00:00:01.000 --> 00:00:08.000\nNeutral caption\n',
    }),
  );
  return { operations, media };
}

const castPage = (paused) => `<!doctype html>
  <button id="cast" aria-label="Cast to a TV" hidden>Cast</button>
  <script>
    window.loads = [];
    let parentOrigin;
    const button = document.getElementById('cast');
    button.addEventListener('click', () => {
      parent.postMessage({ type: 'den-cast-state', state: 'CONNECTED' }, parentOrigin);
      parent.postMessage({ type: 'den-cast-session', state: 'started', profile: 'google-tv-4k' }, parentOrigin);
    });
    addEventListener('message', (event) => {
      const message = event.data || {};
      if (message.type === 'den-handshake') {
        parent.postMessage({ type: 'den-ready', generation: message.generation }, event.origin);
        return;
      }
      if (message.type === 'den-discover') {
        parentOrigin = event.origin;
        button.hidden = false;
        parent.postMessage({ type: 'den-cast-state', state: 'NOT_CONNECTED' }, parentOrigin);
        return;
      }
      if (message.type !== 'den-load') return;
      window.loads.push(message.media);
      parent.postMessage({
        type: 'den-progress',
        id: message.id,
        generation: message.generation,
        currentTime: Math.max(23, message.media.currentTime || 0),
        duration: 60,
        paused: ${paused},
      }, event.origin);
    });
  </script>`;

async function castLoads(page) {
  const frame = page.frames().find((candidate) => candidate.url().startsWith(CAST));
  return frame ? frame.evaluate(() => window.loads) : [];
}

for (const [name, browserType, available] of [
  ['Chromium', chromium, existsSync(chromium.executablePath())],
  ['iPhone WebKit', webkit, existsSync(webkit.executablePath())],
]) {
  test(`neutral playback renders Hearth presentation and starts credential-free media on ${name}`, async () => {
    test.skip(!available, `${name} is not installed here`);
    const browser = await browserType.launch(
      browserType === chromium ? { args: ['--autoplay-policy=no-user-gesture-required'] } : {},
    );
    try {
      const context = await browser.newContext(
        browserType === webkit
          ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }
          : {},
      );
      await context.addCookies([{ name: 'den-session', value: 'secret', url: ORIGIN }]);
      const page = await context.newPage();
      const seen = await mockNeutralPlayer(page);
      await page.goto(`${ORIGIN}/test/player.html?playback=managed`);
      await expect(page.getByTestId('playback-source')).toHaveText('Home cinema', {
        timeout: 30_000,
      });
      await expect.poll(() => seen.media.length, { timeout: 30_000 }).toBeGreaterThan(1);
      await openOptionsPage(page, 'Source');
      await expect(page.getByRole('menu')).toContainText('Best picture, ready now');
      expect(seen.operations[0]).toMatchObject({
        method: 'POST',
        path: '/den/config/playback/sessions',
        body: { contentRef: 'content-film', selection: { mode: 'automatic' }, delivery: 'lan' },
      });
      expect(seen.operations[0].headers['x-den-playback-sessions']).toBe('1');
      for (const request of seen.media) {
        expect(request.headers()).not.toHaveProperty('cookie');
        expect(request.headers()).not.toHaveProperty('x-den-grant');
      }
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: 'Close' }).click();
      await expect
        .poll(() => seen.operations.some(({ path }) => path.endsWith('/close')))
        .toBe(true);
    } finally {
      await browser.close();
    }
  });
}

test('session start loads den-core policy and prepares receipts together, not one after the other', async ({
  page,
}) => {
  const seen = await mockNeutralPlayer(page);
  // Hold the deferred policy's wasm until the receipt boundary has been asked. Started one after the other, the
  // receipt would wait behind the held wasm, so the hold ends on its own timeout and `together` stays false.
  let held = false;
  let released = false;
  let together = false;
  let release;
  const receiptAsked = new Promise((resolve) => (release = resolve));
  await page.route(/\/den_core_deferred_bg(?:-[\w-]+)?\.wasm$/, async (route) => {
    held = true;
    await Promise.race([receiptAsked, new Promise((resolve) => setTimeout(resolve, 6_000))]);
    released = true;
    return route.continue();
  });
  await page.route(`${ORIGIN}/test/receipt-ready`, (route) => {
    together = held && !released;
    release();
    return route.fulfill({ status: 204 });
  });
  await page.goto(`${ORIGIN}/test/player.html?playback=managed&receiptBoundary`);
  await expect(page.getByTestId('playback-source')).toHaveText('Home cinema', {
    timeout: 30_000,
  });
  expect(held, 'the session start asked for the deferred policy').toBe(true);
  expect(together, 'the receipt was prepared while the policy was still loading').toBe(true);
  expect(seen.operations[0]).toMatchObject({ path: '/den/config/playback/sessions' });
});

test('a neutral failure displays Hearth recovery text and retry starts a fresh operation', async ({
  page,
}) => {
  const seen = await mockNeutralPlayer(page, async (_operation, count) =>
    count === 1
      ? {
          status: 409,
          json: {
            v: 1,
            availability: 'unavailable',
            failure: {
              code: 'temporarily_unavailable',
              scope: 'source',
              displayText: 'The home player is waking up.',
            },
          },
        }
      : neutralSession(),
  );
  await page.goto(`${ORIGIN}/test/player.html?playback=managed`);
  await expect(page.getByRole('alert')).toContainText('The home player is waking up.');
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByTestId('playback-source')).toHaveText('Home cinema', {
    timeout: 30_000,
  });
  expect(seen.operations.filter(({ path }) => path.endsWith('/sessions'))).toHaveLength(2);
});

test('explicit source switching uses opaque handles and keeps the old picture until replacement', async ({
  page,
}) => {
  let releaseReplacement;
  const replacement = new Promise((resolve) => (releaseReplacement = resolve));
  const seen = await mockNeutralPlayer(page, async (operation) => {
    if (operation.path.endsWith('/replace')) {
      await replacement;
      return neutralSession({
        sessionId: 'session-travel',
        selection: { mode: 'explicit', sourceOptionId: 'source-travel' },
      });
    }
    return neutralSession();
  });
  await page.goto(`${ORIGIN}/test/player.html?playback=managed`);
  const video = page.locator('.player video');
  await expect
    .poll(() => video.evaluate((element) => element.currentTime), { timeout: 30_000 })
    .toBeGreaterThan(1);
  await openOptionsPage(page, 'Source');
  await page.getByRole('menuitemradio', { name: /Travel copy/ }).click();
  await expect.poll(() => seen.operations.some(({ path }) => path.endsWith('/replace'))).toBe(true);
  const stillPlayingAt = await video.evaluate((element) => element.currentTime);
  await expect
    .poll(() => video.evaluate((element) => element.currentTime))
    .toBeGreaterThan(stillPlayingAt);
  releaseReplacement();
  await expect(page.getByTestId('playback-source')).toHaveText('Travel copy', { timeout: 30_000 });
  expect(seen.operations.find(({ path }) => path.endsWith('/replace'))?.body).toMatchObject({
    selection: { mode: 'explicit', sourceOptionId: 'source-travel' },
  });
});

test('neutral subtitle selection and expiring delivery use advertised track and renewal controls', async ({
  page,
}) => {
  const subtitle = {
    handle: 'subtitle-en',
    language: 'en',
    label: 'English',
    delivery: { kind: 'sidecar', format: 'vtt', url: `/den/_sidecar/${token}/0.vtt` },
  };
  const seen = await mockNeutralPlayer(page, async (operation) => {
    if (operation.path.endsWith('/tracks')) {
      const answer = neutralSession({ subtitles: [subtitle] });
      answer.tracks.selection.subtitle = {
        active: 'subtitle-en',
        requested: 'subtitle-en',
        fallback: false,
      };
      return answer;
    }
    if (operation.path.endsWith('/renew'))
      return neutralSession({
        subtitles: [subtitle],
        deliveryUrl: `${CDN}/renewed/master.m3u8`,
      });
    return neutralSession({ subtitles: [subtitle], expiresAt: Date.now() + 100 });
  });
  await page.goto(`${ORIGIN}/test/player.html?playback=managed&subtitleLanguage=en`);
  await expect(page.getByTestId('playback-source')).toHaveText('Home cinema', { timeout: 30_000 });
  await expect
    .poll(() => seen.operations.some(({ path }) => path.endsWith('/renew')), {
      timeout: 5_000,
    })
    .toBe(true);
  await expect
    .poll(() =>
      seen.media.some(
        (request) => new URL(request.url()).pathname === '/opaque/renewed/master.m3u8',
      ),
    )
    .toBe(true);
  await subtitlesButton(page).click();
  await subtitleChoice(page, 'English', { exact: true }).click();
  await showsSubtitles(page, 'English');
  expect(seen.operations.find(({ path }) => path.endsWith('/tracks'))?.body).toMatchObject({
    audio: 'audio-en',
    subtitle: 'subtitle-en',
  });
});

test('neutral audio and subtitle changes keep meaningful resumed progress', async ({ page }) => {
  const audio = [
    { handle: 'audio-en', language: 'en', label: 'English' },
    { handle: 'audio-es', language: 'es', label: 'Spanish' },
  ];
  const subtitle = {
    handle: 'subtitle-en',
    language: 'en',
    label: 'English',
    delivery: { kind: 'sidecar', format: 'vtt', url: `/den/_sidecar/${token}/0.vtt` },
  };
  const seen = await mockNeutralPlayer(page, async (operation) =>
    neutralSession({
      audio,
      subtitles: [subtitle],
      selectedAudio: operation.body?.audio ?? 'audio-en',
      selectedSubtitle: operation.body?.subtitle ?? 'off',
    }),
  );
  await page.goto(`${ORIGIN}/test/player.html?playback=managed&resume=12`);
  const video = page.locator('.player video');
  await expect
    .poll(() => video.evaluate((element) => element.currentTime), { timeout: 30_000 })
    .toBeGreaterThan(14);

  const beforeAudio = await video.evaluate((element) => element.currentTime);
  await clickPlayerControl(page, subtitlesButton(page));
  await page
    .getByRole('group', { name: 'Audio' })
    .getByRole('menuitemradio', { name: 'Spanish' })
    .click();
  await expect
    .poll(() => seen.operations.filter(({ path }) => path.endsWith('/tracks')).length)
    .toBe(1);
  await expect
    .poll(() => video.evaluate((element) => element.currentTime), { timeout: 30_000 })
    .toBeGreaterThan(beforeAudio - 0.25);

  const beforeSubtitle = await video.evaluate((element) => element.currentTime);
  await clickPlayerControl(page, subtitlesButton(page));
  await subtitleChoice(page, 'English', { exact: true }).click();
  await expect
    .poll(() => seen.operations.filter(({ path }) => path.endsWith('/tracks')).length)
    .toBe(2);
  await expect
    .poll(() => video.evaluate((element) => element.currentTime), { timeout: 30_000 })
    .toBeGreaterThan(beforeSubtitle - 0.25);

  expect(
    seen.operations.filter(({ path }) => path.endsWith('/tracks')).map(({ body }) => body),
  ).toMatchObject([
    { audio: 'audio-es', subtitle: 'off' },
    { audio: 'audio-es', subtitle: 'subtitle-en' },
  ]);
});

for (const paused of [false, true]) {
  test(`an expiring neutral CDN Cast session keeps its route while ${paused ? 'paused' : 'playing'}`, async ({
    page,
  }) => {
    const castUrl = `${CDN}/cast/master.m3u8`;
    const renewedUrl = `${CDN}/cast-renewed/master.m3u8`;
    const seen = await mockNeutralPlayer(
      page,
      async (operation) => {
        if (operation.path.endsWith('/replace'))
          return neutralSession({
            selection: { mode: 'explicit', sourceOptionId: 'source-home' },
            deliveryUrl: castUrl,
            expiresAt: Date.now() + 100,
          });
        if (operation.path.endsWith('/renew')) return neutralSession({ deliveryUrl: renewedUrl });
        return neutralSession();
      },
      { castOrigin: CAST },
    );
    await page.route(`${CAST}/**`, (route) =>
      route.fulfill({ contentType: 'text/html', body: castPage(paused) }),
    );
    await page.addInitScript((userAgent) => {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, get: () => userAgent });
    }, CHROME_MAC);
    await page.goto(`${ORIGIN}/test/player.html?playback=managed`);
    await expect
      .poll(() => page.locator('.player video').evaluate((element) => element.currentTime), {
        timeout: 30_000,
      })
      .toBeGreaterThan(1);
    const cast = page.frameLocator(`iframe[src^="${CAST}"]`);
    await expect(cast.getByRole('button', { name: 'Cast to a TV' })).toBeVisible();
    await cast.getByRole('button', { name: 'Cast to a TV' }).click();

    await expect.poll(() => castLoads(page)).toHaveLength(2);
    const loads = await castLoads(page);
    expect(loads[0]).toMatchObject({ url: castUrl, mode: 'cast' });
    expect(loads[1]).toMatchObject({
      url: renewedUrl,
      mode: 'cast',
      currentTime: 23,
      paused,
    });
    expect(seen.operations.some(({ path }) => path.endsWith('/renew'))).toBe(true);
  });
}

test('a neutral media failure renews in place and never posts a legacy delivery report', async ({
  page,
}) => {
  const seen = await mockNeutralPlayer(page, async (operation) =>
    operation.path.endsWith('/renew')
      ? neutralSession({ deliveryUrl: `${CDN}/recovered/master.m3u8` })
      : neutralSession(),
  );
  await page.goto(`${ORIGIN}/test/player.html?playback=managed`);
  const video = page.locator('.player video');
  await expect
    .poll(() => video.evaluate((element) => element.currentTime), { timeout: 30_000 })
    .toBeGreaterThan(0.5);
  const failedAt = await video.evaluate((element) => element.currentTime);
  await video.evaluate((element) => {
    Object.defineProperty(element, 'error', {
      configurable: true,
      value: { code: MediaError.MEDIA_ERR_DECODE, message: 'fixture decode failure' },
    });
    element.dispatchEvent(new Event('error'));
  });
  await expect.poll(() => seen.operations.some(({ path }) => path.endsWith('/renew'))).toBe(true);
  await expect
    .poll(() =>
      seen.media.some(
        (request) => new URL(request.url()).pathname === '/opaque/recovered/master.m3u8',
      ),
    )
    .toBe(true);
  await expect
    .poll(() => video.evaluate((element) => element.currentTime), { timeout: 30_000 })
    .toBeGreaterThan(failedAt - 0.25);
  expect(seen.media.some((request) => new URL(request.url()).pathname.endsWith('/report'))).toBe(
    false,
  );
});

test('a neutral media failure preserves lastPosition even if the video resets currentTime to 0', async ({
  page,
}) => {
  const seen = await mockNeutralPlayer(page, async (operation) =>
    operation.path.endsWith('/renew')
      ? neutralSession({ deliveryUrl: `${CDN}/recovered/master.m3u8` })
      : neutralSession(),
  );
  await page.goto(`${ORIGIN}/test/player.html?playback=managed`);
  const video = page.locator('.player video');
  await expect
    .poll(() => video.evaluate((element) => element.currentTime), { timeout: 30_000 })
    .toBeGreaterThan(1);
  const beforeReset = await video.evaluate((element) => element.currentTime);
  await video.evaluate((element) => {
    Object.defineProperty(element, 'currentTime', {
      configurable: true,
      get: () => 0,
      set: () => {},
    });
    element.dispatchEvent(new Event('timeupdate'));
    Object.defineProperty(element, 'error', {
      configurable: true,
      value: { code: MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED, message: 'reset after airplay drop' },
    });
    element.dispatchEvent(new Event('error'));
  });
  await expect.poll(() => seen.operations.some(({ path }) => path.endsWith('/renew'))).toBe(true);
  const renew = seen.operations.find(({ path }) => path.endsWith('/renew'));
  expect(renew?.body?.startAt).toBeGreaterThanOrEqual(Math.floor(beforeReset) - 1);
});

// AirPlay to a TV that is not an Apple TV: the page cannot tell a neutral TorBox delivery from a Remux one, so it asks
// Hearth once, as an AirPlay receiver (playback-sessions-v1 `player`), and Hearth decides. Safari is the AirPlay
// browser, so these run in WebKit; the route is WebKit's own wireless-target property and event, stubbed. Each runs
// on both of the player's HLS paths: WebKit's native HLS (macOS, as on an iPhone) and hls.js over MSE (forced here by
// refusing the HLS type, as Linux WebKit does on its own), so neither assertion depends on the engine's media stack.
const HLS_PATHS = ['native HLS', 'hls.js'];

async function airPlayPage(browser, answer, hlsPath) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  await context.addCookies([{ name: 'den-session', value: 'secret', url: ORIGIN }]);
  if (hlsPath === 'hls.js')
    await context.addInitScript(() => {
      const canPlayType = HTMLMediaElement.prototype.canPlayType;
      HTMLMediaElement.prototype.canPlayType = function (type) {
        return /mpegurl/i.test(type) ? '' : canPlayType.call(this, type);
      };
    });
  const page = await context.newPage();
  const seen = await mockNeutralPlayer(page, answer);
  await page.route(`${CAST}/**`, (route) =>
    route.fulfill({ contentType: 'text/html', body: castPage(false) }),
  );
  await page.goto(`${ORIGIN}/test/player.html?playback=managed`);
  const video = page.locator('.player video');
  await expect
    .poll(() => video.evaluate((element) => element.currentTime), { timeout: 30_000 })
    .toBeGreaterThan(1);
  return { page, seen, video };
}

async function startAirPlay(video) {
  await video.evaluate((element) => {
    element.dataset.airplayElement = 'original';
    Object.defineProperty(element, 'webkitCurrentPlaybackTargetIsWireless', {
      configurable: true,
      get: () => true,
    });
    element.dispatchEvent(new Event('webkitcurrentplaybacktargetiswirelesschanged'));
  });
}

const replaces = (seen) => seen.operations.filter(({ path }) => path.endsWith('/replace'));

for (const hlsPath of HLS_PATHS) {
  test(`AirPlay asks a neutral session once as a receiver and plays the answer in the page video (${hlsPath})`, async () => {
    test.skip(!existsSync(webkit.executablePath()), 'WebKit is not installed here');
    const browser = await webkit.launch();
    try {
      const { page, seen, video } = await airPlayPage(
        browser,
        async (operation) =>
          operation.path.endsWith('/replace')
            ? {
                ...neutralSession({ deliveryUrl: `${CDN}/receiver/master.m3u8` }),
                // A public-listener answer through the relay names its cast page; AirPlay holds the page's own video.
                castOrigin: CAST,
              }
            : neutralSession(),
        hlsPath,
      );
      const receiverMedia = () =>
        seen.media.filter((request) =>
          new URL(request.url()).pathname.startsWith('/opaque/receiver/'),
        );
      const airPlayAt = await video.evaluate((element) => element.currentTime);
      await startAirPlay(video);
      await expect.poll(() => replaces(seen).length).toBe(1);
      expect(replaces(seen)[0]).toMatchObject({
        path: '/den/config/playback/sessions/session-home/replace',
        body: { player: 'airplay', selection: { mode: 'automatic' } },
      });
      // The page itself loads the answer: its playlist, then media from beside it.
      await expect
        .poll(
          () =>
            receiverMedia().some(
              (request) => new URL(request.url()).pathname === '/opaque/receiver/master.m3u8',
            ),
          { timeout: 30_000 },
        )
        .toBe(true);
      await expect
        .poll(
          () =>
            receiverMedia().some((request) => !new URL(request.url()).pathname.endsWith('.m3u8')),
          { timeout: 30_000 },
        )
        .toBe(true);
      // The same element, still on the AirPlay route, from where it was: no cast page took the picture.
      await expect(page.locator('.player video[data-airplay-element="original"]')).toHaveCount(1);
      await expect(page.locator(`iframe[src^="${CAST}"]`)).toHaveCount(0);
      expect(page.frames().some((frame) => frame.url().startsWith(CAST))).toBe(false);
      await expect
        .poll(() => video.evaluate((element) => element.currentTime), { timeout: 30_000 })
        .toBeGreaterThan(airPlayAt + 1);
      // Past the 12 s stall bound while the receiver advances: nothing is asked again and nothing fails.
      await page.waitForTimeout(13_000);
      expect(replaces(seen)).toHaveLength(1);
      expect(seen.operations.filter(({ path }) => path.endsWith('/sessions'))).toHaveLength(1);
      await expect(page.getByRole('alert')).toHaveCount(0);
      await expect(page.locator('.player video[data-airplay-element="original"]')).toHaveCount(1);
      await expect(page.locator(`iframe[src^="${CAST}"]`)).toHaveCount(0);
    } finally {
      await browser.close();
    }
  });
}

for (const hlsPath of HLS_PATHS) {
  test(`an AirPlay receiver that never advances the kept neutral delivery shows the source failure (${hlsPath})`, async () => {
    test.skip(!existsSync(webkit.executablePath()), 'WebKit is not installed here');
    const browser = await webkit.launch();
    try {
      const { page, seen, video } = await airPlayPage(
        browser,
        async () => neutralSession(),
        hlsPath,
      );
      const playlists = () =>
        seen.media.filter((request) => new URL(request.url()).pathname === '/opaque/master.m3u8')
          .length;
      const loaded = playlists();
      // The TV took the route and sits still: the clock the page sees never moves.
      await video.evaluate((element) => {
        const still = element.currentTime;
        Object.defineProperty(element, 'currentTime', {
          configurable: true,
          get: () => still,
          set: () => {},
        });
      });
      await startAirPlay(video);
      await expect.poll(() => replaces(seen).length).toBe(1);
      expect(replaces(seen)[0].body).toMatchObject({ player: 'airplay' });
      // The 12 s bound starts once the ask is answered, after the start's own lookups.
      await expect(page.getByRole('alert')).toContainText('This release stopped responding', {
        timeout: 30_000,
      });
      // Hearth kept the delivery: it was never loaded again, and the stall was not asked about a second time.
      expect(playlists()).toBe(loaded);
      expect(replaces(seen)).toHaveLength(1);
      expect(seen.operations.filter(({ path }) => path.endsWith('/sessions'))).toHaveLength(1);
    } finally {
      await browser.close();
    }
  });
}

test('AirPlay on a converted neutral session never replaces and returning from AirPlay does not call load()', async () => {
  test.skip(!existsSync(webkit.executablePath()), 'WebKit is not installed here');
  const browser = await webkit.launch();
  try {
    const { page, seen, video } = await airPlayPage(
      browser,
      async () => neutralSession({ deliveryMode: 'converted' }),
      'native HLS',
    );
    await video.evaluate((element) => {
      window.airPlayLoads = 0;
      const originalLoad = element.load.bind(element);
      element.load = () => {
        window.airPlayLoads += 1;
        originalLoad();
      };
    });
    await startAirPlay(video);
    await page.waitForTimeout(300);
    expect(replaces(seen)).toHaveLength(0);
    // Simulate AirPlay takeover / drop lasting past AIRPLAY_LOCAL_SETTLE_MS (1s), then re-attach.
    await video.evaluate((element) => {
      Object.defineProperty(element, 'webkitCurrentPlaybackTargetIsWireless', {
        configurable: true,
        get: () => false,
      });
      element.dispatchEvent(new Event('webkitcurrentplaybacktargetiswirelesschanged'));
    });
    await page.waitForTimeout(1_300);
    expect(await page.evaluate(() => window.airPlayLoads)).toBe(0);
    await startAirPlay(video);
    await page.waitForTimeout(300);
    expect(replaces(seen)).toHaveLength(0);
  } finally {
    await browser.close();
  }
});

test('AirPlay transient wireless drop >1s on a direct neutral session does not trigger a second replace', async () => {
  test.skip(!existsSync(webkit.executablePath()), 'WebKit is not installed here');
  const browser = await webkit.launch();
  try {
    const { page, seen, video } = await airPlayPage(
      browser,
      async (operation) =>
        operation.path.endsWith('/replace')
          ? neutralSession({
              sessionId: 'session-receiver',
              deliveryMode: 'converted',
              deliveryUrl: `${CDN}/receiver/master.m3u8`,
            })
          : neutralSession({ deliveryMode: 'direct' }),
      'hls.js',
    );
    await startAirPlay(video);
    await expect.poll(() => replaces(seen).length).toBe(1);
    await video.evaluate((element) => {
      Object.defineProperty(element, 'webkitCurrentPlaybackTargetIsWireless', {
        configurable: true,
        get: () => false,
      });
      element.dispatchEvent(new Event('webkitcurrentplaybacktargetiswirelesschanged'));
    });
    await page.waitForTimeout(1_300);
    await startAirPlay(video);
    await page.waitForTimeout(500);
    expect(replaces(seen)).toHaveLength(1);
  } finally {
    await browser.close();
  }
});
