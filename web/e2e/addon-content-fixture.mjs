import { expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { CODE, GID, routeGuestEdge } from './guest-edge.mjs';
import { E2E_ORIGIN } from './base-url.mjs';

export const ADDON_AUTHORITY = 'addon:0123456789abcdef0123456789abcdef';
export const ADDON_CONTENT = {
  namespace: ADDON_AUTHORITY,
  type: 'lecture-series',
  id: 'course:sur/lesson-2',
};
export const ADDON_VIDEO = { content: ADDON_CONTENT, id: 'chapter:2/part-a' };
const CDN = 'https://addon-media.example.invalid';
const media = new URL('./media/hls/', import.meta.url);

const cors = {
  'access-control-allow-origin': E2E_ORIGIN,
  'access-control-allow-headers': '*',
  'access-control-allow-methods': 'GET,POST,DELETE,OPTIONS',
};

const readAnswers = {
  addons: {
    addons: [
      {
        authority: ADDON_AUTHORITY,
        manifestId: 'org.example.lessons',
        manifestVersion: '1.0.0',
        name: 'Open Lessons',
        catalogs: [
          {
            type: ADDON_CONTENT.type,
            id: 'recent',
            name: 'Independent courses',
            extras: [
              { name: 'search', required: false },
              { name: 'level', required: true, choices: ['all', 'advanced'] },
            ],
          },
        ],
        resources: [
          {
            name: 'meta',
            types: [ADDON_CONTENT.type],
            idPrefixes: ['course:'],
            support: 'tested',
          },
          {
            name: 'channel',
            types: ['radio'],
            idPrefixes: [],
            support: 'declared',
          },
        ],
      },
    ],
  },
  catalog: {
    items: [
      {
        identity: ADDON_CONTENT,
        name: 'Sur without a map',
        external: [],
        minimumAge: null,
        artwork: { poster: 'https://addon-media.example.invalid/poster.svg' },
        facts: { releaseInfo: '2026' },
      },
    ],
  },
  metadata: {
    identity: ADDON_CONTENT,
    name: 'Sur without a map',
    external: [],
    minimumAge: null,
    artwork: { poster: 'https://addon-media.example.invalid/poster.svg' },
    facts: {
      description: 'A provider-neutral lesson whose identity is not a TMDB title.',
      releaseInfo: '2026',
      language: 'es',
    },
    links: [
      {
        label: 'Course notes',
        action: { kind: 'external', url: 'https://notes.example.invalid/course' },
      },
    ],
    videos: [
      {
        identity: ADDON_VIDEO,
        title: 'Chapter two',
        overview: 'The complete fixture episode.',
        thumbnail: 'https://addon-media.example.invalid/still.svg',
      },
    ],
  },
  sources: {
    contentRef: 'content-ref-addon-course',
    sources: [
      {
        sourceOptionId: 'source-option-https-hls',
        readiness: 'ready',
        actions: ['play'],
        name: 'HTTPS stream',
        description: 'Standard hosted HLS',
        media: { container: 'hls', sizeBytes: 1 },
      },
      {
        sourceOptionId: 'source-option-unsupported',
        readiness: 'unavailable',
        actions: [],
        name: 'Addon-only source',
        description: 'This source cannot be played on this client.',
      },
    ],
    externalActions: [],
  },
  subtitles: {
    tracks: [
      {
        id: 'subtitle-es',
        language: 'es',
        label: 'Español',
        delivery: { url: `${CDN}/chapter-2.vtt` },
      },
    ],
  },
};

const session = {
  v: 1,
  availability: 'ready',
  allowedActions: ['close'],
  sessionId: 'session-addon-course',
  continuityId: 'continuity-addon-course',
  selection: { mode: 'explicit', sourceOptionId: 'source-option-https-hls' },
  delivery: { kind: 'remote', url: `${CDN}/master.m3u8` },
  tracks: {
    audio: [],
    subtitles: [],
    selection: {
      audio: { active: null, requested: 'automatic', fallback: false },
      subtitle: { active: null, requested: 'off', fallback: false },
    },
  },
};

/** Route the real app's configured-Hearth reads and playback to one fully provider-neutral addon fixture. */
export async function routeAddonContent(page, edge, origins = {}) {
  const api = origins.api ?? E2E_ORIGIN;
  const service = origins.service ?? E2E_ORIGIN;
  const fixturePage = origins.cors
    ? {
        context: () => page.context(),
        route: (pattern, handler) =>
          page.route(pattern, (route) =>
            handler(
              new Proxy(route, {
                get(target, name) {
                  if (name === 'fulfill')
                    return (options) =>
                      target.fulfill({
                        ...options,
                        headers: { ...cors, ...options.headers },
                      });
                  const value = Reflect.get(target, name);
                  return typeof value === 'function' ? value.bind(target) : value;
                },
              }),
            ),
          ),
      }
    : page;
  await routeGuestEdge(fixturePage, edge, { api, service });

  const reads = [];
  const playbacks = [];
  const mediaRequests = [];
  await page.route(`${service}/den/~${GID}/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    if (url.pathname.endsWith('/manifest.json'))
      return route.fulfill({
        headers: cors,
        json: {
          id: 'com.den.hearth',
          name: 'Hearth',
          version: '1.0.0',
          resources: ['stream'],
        },
      });
    if (url.pathname.endsWith('/playback/capabilities'))
      return route.fulfill({
        headers: cors,
        json: { v: 1, playbackSessions: 1, minimumClientVersion: 1 },
      });
    const operation = url.pathname.match(/\/read\/(addons|catalog|metadata|sources|subtitles)$/)?.[1];
    if (operation) {
      reads.push({ operation, body: request.postDataJSON(), headers: request.headers() });
      return route.fulfill({ headers: cors, json: readAnswers[operation] });
    }
    if (url.pathname.endsWith('/playback/sessions')) {
      playbacks.push({ body: request.postDataJSON(), headers: request.headers() });
      return route.fulfill({ headers: cors, json: session });
    }
    if (url.pathname.endsWith('/close') || request.method() === 'DELETE')
      return route.fulfill({ status: 204, headers: cors });
    return route.fulfill({ status: 404, headers: cors, json: { error: 'not_found' } });
  });
  await page.route(`${CDN}/**`, async (route) => {
    mediaRequests.push(route.request().url());
    const name = new URL(route.request().url()).pathname.split('/').pop();
    if (name === 'poster.svg' || name === 'still.svg')
      return route.fulfill({
        headers: cors,
        contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="480"/>',
      });
    if (name === 'chapter-2.vtt')
      return route.fulfill({
        headers: cors,
        contentType: 'text/vtt; charset=utf-8',
        body: 'WEBVTT\n\n00:00:01.000 --> 00:00:08.000\nLección neutral\n',
      });
    const file = name === 'master.m3u8' ? 'media.m3u8' : name;
    return route.fulfill({
      headers: cors,
      contentType: file.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp4',
      body: await readFile(new URL(file, media)),
    });
  });
  return { reads, playbacks, mediaRequests };
}

const entryUrl = (entry, route = '/') =>
  entry.includes('/package/') ? `${entry}#${route}` : `${entry.replace(/\/$/, '')}${route}`;

/** Browse, filter, open, save, reload, resolve subtitles/sources, and start the standard HTTPS stream. */
export async function completeAddonJourney(page, edge, routed, entry = `${E2E_ORIGIN}/`) {
  await page.goto(`${entry}#invite=${CODE}`);
  await page
    .getByRole('dialog', { name: 'Accept this invite?' })
    .getByRole('button', { name: 'Accept', exact: true })
    .click();
  await expect(page.getByRole('heading', { name: 'Independent courses' })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByText('channel is advertised by this addon but not supported here.')).toBeVisible();

  const catalog = page.getByRole('region', { name: 'Independent courses' });
  await catalog.getByRole('searchbox', { name: 'Search' }).fill('sur');
  await catalog.getByRole('button', { name: 'Apply' }).click();
  await expect
    .poll(() => routed.reads.filter(({ operation }) => operation === 'catalog').length)
    .toBe(2);
  await catalog.getByRole('link', { name: 'Sur without a map' }).click();
  await expect(page.getByRole('heading', { name: 'Sur without a map', level: 1 })).toBeVisible();
  await expect(page).toHaveURL(/\/addon\/addon%3A0123456789abcdef0123456789abcdef\/lecture-series\/course%3Asur%2Flesson-2/);

  const saved = page.getByRole('button', { name: 'Save', exact: true });
  const savedBatch = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname.endsWith('/batch') &&
      response.ok(),
  );
  await saved.click();
  await savedBatch;
  await expect(saved).toHaveText('Saved');
  await page.reload();
  await expect(page.getByRole('button', { name: 'Saved', exact: true })).toBeVisible({
    timeout: 30_000,
  });

  await page.getByRole('button', { name: /Chapter two/ }).click();
  await expect(page.getByRole('button', { name: 'HTTPS stream' })).toBeVisible();
  await expect(page.getByText('This source cannot be played on this client.')).toBeVisible();
  await page.getByRole('button', { name: 'HTTPS stream' }).click();
  await expect.poll(() => routed.playbacks.length).toBe(1);
  await expect(page.locator('.player video')).toBeVisible();
  const subtitles = page.getByRole('combobox', { name: 'Subtitles' });
  await expect(subtitles).toContainText('Español');
  await subtitles.selectOption({ label: 'Español' });
  await expect
    .poll(() => routed.mediaRequests.some((url) => url.endsWith('/chapter-2.vtt')))
    .toBe(true);

  const video = page.locator('.player video');
  await expect.poll(() => video.evaluate((element) => element.duration)).toBeGreaterThan(30);
  const batchesBeforeProgress = edge.libraryRequests.filter(({ action }) => action === 'batch').length;
  await video.evaluate((element) => {
    element.currentTime = 20;
    element.dispatchEvent(new Event('timeupdate'));
  });
  await expect
    .poll(() => edge.libraryRequests.filter(({ action }) => action === 'batch').length)
    .toBeGreaterThan(batchesBeforeProgress);
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await page.reload();
  await page.getByRole('button', { name: /Chapter two/ }).click();
  await page.getByRole('button', { name: 'HTTPS stream' }).click();
  await expect.poll(() => routed.playbacks.length).toBe(2);
  await expect
    .poll(() => page.locator('.player video').evaluate((element) => element.currentTime))
    .toBeGreaterThanOrEqual(19);

  const catalogRead = routed.reads.find(({ operation, body }) =>
    operation === 'catalog' && body.request.arguments.search === 'sur',
  );
  expect(catalogRead).toMatchObject({
    body: {
      projectionContext: {
        contentPolicy: { maximumAge: null, unknownRatings: 'allow' },
      },
      request: {
        authority: ADDON_AUTHORITY,
        type: ADDON_CONTENT.type,
        catalogId: 'recent',
        arguments: { search: 'sur', level: 'all' },
      },
    },
  });
  expect(catalogRead.headers['x-den-read-resources']).toBe('1');
  expect(catalogRead.headers['x-den-library-wire']).toBe('6');
  expect(routed.playbacks[0].body).toMatchObject({
    contentRef: 'content-ref-addon-course',
    selection: { mode: 'explicit', sourceOptionId: 'source-option-https-hls' },
  });
  expect(edge.refusedStarts).toBe(0);
  return entryUrl(entry, '/');
}
