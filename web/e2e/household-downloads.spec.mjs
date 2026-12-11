// Downloads and Sources on a household split into profiles, through the real app and the in-memory den-edge
// of `guest-edge.mjs`. Durable downloads run on Hearth (`hearth-jobs-v1`) without writing legacy `set:download:*`
// rows to any library or redeeming `/scout/p/*` tickets from the browser.
import { test, expect, chromium, webkit } from '@playwright/test';
import { existsSync } from 'node:fs';
import { E2E_ORIGIN } from './base-url.mjs';
import { routeBigHousehold } from './big-library.mjs';
import { CODE, newEdge } from './guest-edge.mjs';

const SERIES = 1399;
const IMDB = 'tt0001399';
const release = (episode) => `Series.1399.S02E0${episode}.1080p.WEB.H264-GRP.mkv`;
const RELEASE = release(1);

const ROUTES = {
  v: 1,
  addons: {
    scout: [{ url: `${E2E_ORIGIN}/scout` }],
    play: [{ url: `${E2E_ORIGIN}/scout` }],
    den: [{ url: `${E2E_ORIGIN}/den` }],
  },
};

const HEARTH = {
  id: 'com.den.hearth',
  install: `${E2E_ORIGIN}/den/hearthcfg/manifest.json`,
  base: '/den/hearthcfg',
  ticket: `${E2E_ORIGIN}/den/p/episode-ticket`,
};

function createHearthJobs(seriesId) {
  let seq = 1;
  const requests = [];
  const references = [];
  const jobs = [];
  const targets = new Map();
  const commands = [];

  const ad = {
    version: 1,
    targetResolution: 1,
    minimumClientGeneration: 1,
    cutoverId: 'cut_household_1',
    phase: 'active',
  };

  return {
    commands,
    handle(route, path) {
      const req = route.request();
      if (req.method() === 'GET' && path === `${HEARTH.base}/jobs`) {
        return route.fulfill({
          json: {
            denJobs: ad,
            records: { requests, references, jobs },
            targets: [...targets.values()],
          },
        });
      }
      if (req.method() === 'POST' && path === `${HEARTH.base}/jobs/targets/resolve`) {
        const body = JSON.parse(req.postData());
        const r = body.request;
        const match = r.video?.id?.match(/^episode:(\d+):(\d+)$/);
        const season = match ? Number(match[1]) : 2;
        const ep = match ? Number(match[2]) : 1;
        const target = { kind: 'episode', ref: `target_tv_${seriesId}_${season}_${ep}` };
        const descriptor = {
          target,
          content: r.content,
          video: r.video,
          name: `Series ${seriesId}`,
          videoTitle: `Episode ${ep}`,
          season,
          episode: ep,
        };
        targets.set(target.ref, descriptor);
        return route.fulfill({ json: { target, descriptor } });
      }
      if (req.method() === 'POST' && path === `${HEARTH.base}/jobs`) {
        const body = JSON.parse(req.postData());
        commands.push(body);
        if (body.type === 'start') {
          const requestId = `req_${seq++}`;
          const referenceId = `ref_${seq++}`;
          const jobId = `job_${seq++}`;
          requests.push({
            requestId,
            kind: body.arguments.kind,
            target: body.arguments.target,
            status: 'active',
            requestedAt: body.arguments.requestedAt,
          });
          references.push({ referenceId, requestId, jobId, status: 'active' });
          jobs.push({
            jobId,
            target: body.arguments.target,
            state: 'active',
            attempt: 1,
            progress: { completedBytes: 250 * 1024 ** 2, totalBytes: 1000 * 1024 ** 2 },
            actions: ['cancel'],
            createdAt: body.arguments.requestedAt,
            updatedAt: body.arguments.requestedAt,
          });
          return route.fulfill({
            json: {
              commandId: body.commandId,
              denJobs: ad,
              requestId,
              referenceIds: [referenceId],
              jobIds: [jobId],
            },
          });
        }
      }
      return route.fulfill({ status: 404, json: { error: 'not_found' } });
    },
  };
}

async function routeHousehold(page, edge, hearthJobs) {
  await routeBigHousehold(page, edge, { atlas: false });
  await page.route('**/routes', (route) => route.fulfill({ json: ROUTES }));
  await page.route(`${E2E_ORIGIN}${HEARTH.base}/**`, (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === `${HEARTH.base}/manifest.json`)
      return route.fulfill({ json: { id: HEARTH.id, version: '1.0.0', resources: ['stream'] } });
    if (path === `${HEARTH.base}/jobs` || path.startsWith(`${HEARTH.base}/jobs/`)) {
      return hearthJobs.handle(route, path);
    }
    const episode = decodeURIComponent(path).match(
      new RegExp(`^${HEARTH.base}/stream/series/${IMDB}:2:(\\d+)\\.json$`),
    );
    if (episode) {
      const n = Number(episode[1]);
      return route.fulfill({
        json: {
          streams: [
            {
              title: release(n),
              url: n === 1 ? HEARTH.ticket : `${HEARTH.ticket}-${n}`,
              behaviorHints: { filename: release(n) },
              attributes: { resolution: '1080p', sizeBytes: 2e9 },
              denSource: {
                sourceOptionId: `src_${n}`,
                readiness: 'unavailable',
                actions: ['prepare'],
              },
            },
          ],
        },
      });
    }
    return route.fulfill({ status: 404, json: { error: 'not_found' } });
  });
}

async function splitHousehold(page, edge) {
  await page.setViewportSize({ width: 1000, height: 900 });
  await page.goto(`${E2E_ORIGIN}/test/seed-library.html`);
  await page.waitForFunction(() => typeof window.denSeed === 'function');
  const at = [Date.now() - 60_000, 0, 'aaaaaaaaaaaaaaaa'];
  await page.evaluate(
    (rows) => window.denSeed(rows),
    [
      {
        kind: 'set',
        schema: 2,
        name: 'plugins',
        values: { [HEARTH.install]: { value: { bool: true }, at } },
      },
    ],
  );
  await page.goto(`${E2E_ORIGIN}/#invite=${CODE}`);
  await page
    .getByRole('dialog', { name: 'Accept this invite?' })
    .getByRole('button', { name: 'Accept' })
    .click();
  await expect(page.getByRole('button', { name: 'Switch profile, current Owner' })).toBeVisible({
    timeout: 30_000,
  });
  await expect.poll(() => edge.libraries.size, { timeout: 30_000 }).toBe(3);
  edge.grant.live = false;
  return [...edge.libraries].find(([, library]) => library.wireMin === 5)[0];
}

const rowCounts = (edge, household) => {
  let others = 0;
  for (const [id, library] of edge.libraries) if (id !== household) others += library.rows.size;
  return { household: edge.libraries.get(household).rows.size, others };
};

test('on a split household with Den Hearth, Owner starts a durable Hearth job without writing library download rows', async () => {
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  });
  try {
    const edge = newEdge({ profiles: true });
    const hearthJobs = createHearthJobs(SERIES);
    const context = await browser.newContext({ viewport: { width: 1000, height: 900 } });
    const page = await context.newPage();
    await routeHousehold(page, edge, hearthJobs);
    const tickets = [];
    page.on('request', (request) => {
      const { pathname } = new URL(request.url());
      if (/^\/(?:scout|den)\/p\//.test(pathname)) tickets.push(pathname);
    });
    const household = await splitHousehold(page, edge);

    await page.goto(`${E2E_ORIGIN}/tv/${SERIES}`);
    const active = page.locator('[data-active="true"]');
    await active.getByRole('tab', { name: 'Season 2', exact: true }).click();
    const row = active.locator('.episode').first();
    await row.getByRole('button', { name: 'Options for episode 1', exact: true }).click();
    await row.getByRole('menuitem', { name: 'Sources', exact: true }).click();
    const panel = active.locator('.source-panel');
    await expect(panel.getByText('Sources for S2 · E1')).toBeVisible({ timeout: 30_000 });
    const source = panel.locator('li').filter({ hasText: RELEASE });
    await expect(source).toBeVisible({ timeout: 30_000 });

    // The household's own rows settle first: `set:prefs`, `profiles` and `set:plugins` from the split, and this
    // browser's `set:devices` check-in, which RoutedLibrary sends a second after the first reads of whichever page
    // is open (here this one, since the navigation cancelled the invite page's). Counting before it lands would
    // charge that check-in to the download.
    await expect.poll(() => edge.libraries.get(household).rows.size, { timeout: 30_000 }).toBe(4);
    const before = rowCounts(edge, household);
    await source.getByRole('button', { name: 'Download', exact: true }).click();
    await expect.poll(() => hearthJobs.commands.length).toBe(1);
    expect(hearthJobs.commands[0]).toMatchObject({
      type: 'start',
      arguments: { kind: 'episode', target: { kind: 'episode', ref: `target_tv_${SERIES}_2_1` } },
    });
    // Zero legacy download rows written to any library and zero /p/* tickets redeemed.
    expect(tickets).toEqual([]);
    expect(rowCounts(edge, household)).toEqual(before);

    // The Downloads page reads durable job state from Hearth.
    await page.goto(`${E2E_ORIGIN}/downloads`);
    const card = page.locator('[data-download]').first();
    await expect(card).toContainText('Downloading 25%', { timeout: 30_000 });
    await expect(card).toContainText('Episode 1');
  } finally {
    await browser.close();
  }
});

async function switchesEpisode(browserType, viewport) {
  const browser = await browserType.launch(
    browserType === chromium
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
      : {},
  );
  try {
    const edge = newEdge({ profiles: true });
    const hearthJobs = createHearthJobs(SERIES);
    const context = await browser.newContext({ viewport: { width: 1000, height: 900 } });
    const page = await context.newPage();
    await routeHousehold(page, edge, hearthJobs);
    await splitHousehold(page, edge);

    await page.setViewportSize(viewport);
    await page.goto(`${E2E_ORIGIN}/tv/${SERIES}`);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const active = page.locator('[data-active="true"]');
    const seasons = active.getByRole('combobox', { name: 'Season', exact: true });
    const seasonTab = active.getByRole('tab', { name: 'Season 2', exact: true });
    await expect(seasons.or(seasonTab)).toBeVisible({ timeout: 30_000 });
    if (await seasons.isVisible()) await seasons.selectOption('2');
    else await seasonTab.click();
    const row = active.locator('.episode').first();
    await expect(row).toContainText('Episode 1');
    await row.getByRole('button', { name: 'Options for episode 1', exact: true }).click();
    await row.getByRole('menuitem', { name: 'Sources', exact: true }).click();

    const panel = active.locator('.source-panel');
    await expect(panel.getByText('Sources for S2 · E1')).toBeVisible();
    await expect(panel.locator('li').filter({ hasText: release(1) })).toBeVisible({
      timeout: 30_000,
    });
    const episodes = panel.getByRole('combobox', { name: 'Episode', exact: true });
    await expect(episodes).toHaveValue('1');
    await expect(episodes.locator('option')).toHaveCount(10);
    const options = await episodes.locator('option').allTextContents();
    expect(options).toHaveLength(10);
    expect(options[2]).toBe('E3 · Episode 3');

    const [heading, picker, box] = await Promise.all([
      panel.getByText('Sources for S2 · E1').boundingBox(),
      episodes.locator('..').boundingBox(),
      panel.boundingBox(),
    ]);
    expect(picker.x).toBeGreaterThan(heading.x);
    expect(picker.x + picker.width).toBeLessThanOrEqual(box.x + box.width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(viewport.width);

    await episodes.selectOption('3');
    await expect(panel.getByText('Sources for S2 · E3')).toBeVisible();
    const source = panel.locator('li').filter({ hasText: release(3) });
    await expect(source).toBeVisible({ timeout: 30_000 });
    await expect(panel.locator('li').filter({ hasText: release(1) })).toHaveCount(0);
    await expect(episodes).toHaveValue('3');

    await source.getByRole('button', { name: 'Download', exact: true }).click();
    await expect.poll(() => hearthJobs.commands.length).toBe(1);
    expect(hearthJobs.commands[0].arguments.target.ref).toBe(`target_tv_${SERIES}_2_3`);
    expect(errors).toEqual([]);
    await page.goto(`${E2E_ORIGIN}/downloads`);
    await expect(page.locator('[data-download]')).toContainText('Episode 3', { timeout: 30_000 });
  } finally {
    await browser.close();
  }
}

const needsWebKit = () =>
  test.skip(
    !process.env.CI && !existsSync(webkit.executablePath()),
    'needs WebKit: npx playwright install webkit',
  );

for (const [name, viewport] of [
  ['a phone', { width: 390, height: 844 }],
  ['a desktop', { width: 1280, height: 900 }],
]) {
  test(`Sources switch to another episode from the picker by their heading, on ${name}`, async () => {
    await switchesEpisode(chromium, viewport);
  });
  test(`Sources switch to another episode from the picker by their heading, on ${name}, in WebKit`, async () => {
    needsWebKit();
    await switchesEpisode(webkit, viewport);
  });
}

test('Sources ask a briefly unavailable plugin again after its Retry-After', async () => {
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  });
  try {
    const edge = newEdge({ profiles: true });
    const hearthJobs = createHearthJobs(SERIES);
    const context = await browser.newContext({ viewport: { width: 1000, height: 900 } });
    const page = await context.newPage();
    await routeHousehold(page, edge, hearthJobs);
    const refused = [];
    await page.route(
      `${E2E_ORIGIN}${HEARTH.base}/stream/series/${encodeURIComponent(`${IMDB}:2:2`)}.json*`,
      (route) => {
        if (refused.length) return route.fallback();
        refused.push(route.request().url());
        return route.fulfill({
          status: 503,
          headers: { 'retry-after': '1' },
          json: { error: 'busy' },
        });
      },
    );
    await splitHousehold(page, edge);

    await page.goto(`${E2E_ORIGIN}/tv/${SERIES}`);
    const active = page.locator('[data-active="true"]');
    await active.getByRole('tab', { name: 'Season 2', exact: true }).click();
    const row = active.locator('.episode').nth(1);
    await row.getByRole('button', { name: 'Options for episode 2', exact: true }).click();
    await row.getByRole('menuitem', { name: 'Sources', exact: true }).click();
    const panel = active.locator('.source-panel');
    await expect(panel.getByText('Sources for S2 · E2')).toBeVisible({ timeout: 30_000 });
    await expect.poll(() => refused.length, { timeout: 30_000 }).toBe(1);
    await expect(panel.locator('li').filter({ hasText: release(2) })).toBeVisible({
      timeout: 30_000,
    });
  } finally {
    await browser.close();
  }
});
