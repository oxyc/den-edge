import { expect, test } from '@playwright/test';
import { E2E_ORIGIN } from './base-url.mjs';
import { CODE, newEdge, routeGuestEdge } from './guest-edge.mjs';

const series = {
  id: 9,
  name: 'Remote Series',
  first_air_date: '2024-01-01',
  last_air_date: '2024-02-01',
  status: 'Ended',
  poster_path: '/poster.jpg',
  backdrop_path: '/backdrop.jpg',
  overview: 'A series for remote-control journeys.',
  external_ids: { imdb_id: 'tt9' },
  vote_average: 8,
  vote_count: 1000,
  genres: [{ id: 18, name: 'Drama' }],
  seasons: [
    { season_number: 1, name: 'Season 1', episode_count: 2 },
    { season_number: 2, name: 'Season 2', episode_count: 2 },
  ],
  last_episode_to_air: { season_number: 2, episode_number: 2 },
  aggregate_credits: { cast: [], crew: [] },
};

const episodes = (season) => ({
  episodes: [1, 2].map((episode) => ({
    episode_number: episode,
    name: `Season ${season} episode ${episode}`,
    still_path: `/s${season}e${episode}.jpg`,
    runtime: 45,
    air_date: `2024-0${season}-${episode === 1 ? '01' : '08'}`,
    overview: `Episode ${episode}.`,
  })),
});

async function numericBack(page, keyCode) {
  await page.evaluate((code) => {
    const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'keyCode', { get: () => code });
    (document.activeElement ?? window).dispatchEvent(event);
  }, keyCode);
}

async function waitForScrollToSettle(page) {
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        let last = scrollY;
        let stableFrames = 0;
        const frame = () => {
          if (scrollY === last) stableFrames += 1;
          else stableFrames = 0;
          last = scrollY;
          if (stableFrames >= 3) resolve();
          else requestAnimationFrame(frame);
        };
        requestAnimationFrame(frame);
      }),
  );
}

async function setupSeries(page, { linked = false, playback = false } = {}) {
  const edge = newEdge();
  await routeGuestEdge(page, edge);
  if (playback) {
    // A ready release has a Play action only when this device has a playback service. Keep that capability local
    // to the source-selection journey instead of weakening its assertion to the download-only fallback.
    await page.route('**/routes', (route) =>
      route.fulfill({ json: { remux: [{ url: `${E2E_ORIGIN}/remux` }] } }),
    );
    await page.route('**/remux/health', (route) => route.fulfill({ json: { status: 'ok' } }));
  }
  await page.route('**/tmdb/3/tv/9*', (route) => route.fulfill({ json: series }));
  // Player resolves the identifier through the dedicated production endpoint. Keep this more-specific route
  // after the detail route because Playwright dispatches the most recently registered matching handler first.
  await page.route('**/tmdb/3/tv/9/external_ids', (route) =>
    route.fulfill({ json: { imdb_id: series.external_ids.imdb_id } }),
  );
  await page.route('**/tmdb/3/tv/9/season/**', (route) => {
    const season = Number(new URL(route.request().url()).pathname.split('/').at(-1));
    return route.fulfill({ json: episodes(season) });
  });
  await page.route('https://image.tmdb.org/**', (route) =>
    route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="500" height="300"><rect width="500" height="300" fill="#345"/></svg>',
    }),
  );
  // Enter on the title itself. Hard-reloading immediately after onboarding can abort the still-loading
  // Home Worker/WASM in WebKit, reporting unload errors unrelated to the pairing journey being checked.
  await page.goto(`${E2E_ORIGIN}/tv/9`);
  await page.getByRole('button', { name: 'Look around instead' }).click();
  await expect(page.getByRole('navigation', { name: 'Main navigation' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Remote Series', level: 1 })).toBeVisible({
    timeout: 30_000,
  });
  if (linked) {
    // A local-only library has nothing for another device to open. Saving one real row before accepting the
    // invite starts the same relay-backed guest library used by the established pairing coverage.
    const saved = page.getByRole('button', { name: 'Watchlist', exact: true });
    await saved.click();
    await expect(saved).toHaveAttribute('aria-pressed', 'true');
    await expect(saved).not.toHaveAttribute('aria-busy', 'true');
    // The invite is consumed only during application bootstrap; leave the document so this is a fresh entry.
    await page.goto('about:blank');
    await page.goto(`${E2E_ORIGIN}/#invite=${CODE}`);
    await page
      .getByRole('dialog', { name: 'Accept this invite?' })
      .getByRole('button', { name: 'Accept', exact: true })
      .click();
    await expect(page.getByRole('dialog', { name: 'Accept this invite?' })).toBeHidden();
    await expect(page).toHaveURL(`${E2E_ORIGIN}/`);
    await expect.poll(() => edge.libraries.size, { timeout: 30_000 }).toBe(1);
    await expect.poll(() => [...edge.libraries.values()][0]?.rows.size ?? 0).toBeGreaterThan(0);
    // The relay sees the upload before the page commits its new identity and redraws in the linked library. Do
    // not navigate during that handover; the saved title on the linked Home surface is the user-visible completion
    // boundary.
    await expect
      .poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('den.links') ?? '[]').length))
      .toBe(1);
    await expect(
      page
        .getByRole('region', { name: 'Watchlist', exact: true })
        .getByRole('link', { name: /Remote Series/ }),
    ).toBeVisible({ timeout: 15_000 });
    return edge;
  }
  return edge;
}

async function installSourcePlugin(page, sourceRequests = []) {
  await page.route('**/scout/fixture-install/manifest.json', (route) =>
    route.fulfill({
      json: {
        id: 'com.den.scout',
        name: 'Fixture Scout',
        version: '1.0.0',
        resources: ['stream'],
      },
    }),
  );
  await page.route('**/scout/fixture-install/stream/series/**', (route) => {
    sourceRequests.push(decodeURIComponent(route.request().url()));
    return route.fulfill({
      json: {
        streams: [
          {
            title: 'Remote.Series.1080p.WEB.mkv',
            url: `${E2E_ORIGIN}/scout/fixture-install/play/remote-series`,
            behaviorHints: { filename: 'Remote.Series.1080p.WEB.mkv' },
            attributes: { resolution: '1080p' },
            denSource: { sourceOptionId: 'src_ready', readiness: 'ready', actions: ['play'] },
          },
        ],
      },
    });
  });
  await page.goto(`${E2E_ORIGIN}/settings`);
  await page.getByRole('button', { name: 'Plugins', exact: true }).click();
  await page
    .getByRole('region', { name: 'Plugins' })
    .getByRole('textbox', { name: 'Plugin manifest URL' })
    .fill(`${E2E_ORIGIN}/scout/fixture-install/manifest.json`);
  await page.getByRole('button', { name: 'Add plugin' }).click();
  await expect(
    page.getByRole('button', { name: `More actions for ${new URL(E2E_ORIGIN).host}` }),
  ).toBeVisible({ timeout: 30_000 });
  await page.goto(`${E2E_ORIGIN}/tv/9`);
  await expect(page.getByRole('heading', { name: 'Remote Series', level: 1 })).toBeVisible();
}

async function installDenJobsPlugin(page, resolveRequests = []) {
  const requests = [];
  const references = [];
  const jobs = [];
  const targets = new Map();
  let seq = 1;
  const advertisement = {
    version: 1,
    phase: 'active',
    cutoverId: 'tv-fixture-cutover',
    minimumClientGeneration: 1,
  };
  await page.route('**/den/fixture-install/manifest.json', (route) =>
    route.fulfill({
      json: {
        id: 'com.den.hearth',
        name: 'Fixture Den',
        version: '1.0.0',
        resources: ['stream'],
      },
    }),
  );
  await page.route('**/den/fixture-install/stream/series/**', (route) =>
    route.fulfill({
      json: {
        streams: [
          {
            title: 'Remote.Series.1080p.WEB.mkv',
            url: `${E2E_ORIGIN}/den/fixture-install/play/remote-series`,
            behaviorHints: { filename: 'Remote.Series.1080p.WEB.mkv' },
            attributes: { resolution: '1080p' },
            denSource: { sourceOptionId: 'src_ready', readiness: 'ready', actions: ['play'] },
          },
        ],
      },
    }),
  );
  await page.route('**/den/fixture-install/jobs**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (req.method() === 'GET' && url.pathname.endsWith('/jobs')) {
      return route.fulfill({
        json: {
          denJobs: advertisement,
          records: { requests, references, jobs },
          targets: [...targets.values()],
        },
      });
    }
    if (req.method() === 'POST' && url.pathname.endsWith('/jobs/targets/resolve')) {
      const body = JSON.parse(req.postData() || '{}');
      resolveRequests.push(body);
      const r = body.request;
      if (r.kind === 'season') {
        const season = Number(String(r.group.id).split(':')[1]);
        const target = { kind: 'season', ref: `target_season_${r.content.id}_${season}` };
        const descriptor = {
          target,
          content: r.content,
          group: r.group,
          name: 'Remote Series',
          season,
        };
        targets.set(target.ref, descriptor);
        return route.fulfill({ json: { target, descriptor } });
      }
      if (r.kind === 'episode') {
        const [, s, e] = String(r.video.id).split(':');
        const target = { kind: 'episode', ref: `target_ep_${r.content.id}_${s}_${e}` };
        const descriptor = {
          target,
          content: r.content,
          video: r.video,
          name: 'Remote Series',
          season: Number(s),
          episode: Number(e),
        };
        targets.set(target.ref, descriptor);
        return route.fulfill({ json: { target, descriptor } });
      }
      return route.fulfill({ status: 400, json: { error: 'bad_target_resolution' } });
    }
    if (req.method() === 'POST' && url.pathname.endsWith('/jobs')) {
      const body = JSON.parse(req.postData() || '{}');
      const target = body.arguments.target;
      const requestId = `req_${seq++}`;
      const referenceIds = [];
      const jobIds = [];
      if (target.kind === 'season') {
        const season = targets.get(target.ref)?.season ?? 1;
        requests.push({
          requestId,
          kind: 'season',
          target,
          status: 'completed',
          requestedAt: body.arguments.requestedAt,
        });
        for (const ep of [1, 2]) {
          const epTarget = { kind: 'episode', ref: `target_ep_9_${season}_${ep}` };
          targets.set(epTarget.ref, {
            target: epTarget,
            content: { namespace: 'tmdb', type: 'tv', id: '9' },
            video: {
              content: { namespace: 'tmdb', type: 'tv', id: '9' },
              id: `episode:${season}:${ep}`,
            },
            name: 'Remote Series',
            season,
            episode: ep,
          });
          const referenceId = `ref_${seq++}`;
          const jobId = `job_${seq++}`;
          referenceIds.push(referenceId);
          jobIds.push(jobId);
          references.push({ referenceId, requestId, jobId, status: 'completed' });
          jobs.push({
            jobId,
            target: epTarget,
            state: 'completed',
            attempt: 1,
            actions: [],
            createdAt: body.arguments.requestedAt,
            updatedAt: body.arguments.requestedAt,
          });
        }
      } else {
        const referenceId = `ref_${seq++}`;
        const jobId = `job_${seq++}`;
        referenceIds.push(referenceId);
        jobIds.push(jobId);
        requests.push({
          requestId,
          kind: target.kind,
          target,
          status: 'completed',
          requestedAt: body.arguments.requestedAt,
        });
        references.push({ referenceId, requestId, jobId, status: 'completed' });
        jobs.push({
          jobId,
          target,
          state: 'completed',
          attempt: 1,
          actions: [],
          createdAt: body.arguments.requestedAt,
          updatedAt: body.arguments.requestedAt,
        });
      }
      return route.fulfill({
        json: {
          commandId: body.commandId,
          denJobs: advertisement,
          requestId,
          referenceIds,
          jobIds,
        },
      });
    }
    return route.fulfill({ status: 404, json: { error: 'not_found' } });
  });
  await page.goto(`${E2E_ORIGIN}/settings`);
  await page.getByRole('button', { name: 'Plugins', exact: true }).click();
  await page
    .getByRole('region', { name: 'Plugins' })
    .getByRole('textbox', { name: 'Plugin manifest URL' })
    .fill(`${E2E_ORIGIN}/den/fixture-install/manifest.json`);
  await page.getByRole('button', { name: 'Add plugin' }).click();
  await expect(
    page.getByRole('button', { name: `More actions for ${new URL(E2E_ORIGIN).host}` }),
  ).toBeVisible({ timeout: 30_000 });
  await page.goto(`${E2E_ORIGIN}/tv/9`);
  await expect(page.getByRole('heading', { name: 'Remote Series', level: 1 })).toBeVisible();
}

test('Tizen 3 preserves queued managed-playback receipts for a capable linked device', async ({
  page,
}) => {
  test.skip(
    process.env.DEN_TIZEN_VERSION !== '3.0',
    'only the Tizen 3 build permanently excludes receipt crypto',
  );
  const receiptRequests = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.startsWith('/playback/receipts/'))
      receiptRequests.push(`${request.method()} ${new URL(request.url()).pathname}`);
  });

  await setupSeries(page, { linked: true, playback: true });
  await expect(
    page
      .getByRole('region', { name: 'Watchlist', exact: true })
      .getByRole('link', { name: /Remote Series/ }),
  ).toBeVisible();
  await page.goto(`${E2E_ORIGIN}/tv/9`);
  await expect(page.getByRole('heading', { name: 'Remote Series', level: 1 })).toBeVisible();
  const play = page.locator('header.hero').getByRole('link', { name: 'Play', exact: true });
  await play.focus();
  await page.keyboard.press('Enter');
  await expect(
    page.getByText(
      'This TV cannot recover managed-playback progress after the page closes. Keep Den open, or link a phone or computer in Settings › Connections.',
      { exact: true },
    ),
  ).toBeVisible();
  const recovery = page.getByRole('button', { name: 'Connections' });
  await expect(recovery).toBeVisible();
  await recovery.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(`${E2E_ORIGIN}/settings`);
  await expect(page.getByRole('button', { name: /Linked devices/ })).toBeVisible();
  expect(receiptRequests).toEqual([]);
});

test('Tizen 3 names the supported-browser administration handoffs', async ({ page }) => {
  test.skip(
    process.env.DEN_TIZEN_VERSION !== '3.0',
    'only the Tizen 3 viewer omits guest administration',
  );

  const assistantRequests = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/assistant') || path.startsWith('/oauth/connections'))
      assistantRequests.push(`${request.method()} ${path}`);
  });
  await setupSeries(page, { linked: true });
  // Give the reduced target the strongest otherwise-offered state: a linked household with a durable compound marker.
  // The viewer must still compile out the coordinator and replace the destructive continuation with its handoff.
  await page.evaluate(() => {
    const [link] = JSON.parse(localStorage.getItem('den.links') ?? '[]');
    localStorage.setItem(
      'den.keyReset',
      JSON.stringify({
        from: link.libraryKey,
        to: link.libraryKey,
        device: 'tizen3-fixture',
        compound: true,
      }),
    );
  });
  await page.goto(`${E2E_ORIGIN}/settings`);

  const sectionNavigation = page.getByRole('navigation', { name: 'Settings sections' });
  const contentSection = sectionNavigation.getByRole('link', { name: 'Content' });
  const connectionsSection = sectionNavigation.getByRole('link', { name: 'Connections' });
  const sharingSection = sectionNavigation.getByRole('link', { name: 'Sharing' });
  const assistantsSection = sectionNavigation.getByRole('link', { name: 'Assistants' });
  await contentSection.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(`${E2E_ORIGIN}/settings#content`);
  await expect(
    page.getByText('This TV is viewer-only. Profile administration is not available on this TV.', {
      exact: true,
    }),
  ).toBeVisible();
  const pinHandoff = page.getByRole('button', {
    name: 'Manage the Owner PIN in a supported browser Owner PIN administration is not available on this TV',
  });
  await expect(pinHandoff).toBeVisible();
  await waitForScrollToSettle(page);
  await page.keyboard.press('ArrowRight');
  await expect(pinHandoff).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(
    page.getByText(
      'On a phone or computer linked to this household, open Den › Settings › Content to set, change, or remove the Owner PIN.',
      { exact: true },
    ),
  ).toBeVisible();
  await expect(page.getByText(`${E2E_ORIGIN}/settings#content`, { exact: true })).toBeVisible();
  await expect(page.getByLabel('Owner PIN', { exact: true })).toHaveCount(0);

  await contentSection.focus();
  await page.keyboard.press('ArrowDown');
  await expect(connectionsSection).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(`${E2E_ORIGIN}/settings#connections`);
  await expect(page.getByRole('button', { name: /SIMKL|Trakt/ })).toHaveCount(0);
  await connectionsSection.focus();
  await page.keyboard.press('ArrowDown');
  await expect(sharingSection).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(`${E2E_ORIGIN}/settings#sharing`);

  const handoff = page.getByRole('button', {
    name: 'Manage guests in a supported browser Guest administration is not available on this TV',
  });
  await expect(handoff).toBeVisible();
  await page.keyboard.press('ArrowRight');
  await expect(handoff).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(
    page.getByText(
      'In Den on a browser linked to this household, open Settings › Sharing to invite, extend, limit, relink, or revoke a guest.',
      { exact: true },
    ),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Invite a guest Lend your addons' })).toHaveCount(
    0,
  );
  const resetHandoff = page.getByRole('button', {
    name: 'Reset profile keys in a supported browser Profile key reset is not available on this TV',
  });
  await expect(resetHandoff).toBeVisible();
  await resetHandoff.focus();
  await page.keyboard.press('Enter');
  await expect(
    page.getByText(
      'In Den on a browser linked to this household, open Settings › Connections › Linked devices to reset every profile library key together.',
      { exact: true },
    ),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reset library keys…' })).toHaveCount(0);

  // The reduced focus graph owns a truthful Web handoff, while the connector, policy and queue lanes remain absent.
  await sharingSection.focus();
  await page.keyboard.press('ArrowDown');
  await expect(assistantsSection).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(`${E2E_ORIGIN}/settings#assistants`);
  const assistantsHandoff = page.getByRole('button', {
    name: 'Manage assistants in a supported browser Assistant connections are not available on this TV',
  });
  await page.keyboard.press('ArrowRight');
  await expect(assistantsHandoff).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(
    page.getByText(
      'On a phone or computer linked to this household, open Den › Settings › Assistants.',
      { exact: true },
    ),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Connector address' })).toHaveCount(0);
  expect(assistantRequests).toEqual([]);
});

test('remote changes seasons from the focused season tab', async ({ page }) => {
  await setupSeries(page);

  const season1 = page.getByRole('tab', { name: 'Season 1' });
  const season2 = page.getByRole('tab', { name: 'Season 2' });
  // Isolate the tab contract before the end-to-end journey below: the one direct focus avoids a heuristic
  // traversal hiding a single swallowed remote press.
  await season1.focus();
  await expect(season1).toHaveAttribute('aria-selected', 'true');

  await page.keyboard.press('ArrowRight');
  await expect(season2).toBeFocused();
  await expect(season2).toHaveAttribute('aria-selected', 'true');
  await expect(
    page.getByRole('link', { name: 'Play episode 1: Season 2 episode 1' }),
  ).toBeVisible();

  const firstEpisode = page.getByRole('link', {
    name: 'Play episode 1: Season 2 episode 1',
  });
  const secondEpisode = page.getByRole('link', {
    name: 'Play episode 2: Season 2 episode 2',
  });
  await secondEpisode.focus();
  await page.keyboard.press('ArrowUp');
  await expect(firstEpisode).toBeFocused();

  await firstEpisode.focus();
  await page.keyboard.press('ArrowUp');
  await expect(season2).toBeFocused();
});

test('TV detail utility buttons share the large action height', async ({ page }) => {
  await setupSeries(page, { playback: true });

  const watchlist = page.getByRole('button', { name: 'Watchlist', exact: true });
  const seen = page.getByRole('button', { name: 'Mark watched', exact: true });
  await expect(watchlist).toBeVisible();
  await expect(seen).toBeVisible();
  const [watchlistBox, seenBox] = await Promise.all([watchlist.boundingBox(), seen.boundingBox()]);
  expect(watchlistBox).not.toBeNull();
  expect(seenBox).not.toBeNull();
  expect(watchlistBox.height).toBe(58);
  expect(watchlistBox.height).toBe(seenBox.height);

  const seasons = page.getByRole('region', { name: 'Episodes' });
  const firstEpisode = page.getByRole('link', {
    name: 'Play episode 1: Season 1 episode 1',
  });
  const episodeMenu = page.getByRole('button', { name: 'Options for episode 1' });
  const [seasonsBox, menuBox] = await Promise.all([
    seasons.boundingBox(),
    episodeMenu.boundingBox(),
  ]);
  expect(seasonsBox).not.toBeNull();
  expect(menuBox).not.toBeNull();
  expect(seasonsBox.width).toBe(1280);
  expect(seasonsBox.x + seasonsBox.width - (menuBox.x + menuBox.width)).toBe(12);
  await expect(firstEpisode.locator('strong')).toHaveCSS('font-size', '28px');
  await expect(firstEpisode.locator('.facts')).toHaveCSS('font-size', '24px');
  await expect(page.getByRole('button', { name: 'Not for me' })).toHaveCSS('font-size', '24px');
});

test('opening a TV detail focuses Play and keeps a saved Watchlist visually secondary', async ({
  page,
}) => {
  await setupSeries(page, { playback: true });
  await installSourcePlugin(page);

  const play = page.locator('header.hero').getByRole('link', { name: 'Play', exact: true });
  const watchlist = page.getByRole('button', { name: 'Watchlist', exact: true });
  await watchlist.focus();
  await page.keyboard.press('Enter');
  await expect(watchlist).toHaveAttribute('aria-pressed', 'true');
  await expect(watchlist).not.toHaveAttribute('aria-busy', 'true');
  const [watchlistBackground, playBackground] = await Promise.all([
    watchlist.evaluate((node) => getComputedStyle(node).backgroundColor),
    play.evaluate((node) => getComputedStyle(node).backgroundColor),
  ]);
  expect(watchlistBackground).not.toBe(playBackground);

  const home = page
    .getByRole('navigation', { name: 'Main navigation' })
    .getByRole('link', { name: 'Home', exact: true });
  await home.focus();
  await page.keyboard.press('Enter');
  // A windowed shelf holds a title as a transparent placeholder link until the row is placed, then replaces it with
  // the card. Select the card the remote lands on, not the placeholder that is about to leave the page.
  const card = page
    .getByRole('region', { name: 'Watchlist', exact: true })
    .getByRole('link', { name: /Remote Series/ })
    .and(page.locator('.card'));
  await expect(card).toBeVisible({ timeout: 30_000 });
  await card.focus();
  await page.keyboard.press('Enter');

  await expect(page).toHaveURL(/\/tv\/9/);
  await expect(play).toBeFocused();
});

test('remote reveals an off-screen episode without animating every intermediate frame', async ({
  page,
}) => {
  await setupSeries(page);

  const firstEpisode = page.getByRole('link', {
    name: 'Play episode 1: Season 1 episode 1',
  });
  const secondEpisode = page.getByRole('link', {
    name: 'Play episode 2: Season 1 episode 2',
  });
  await expect(secondEpisode).toBeVisible();
  await page.evaluate(() => scrollTo(0, 0));
  await firstEpisode.evaluate((node) => node.focus({ preventScroll: true }));
  expect(await page.evaluate(() => scrollY)).toBe(0);
  await page.evaluate(() => {
    window.__episodeRevealScrolls = 0;
    window.__countEpisodeRevealScroll = () => window.__episodeRevealScrolls++;
    addEventListener('scroll', window.__countEpisodeRevealScroll, { passive: true });
  });

  await page.keyboard.press('ArrowDown');
  await expect(secondEpisode).toBeFocused();
  const result = await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            removeEventListener('scroll', window.__countEpisodeRevealScroll);
            const box = document.activeElement?.getBoundingClientRect();
            resolve({
              events: window.__episodeRevealScrolls,
              scrollY,
              fullyVisible: !!box && box.top >= 0 && box.bottom <= innerHeight,
            });
          }),
        ),
      ),
  );
  expect(result.fullyVisible).toBe(true);
  expect(result.scrollY).toBeGreaterThan(0);
  expect(result.events).toBeLessThanOrEqual(2);
});

test('season download asks for its target instead of inheriting the focused tab', async ({
  page,
}) => {
  const resolveRequests = [];
  await setupSeries(page);
  await installDenJobsPlugin(page, resolveRequests);

  const season2 = page.getByRole('tab', { name: 'Season 2' });
  await season2.focus();
  await page.keyboard.press('Enter');
  await expect(season2).toHaveAttribute('aria-selected', 'true');
  await expect(
    page.getByRole('link', { name: 'Play episode 1: Season 2 episode 1' }),
  ).toBeVisible();
  resolveRequests.length = 0;

  const download = page.getByRole('button', { name: 'Download a season' });
  const [downloadIcon, downloadLabel] = await Promise.all([
    download.locator('svg').boundingBox(),
    download.getByText('Download', { exact: true }).boundingBox(),
  ]);
  expect(downloadIcon).not.toBeNull();
  expect(downloadLabel).not.toBeNull();
  expect(
    Math.abs(
      downloadIcon.y + downloadIcon.height / 2 - (downloadLabel.y + downloadLabel.height / 2),
    ),
  ).toBeLessThan(2);
  await download.focus();
  await page.keyboard.press('Enter');
  const firstSeason = page.getByRole('menuitem', { name: 'Season 1', exact: true });
  await expect(firstSeason).toBeFocused();
  await page.keyboard.press('Enter');

  await expect(season2).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('status')).toContainText('2 already ready');
  await expect
    .poll(() =>
      resolveRequests.some(
        (body) => body.request?.kind === 'season' && body.request?.group?.id === 'season:1',
      ),
    )
    .toBe(true);
  expect(
    resolveRequests.some(
      (body) => body.request?.kind === 'season' && body.request?.group?.id === 'season:2',
    ),
  ).toBe(false);
});

test('watched action chooses a season without changing the episode tab', async ({ page }) => {
  await setupSeries(page);
  const season2 = page.getByRole('tab', { name: 'Season 2' });
  await season2.focus();
  await page.keyboard.press('Enter');
  await expect(season2).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('button', { name: /Mark season 2/ })).toHaveCount(0);

  const seen = page.getByRole('button', { name: 'Mark watched', exact: true });
  await expect(seen).toHaveCSS('display', 'flex');
  const [seenIcon, seenLabel] = await Promise.all([
    seen.locator('svg').boundingBox(),
    seen.getByText('Seen', { exact: true }).boundingBox(),
  ]);
  expect(seenIcon).not.toBeNull();
  expect(seenLabel).not.toBeNull();
  expect(
    Math.abs(seenIcon.y + seenIcon.height / 2 - (seenLabel.y + seenLabel.height / 2)),
  ).toBeLessThan(2);
  await seen.focus();
  await page.keyboard.press('Enter');
  const season1 = page.getByRole('menuitemcheckbox', { name: 'Season 1', exact: true });
  await expect(season1).toHaveAttribute('aria-checked', 'false');
  await season1.focus();
  await page.keyboard.press('Enter');

  await expect(page.getByText('2 of 4 watched', { exact: true })).toBeVisible();
  await expect(season2).toHaveAttribute('aria-selected', 'true');
  await seen.focus();
  await page.keyboard.press('Enter');
  await expect(season1).toHaveAttribute('aria-checked', 'true');
});

test('remote reaches the actions on a saved title without hover', async ({ page }) => {
  await setupSeries(page);

  const watchlist = page.getByRole('button', { name: 'Watchlist', exact: true });
  await watchlist.focus();
  await page.keyboard.press('Enter');
  await expect(watchlist).toHaveAttribute('aria-pressed', 'true');
  await expect(watchlist).not.toHaveAttribute('aria-busy', 'true');

  await page.goto(`${E2E_ORIGIN}/watchlist`);
  const card = page.getByRole('link', { name: /Remote Series/ }).first();
  await expect(card).toBeVisible({ timeout: 30_000 });
  await card.focus();
  await page.keyboard.press('ArrowUp');
  const markWatched = page.getByRole('button', { name: 'Mark watched Remote Series' });
  await expect(markWatched).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(
    page.getByRole('region', { name: 'Watched' }).getByRole('link', { name: /Remote Series/ }),
  ).toBeVisible();
});

test('pairing keeps remote focus as its code becomes an approval', async ({ browser, page }) => {
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => {
    globalThis.ClipboardItem = class RefusesPromisedBlob {
      constructor() {
        throw new TypeError('This engine accepts a Blob, not a promised Blob');
      }
    };
  });
  const edge = await setupSeries(page, { linked: true });
  // Accepting the invite has just started the household Worker. Enter Settings as the TV does instead of tearing
  // that Worker down with an immediate hard navigation while WebKit is still completing its IndexedDB transaction.
  const settings = page.getByRole('link', { name: 'Settings', exact: true });
  await settings.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(`${E2E_ORIGIN}/settings`);

  const linkedDevices = page.getByRole('button', { name: /Linked devices/ });
  await linkedDevices.focus();
  await page.keyboard.press('Enter');
  const region = page.getByRole('region', { name: 'Linked devices' });
  const getCode = region.getByRole('button', { name: 'Get a code' });
  await getCode.focus();
  await page.keyboard.press('Enter');

  const code = region.locator('.code[role="button"]');
  await expect(code).toBeVisible();
  await expect(code).toBeFocused();
  const codeText = await code.textContent();

  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  try {
    const joiner = await context.newPage();
    await routeGuestEdge(joiner, edge);
    await joiner.goto(E2E_ORIGIN);
    await joiner.getByLabel('Link code, twelve characters').fill(codeText ?? '');
    await joiner.getByLabel('This device’s name').fill('Bedroom TV');
    await joiner.getByRole('button', { name: 'Link', exact: true }).click();

    const allow = region.getByRole('button', { name: 'Allow', exact: true });
    await expect(allow).toBeVisible();
    await expect(allow).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(joiner.getByRole('heading', { name: 'Open your Den library' })).toBeHidden();
    await expect(region.getByRole('button', { name: 'Get a code' })).toBeFocused();
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});

test('a promised-Blob clipboard refusal cannot strand a failed pairing', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => {
    globalThis.ClipboardItem = class RefusesPromisedBlob {
      constructor() {
        throw new TypeError('This engine accepts a Blob, not a promised Blob');
      }
    };
  });
  await setupSeries(page, { linked: true });
  await page.route('**/pair/new', (route) => route.fulfill({ status: 503, json: {} }));
  const settings = page.getByRole('link', { name: 'Settings', exact: true });
  await settings.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(`${E2E_ORIGIN}/settings`);
  await page.getByRole('button', { name: /Linked devices/ }).click();
  const region = page.getByRole('region', { name: 'Linked devices' });
  await region.getByRole('button', { name: 'Get a code' }).click();
  await expect(region.getByText('Too many pairings started here just now.')).toBeVisible();
  await expect(region.getByRole('button', { name: 'Get a code' })).toBeEnabled();
  expect(errors).toEqual([]);
});

test('hardware Back leaves recovery editing, then closes its Settings row', async ({ page }) => {
  // Focus restoration gives up after its own 1.5 s timer (`tv/navigation.ts`): the test moves the clock past it.
  await page.clock.install();
  await setupSeries(page);
  await page.goto(`${E2E_ORIGIN}/settings`);

  const recoveryRow = page.getByRole('button', { name: /Recovery code/ });
  await recoveryRow.focus();
  await page.keyboard.press('Enter');
  await expect(recoveryRow).toHaveAttribute('aria-expanded', 'true');

  const recoveryCode = page.getByRole('region', { name: 'Recovery code' }).getByRole('textbox');
  await recoveryCode.focus();
  await page.keyboard.press('Enter');
  await page.keyboard.type('ABCD');
  await numericBack(page, 461);
  await expect(recoveryCode).toBeFocused();
  await expect(recoveryRow).toHaveAttribute('aria-expanded', 'true');

  await numericBack(page, 461);
  await expect(recoveryRow).toHaveAttribute('aria-expanded', 'false');
  await page.clock.runFor(1_600);
  await expect(recoveryRow).toBeFocused();
});

test('episode Sources hands remote focus to the ranked source choices', async ({
  page,
}, testInfo) => {
  await setupSeries(page, { playback: true });
  await installSourcePlugin(page);

  const search = page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', {
    name: 'Search',
    exact: true,
  });
  const titlePlay = page.locator('header.hero').getByRole('link', { name: 'Play', exact: true });
  await search.focus();
  await page.keyboard.press('ArrowDown');
  await expect(titlePlay).toBeFocused();

  const episodeMenu = page.getByRole('button', { name: 'Options for episode 1' });
  await expect(episodeMenu).toBeVisible({ timeout: 30_000 });
  await episodeMenu.focus();
  await page.keyboard.press('Enter');
  const sourcesAction = page.getByRole('menuitem', { name: 'Sources', exact: true });
  await expect(sourcesAction).toBeVisible();
  await sourcesAction.focus();
  await page.keyboard.press('Enter');

  const disclosure = page.getByRole('button', { name: /Sources, 1 available/ });
  await expect(disclosure).toBeFocused();
  const play = page
    .getByRole('listitem')
    .filter({ hasText: 'Remote.Series.1080p.WEB.mkv' })
    .getByRole('link', { name: 'Play', exact: true });
  await expect(play).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await expect(play).toBeFocused();
  await page.screenshot({ path: testInfo.outputPath('sources-focus.png') });
  await page.keyboard.press('ArrowUp');
  await expect(disclosure).toBeFocused();
});

test('episode overflow exposes the Apple TV actions without a TV handoff', async ({ page }) => {
  await setupSeries(page);
  await installDenJobsPlugin(page);

  const options = page.getByRole('button', { name: 'Options for episode 1' });
  await options.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('menuitem', { name: 'Sources', exact: true })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Start download', exact: true })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Play on TV', exact: true })).toHaveCount(0);

  const mark = page.getByRole('menuitem', { name: 'Mark watched', exact: true });
  await mark.focus();
  await page.keyboard.press('Enter');
  await expect(mark).toHaveCount(0);
  // The menu closes immediately; wait for the library write to come back before asserting the next menu state.
  await expect(page.getByText('1 of 4 watched', { exact: true })).toBeVisible();
  await options.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('menuitem', { name: 'Mark unwatched', exact: true })).toBeVisible();

  const start = page.getByRole('menuitem', { name: 'Start download', exact: true });
  await start.focus();
  await page.keyboard.press('Enter');
  await expect(
    page.getByText('This episode is already ready to play.', { exact: true }),
  ).toBeVisible();
});
