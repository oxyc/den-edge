import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { E2E_ORIGIN as ORIGIN } from './base-url.mjs';
import { guardNetwork, routeTmdb } from './network.mjs';

const hls = new URL('./media/hls/', import.meta.url);
const CDN = 'https://media.example.invalid/opaque';

const sources = [
  {
    title: 'tracker.mkv',
    name: 'Home cinema',
    description: 'Ready now',
    url: 'http://scout.test/config/play/tracker-ticket',
    behaviorHints: { filename: 'tracker.mkv' },
    attributes: { sizeBytes: 1 },
    denSource: {
      sourceOptionId: 'source-home',
      contentRef: 'content-film',
      readiness: 'ready',
      actions: ['play'],
    },
  },
];

const subtitles = [
  {
    handle: 'sub-en',
    language: 'en',
    label: 'English',
    delivery: { kind: 'sidecar', format: 'vtt', url: '/den/_sidecar/en.vtt' },
  },
  {
    handle: 'sub-sv',
    language: 'sv',
    label: 'Swedish',
    delivery: { kind: 'sidecar', format: 'vtt', url: '/den/_sidecar/sv.vtt' },
  },
];

function neutralSession({ selectedSubtitle = 'off', deliveryUrl = `${CDN}/master.m3u8` } = {}) {
  return {
    v: 1,
    availability: 'ready',
    allowedActions: ['close', 'renew', 'replace', 'select_tracks'],
    sessionId: 'session-airplay',
    continuityId: 'continuity-airplay',
    receiptId: 'receipt-airplay',
    selection: { mode: 'automatic' },
    delivery: { kind: 'remote', url: deliveryUrl },
    tracks: {
      audio: [{ handle: 'audio-en', language: 'en', label: 'English' }],
      subtitles,
      selection: {
        audio: { active: 'audio-en', requested: 'audio-en', fallback: false },
        subtitle: {
          active: selectedSubtitle === 'off' ? null : selectedSubtitle,
          requested: selectedSubtitle,
          fallback: false,
        },
      },
    },
  };
}

async function mockAirPlayNeutralPlayer(page) {
  await guardNetwork(page);
  await routeTmdb(page, (route) => route.fulfill({ json: { imdb_id: 'tt42' } }));
  await page.route(`${ORIGIN}/skipdb/**`, (route) => route.fulfill({ status: 404, json: {} }));
  await page.route(`${ORIGIN}/config`, (route) => route.fulfill({ json: {} }));
  await page.route(`${ORIGIN}/scout/config/stream/movie/tt42.json*`, (route) =>
    route.fulfill({ json: { streams: sources } }),
  );
  await page.route(`${ORIGIN}/den/config/subtitles/**`, (route) =>
    route.fulfill({ json: { subtitles: [] } }),
  );
  await page.route(`${ORIGIN}/den/_sidecar/**`, (route) =>
    route.fulfill({
      contentType: 'text/vtt',
      body: 'WEBVTT\n\n00:00:00.000 --> 00:00:05.000\nHello\n',
    }),
  );
  await page.route(`${ORIGIN}/direct/releases`, (route) =>
    route.fulfill({ json: { releases: [] } }),
  );
  await page.route(`${ORIGIN}/playback/**`, (route) => route.fulfill({ status: 204 }));

  const trackUpdates = [];
  await page.route(`${ORIGIN}/den/config/playback/**`, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith('/capabilities')) {
      return route.fulfill({ json: { minimumClientVersion: 411, playbackSessions: 1, v: 1 } });
    }
    if (path.endsWith('/sessions')) {
      return route.fulfill({ json: neutralSession() });
    }
    if (path.endsWith('/tracks')) {
      const body = request.postDataJSON();
      trackUpdates.push(body);
      const nextSub = body.subtitle ?? 'off';
      const url = nextSub === 'off' ? `${CDN}/master.m3u8` : `${CDN}/master-${nextSub}.m3u8`;
      return route.fulfill({
        json: neutralSession({ selectedSubtitle: nextSub, deliveryUrl: url }),
      });
    }
    return route.fulfill({ json: { closed: true, v: 1 } });
  });

  await page.route(`${CDN}/**`, async (route) => {
    const name = new URL(route.request().url()).pathname.split('/').pop();
    const file = name.startsWith('master') ? 'media.m3u8' : name;
    return route.fulfill({
      contentType: file.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp4',
      body: await readFile(new URL(file, hls)),
    });
  });

  return trackUpdates;
}

async function enterAirPlay(page) {
  await page.locator('.player video').evaluate((video) => {
    Object.defineProperty(video, 'webkitCurrentPlaybackTargetIsWireless', {
      configurable: true,
      get: () => true,
    });
    video.dispatchEvent(new Event('webkitcurrentplaybacktargetiswirelesschanged'));
  });
  await expect(page.locator('header.web-airplay')).toBeVisible();
}

test('AirPlay bar exposes Audio & subtitles and switches neutral subtitle tracks', async ({
  page,
}) => {
  const trackUpdates = await mockAirPlayNeutralPlayer(page);
  await page.goto(`${ORIGIN}/test/player.html?playback=managed`);
  await expect(page.locator('.player video')).toBeVisible();
  await expect
    .poll(() => page.locator('.player video').evaluate((v) => v.currentTime), { timeout: 30_000 })
    .toBeGreaterThan(0.5);

  await enterAirPlay(page);

  const trigger = page.locator('header.web-airplay button.web-audio-subtitles');
  await expect(trigger).toBeVisible();
  await trigger.click();

  const swedish = page.getByRole('menuitemradio', { name: /Swedish/ });
  await expect(swedish).toBeVisible();
  await swedish.click();

  await expect.poll(() => trackUpdates.map((entry) => entry.subtitle)).toEqual(['sub-sv']);
});

test('entering AirPlay syncs an already-selected neutral sidecar subtitle into the stream', async ({
  page,
}) => {
  const trackUpdates = await mockAirPlayNeutralPlayer(page);
  await page.goto(`${ORIGIN}/test/player.html?playback=managed&subtitleLanguage=en`);
  await expect(page.locator('.player video')).toBeVisible();
  await expect
    .poll(() => page.locator('.player video').evaluate((v) => v.currentTime), { timeout: 30_000 })
    .toBeGreaterThan(0.5);
  expect(trackUpdates).toEqual([]);

  await enterAirPlay(page);

  await expect.poll(() => trackUpdates.map((entry) => entry.subtitle)).toEqual(['sub-en']);
});

test('same-playlist neutral subtitle switch during AirPlay updates without reloading video', async ({
  page,
}) => {
  await guardNetwork(page);
  await routeTmdb(page, (route) => route.fulfill({ json: { imdb_id: 'tt42' } }));
  await page.route(`${ORIGIN}/skipdb/**`, (route) => route.fulfill({ status: 404, json: {} }));
  await page.route(`${ORIGIN}/config`, (route) => route.fulfill({ json: {} }));
  await page.route(`${ORIGIN}/scout/config/stream/movie/tt42.json*`, (route) =>
    route.fulfill({ json: { streams: sources } }),
  );
  await page.route(`${ORIGIN}/den/config/subtitles/**`, (route) =>
    route.fulfill({ json: { subtitles: [] } }),
  );
  await page.route(`${ORIGIN}/den/_sidecar/**`, (route) =>
    route.fulfill({
      contentType: 'text/vtt',
      body: 'WEBVTT\n\n00:00:00.000 --> 00:00:05.000\nHello\n',
    }),
  );
  await page.route(`${ORIGIN}/direct/releases`, (route) =>
    route.fulfill({ json: { releases: [] } }),
  );
  await page.route(`${ORIGIN}/playback/**`, (route) => route.fulfill({ status: 204 }));

  let playlistFetches = 0;
  const trackUpdates = [];
  await page.route(`${ORIGIN}/den/config/playback/**`, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith('/capabilities')) {
      return route.fulfill({ json: { minimumClientVersion: 411, playbackSessions: 1, v: 1 } });
    }
    if (path.endsWith('/sessions')) {
      return route.fulfill({ json: neutralSession() });
    }
    if (path.endsWith('/tracks')) {
      const body = request.postDataJSON();
      trackUpdates.push(body);
      return route.fulfill({
        json: neutralSession({
          selectedSubtitle: body.subtitle ?? 'off',
          deliveryUrl: `${CDN}/master.m3u8`,
        }),
      });
    }
    return route.fulfill({ json: { closed: true, v: 1 } });
  });

  await page.route(`${CDN}/**`, async (route) => {
    const name = new URL(route.request().url()).pathname.split('/').pop();
    if (name === 'master.m3u8') playlistFetches += 1;
    const file = name === 'master.m3u8' ? 'media.m3u8' : name;
    return route.fulfill({
      contentType: file.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp4',
      body: await readFile(new URL(file, hls)),
    });
  });

  await page.goto(`${ORIGIN}/test/player.html?playback=managed`);
  await expect
    .poll(() => page.locator('.player video').evaluate((v) => v.currentTime), { timeout: 30_000 })
    .toBeGreaterThan(0.5);
  await enterAirPlay(page);
  const fetchesBefore = playlistFetches;

  await page.locator('header.web-airplay button.web-audio-subtitles').click();
  await page
    .getByRole('group', { name: 'Subtitles' })
    .getByRole('menuitemradio', { name: /English/ })
    .click();

  await expect.poll(() => trackUpdates.map((entry) => entry.subtitle)).toEqual(['sub-en']);
  await page.waitForTimeout(300);
  expect(playlistFetches).toBe(fetchesBefore);
});
