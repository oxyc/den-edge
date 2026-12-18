import { test, expect, chromium } from '@playwright/test';
import { guardNetwork, routeTmdb } from './network.mjs';
import { E2E_ORIGIN } from './base-url.mjs';
const art =
  '<svg xmlns="http://www.w3.org/2000/svg" width="500" height="281"><rect width="500" height="281" fill="#264c68"/></svg>';
const credits = {
  cast: [
    { id: 7, name: 'A Person', profile_path: '/person.jpg', roles: [{ character: 'Detective' }] },
  ],
};
const series = {
  name: 'The Series',
  original_language: 'sv',
  first_air_date: '2020-01-01',
  last_air_date: '2024-02-01',
  status: 'Ended',
  poster_path: '/poster.jpg',
  backdrop_path: '/backdrop.jpg',
  overview: 'A mystery unfolds in a remote village. Every clue connects to the past.',
  external_ids: { imdb_id: 'tt9' },
  vote_average: 7.6,
  vote_count: 1250,
  genres: [
    { id: 18, name: 'Drama' },
    { id: 9648, name: 'Mystery' },
  ],
  seasons: [
    { season_number: 1, name: 'Season 1', episode_count: 2 },
    { season_number: 2, name: 'Season 2', episode_count: 2 },
    { season_number: 0, name: 'Specials', episode_count: 1 },
  ],
  last_episode_to_air: { season_number: 2, episode_number: 1 },
  aggregate_credits: credits,
  spoken_languages: [{ iso_639_1: 'sv', english_name: 'Swedish' }],
  production_countries: [{ iso_3166_1: 'SE', name: 'Sweden' }],
  networks: [{ name: 'Netflix' }],
  content_ratings: { results: [{ iso_3166_1: 'FI', rating: '16' }] },
  'watch/providers': {
    results: {
      FI: {
        link: 'https://www.themoviedb.org/tv/9/watch',
        flatrate: [
          {
            provider_id: 1796,
            provider_name: 'Netflix Standard with Ads',
            logo_path: '/netflix-ads.jpg',
          },
        ],
      },
    },
  },
};
const episodes = (n) => ({
  episodes: [
    {
      episode_number: 1,
      name: `Season ${n} premiere`,
      still_path: `/s${n}.jpg`,
      runtime: 51,
      air_date: '2024-01-01',
      overview: 'Episode 1: The investigation begins.',
    },
    {
      episode_number: 2,
      name: n === 2 ? 'Coming soon' : 'Second episode',
      still_path: '/still.jpg',
      runtime: 48,
      air_date: n === 2 ? '2099-06-30' : '2024-01-08',
      overview: 'The investigation reaches a future turning point.',
    },
    // Due two days out: a streaming service may already have released it, so it plays like an aired one.
    ...(n === 2
      ? [
          {
            episode_number: 3,
            name: 'Out early',
            still_path: '/still.jpg',
            runtime: 50,
            air_date: daysFromToday(2),
            overview: 'Released before its broadcast slot.',
          },
        ]
      : []),
  ],
});
/** A local calendar date `days` from today, as TMDB writes it (`YYYY-MM-DD`). */
function daysFromToday(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
const film = (id, name, year) => ({
  id,
  media_type: 'movie',
  title: name,
  release_date: `${year}-01-01`,
  poster_path: '/poster.jpg',
});
const providerDirectory = (r, id = 8) =>
  r.fulfill({
    json: {
      results: [
        {
          provider_id: id,
          provider_name: 'Netflix',
          logo_path: '/netflix.jpg',
          display_priority: 1,
        },
        {
          provider_id: 1796,
          provider_name: 'Netflix Standard with Ads',
          logo_path: '/netflix-ads.jpg',
          display_priority: 9,
        },
      ],
    },
  });
async function setup(
  page,
  {
    seasonGate = Promise.resolve(),
    ratingsGate = Promise.resolve(),
    answerProviderDirectory = providerDirectory,
  } = {},
) {
  await guardNetwork(page);
  const requests = [];
  await page.route('**/atlas/index/studios/*/*.json', (r) =>
    r.fulfill({
      json: {
        studios: r.request().url().endsWith('/series/9.json')
          ? [{ id: 'Q174811', name: 'Studio Ghibli' }]
          : [],
      },
    }),
  );
  await page.route('**/atlas/index/similar/**', (r) => r.fulfill({ json: { ids: [], mixed: [] } }));
  await page.route('**/atlas/index/suggest.json', (r) => {
    const { seeds } = r.request().postDataJSON();
    return r.fulfill({
      json: {
        perSeed: seeds.map((seed) => ({ seed, ids: [], mixed: [] })),
        pooled: [],
        pooledMixed: [],
      },
    });
  });
  await page.route('**/atlas/index/franchise/*/*.json', (r) => r.fulfill({ json: {} }));
  await page.route('**/metadata/title/query', (r) => r.fulfill({ json: { entries: [] } }));
  await page.route('**/atlas/index/filter/all/titles.json?*', (r) => {
    const url = new URL(r.request().url());
    if (url.searchParams.get('sel') === 'country:SE,language:sv')
      return r.fulfill({
        json: {
          order: 'votes',
          titles: [
            {
              type: 'series',
              id: 10,
              title: 'Another Swedish Series',
              year: 2022,
              posterPath: '/swedish.jpg',
              originalLanguage: 'sv',
            },
          ],
        },
      });
    if (url.searchParams.get('sel') !== 'studio:Q174811') return r.fallback();
    return r.fulfill({
      json: {
        order: 'votes',
        titles:
          url.searchParams.get('skip') === '24'
            ? []
            : [
                {
                  type: 'movie',
                  id: 129,
                  title: 'Spirited Away',
                  year: 2001,
                  posterPath: '/spirited.jpg',
                  rating: 8.5,
                  votes: 19000,
                },
              ],
      },
    });
  });
  await page.route('**/atlas/index/filter/series/titles.json?*', (r) => {
    const url = new URL(r.request().url());
    if (url.searchParams.get('sel') !== 'language:sv') return r.fallback();
    return r.fulfill({
      json: {
        order: 'votes',
        titles: [
          {
            type: 'series',
            id: 10,
            title: 'Another Swedish Series',
            year: 2022,
            posterPath: '/swedish.jpg',
            originalLanguage: 'sv',
          },
        ],
      },
    });
  });
  await page.route('https://image.tmdb.org/**', (r) =>
    r.fulfill({ contentType: 'image/svg+xml', body: art }),
  );
  await page.route('**/ratings/imdb/**', async (r) => {
    await ratingsGate;
    await r.fulfill({
      json: {
        Response: 'True',
        imdbRating: '8.2',
        imdbVotes: '35,000',
        Awards: 'Won 2 awards.',
        Ratings: [
          { Source: 'Rotten Tomatoes', Value: '90%' },
          { Source: 'Metacritic', Value: '78/100' },
        ],
      },
    });
  });
  await routeTmdb(page, async (r) => {
    const path = new URL(r.request().url()).pathname;
    requests.push(path);
    if (path.endsWith('/watch/providers/movie') || path.endsWith('/watch/providers/tv'))
      return answerProviderDirectory(r);
    if (path.includes('/season/')) {
      const n = Number(path.split('/').at(-1));
      if (n === 2) await seasonGate;
      return r.fulfill({ json: episodes(n) });
    }
    if (path.includes('combined_credits'))
      return r.fulfill({
        json: {
          cast: [
            film(20, 'Latest acting', 2025),
            film(21, 'Earlier acting', 2010),
            {
              id: 22,
              media_type: 'tv',
              name: 'Guest Series',
              first_air_date: '2024-01-01',
              poster_path: '/poster.jpg',
            },
          ],
          crew: [
            { ...film(30, 'New Director Film', 2026), department: 'Directing', job: 'Director' },
            { ...film(31, 'Old Director Film', 2001), department: 'Directing', job: 'Director' },
            ...Array.from({ length: 24 }, (_, i) => ({
              ...film(500 + i, 'Production ' + i, 2026 - i),
              department: 'Production',
              job: 'Producer',
            })),
          ],
        },
      });
    if (path.includes('/person/'))
      return r.fulfill({
        json: {
          name: 'A Person',
          profile_path: '/person.jpg',
          known_for_department: 'Directing',
          biography: 'A career in film and television. '.repeat(50),
        },
      });
    if (path.includes('/tv/')) return r.fulfill({ json: series });
    return r.fulfill({
      json: {
        title: 'A Film',
        external_ids: { imdb_id: 'tt42' },
        poster_path: '/poster.jpg',
        overview: 'A feature film.',
        credits: { cast: [{ id: 7, name: 'A Person', profile_path: '/person.jpg' }] },
      },
    });
  });
  await page.route('**/scout/config/stream/**', (r) =>
    r.fulfill({
      json: {
        streams: [
          {
            title: 'Episode.1080p.WEB.mkv',
            url: 'http://scout.internal/p/ready',
            behaviorHints: { filename: 'Episode.1080p.WEB.mkv' },
            attributes: { resolution: '1080p', audio: 'AAC', sizeBytes: 1024 ** 3 },
            denSource: { sourceOptionId: 'src_ready', readiness: 'ready', actions: ['play'] },
          },
          {
            title: 'Episode.4K.mkv',
            url: 'http://scout.internal/p/download',
            behaviorHints: { filename: 'Episode.4K.mkv' },
            attributes: { resolution: '2160p' },
            denSource: {
              sourceOptionId: 'src_download',
              readiness: 'unavailable',
              actions: ['prepare'],
            },
          },
        ],
      },
    }),
  );
  await page.addInitScript(() => {
    window.plays = [];
    document.addEventListener('fixture:play', (e) => window.plays.push(e.detail));
  });
  return requests;
}

for (const width of [390, 834, 1280])
  test(`detail parity: artwork, air dates, actions and ratings at ${width}px`, async () => {
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    });
    try {
      const page = await browser.newPage({
        viewport: { width, height: 900 },
        hasTouch: width < 1000,
      });
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      let releaseRatings;
      const ratingsGate = new Promise((r) => (releaseRatings = r));
      await setup(page, { ratingsGate });
      // The fixture is a file on the dev server, so the title's path is taken before the app mounts: one
      // document, and the title is the first history entry, exactly as opening its link would give.
      await page.addInitScript(() => history.replaceState(null, '', '/tv/9'));
      await page.goto(`${E2E_ORIGIN}/test/detail-parity.html`);
      const active = page.locator('[data-active="true"]');
      await expect(active.locator('h1')).toHaveText('The Series');
      const before = await active.locator('.hero').boundingBox();
      releaseRatings();
      await expect(active.getByText('IMDb', { exact: true })).toBeVisible();
      expect((await active.locator('.hero').boundingBox()).height).toBe(before.height);
      await expect(active.getByText('2020–2024', { exact: true })).toBeVisible();
      await expect(active.getByText('16', { exact: true })).toBeVisible();
      await expect(active.getByRole('link', { name: '2020–2024' })).toHaveAttribute(
        'href',
        '/search?c=decade-2020',
      );
      await expect(active.getByRole('link', { name: 'Series', exact: true })).toHaveAttribute(
        'href',
        '/search?type=tv',
      );
      await expect(active.getByRole('link', { name: 'Drama' })).toHaveAttribute(
        'href',
        '/search?type=tv&c=genre-18',
      );
      await expect(active.getByRole('link', { name: 'Swedish', exact: true })).toHaveAttribute(
        'href',
        '/search?c=lang-sv',
      );
      await expect(
        active.getByRole('link', { name: 'Sweden', exact: true }).first(),
      ).toHaveAttribute('href', '/search?c=country-SE');
      await expect(
        active.getByRole('link', { name: 'Studio Ghibli', exact: true }).first(),
      ).toHaveAttribute('href', '/search?c=studio-Q174811');
      for (const separator of [
        active.locator('.genres .separator').first(),
        active.locator('.production .separator').first(),
      ]) {
        await expect(separator).toHaveCount(1);
        expect(
          await separator.evaluate((node) => parseFloat(getComputedStyle(node).marginInlineStart)),
        ).toBeGreaterThan(0);
      }
      await expect(active.getByRole('link', { name: 'Browse Netflix' })).toHaveAttribute(
        'href',
        '/service/8-fi-netflix',
      );
      await expect(active.getByRole('link', { name: 'JustWatch' })).toHaveAttribute(
        'href',
        'https://www.themoviedb.org/tv/9/watch',
      );
      const watchedMenu = active.getByRole('button', { name: 'Mark watched', exact: true });
      await expect(watchedMenu).toBeVisible();
      await watchedMenu.click();
      await expect(active.getByRole('menuitemcheckbox', { name: 'Whole series' })).toBeFocused();
      await expect(active.getByRole('menuitemcheckbox', { name: 'Season 1' })).toBeVisible();
      await page.keyboard.press('Escape');

      const promotedSources = active
        .locator('header.hero')
        .getByRole('button', { name: 'Sources', exact: true });
      if (width < 760) await expect(promotedSources).toBeHidden();
      else await expect(promotedSources).toBeVisible();

      const playbackHref = '/tv/9-the-series?season=1&episode=1&play=1';
      await expect(active.locator('header.hero .split-main')).toHaveAttribute('href', playbackHref);
      await expect(active.locator('header.hero .continue')).toHaveAttribute('href', playbackHref);

      if (width === 1280) {
        const watchlist = active.getByRole('button', { name: 'Watchlist', exact: true });
        const [continueBox, heroBox, watchlistBox, watchedMenuBox] = await Promise.all([
          active.locator('header.hero .continue').boundingBox(),
          active.locator('header.hero').boundingBox(),
          watchlist.boundingBox(),
          watchedMenu.boundingBox(),
        ]);
        expect(continueBox).not.toBeNull();
        expect(heroBox).not.toBeNull();
        expect(watchlistBox).not.toBeNull();
        expect(watchedMenuBox).not.toBeNull();
        expect(continueBox.width).toBeLessThan(heroBox.width / 2);
        expect(watchlistBox.height).toBe(48);
        expect(watchlistBox.height).toBe(watchedMenuBox.height);
        // Continue Watching is its own semantic row above the title actions. Down enters the next section at its
        // primary Resume control rather than choosing a later reaction merely because it is closer horizontally.
        await active.locator('header.hero .continue').focus();
        await page.keyboard.press('ArrowDown');
        await expect(active.locator('header.hero .split-main')).toBeFocused();

        // Metadata stays natively focusable. Directional navigation treats those links as supporting context and
        // crosses directly to the primary action instead of making the title facts into an obstacle course.
        const imdb = active.getByRole('link', { name: /IMDb rating/ });
        const tmdb = active.getByRole('link', { name: /TMDB rating/ });
        await tmdb.focus();
        await expect(tmdb).toBeFocused();
        await page.keyboard.press('Tab');
        await imdb.focus();
        await page.keyboard.press('ArrowDown');
        await expect
          .poll(() =>
            page.evaluate(() => document.activeElement?.closest('.hero-actions') !== null),
          )
          .toBe(true);
        expect(
          await page.evaluate(() => document.activeElement?.hasAttribute('data-spatial-skip')),
        ).toBe(false);
      }
      const row = active.locator('.episode').first();
      await row.scrollIntoViewIfNeeded();
      await expect(row.locator('.still img')).toBeVisible();
      const still = await row.locator('.still').boundingBox();
      expect(still.width).toBeGreaterThan(95);
      expect(Math.abs(still.width / still.height - 16 / 9)).toBeLessThan(0.02);
      await expect(row.getByText(/51 min/)).toBeVisible();
      await expect(row.locator('.progress')).toBeVisible();
      // The row is a link to the episode player, and a plain click uses the already-mounted player.
      const play = row.getByRole('link', { name: /Play episode 1/ });
      await expect(play).toHaveAttribute('href', '/tv/9-the-series?season=1&episode=1&play=1');
      const opened = page.url();
      await play.click();
      expect(page.url()).toBe(opened);
      expect(await page.evaluate(() => window.plays.at(-1))).toMatchObject({
        season: 1,
        episode: 1,
      });
      await row.getByRole('button', { name: 'Options for episode 1', exact: true }).click();
      await row.getByRole('menuitem', { name: 'Mark watched', exact: true }).click();
      await expect(row.locator('.watched')).toBeVisible();
      await active.getByRole('tab', { name: 'Season 2', exact: true }).click();
      const upcoming = active.locator('.episode').filter({ hasText: 'Coming soon' });
      await expect(upcoming.locator('.air-date')).toContainText('2099');
      await expect(upcoming.locator('.episode-play')).toBeDisabled();
      await expect(upcoming.locator('.overview')).toHaveText(
        'The investigation reaches a future turning point.',
      );
      const upcomingMenu = upcoming.getByRole('button', {
        name: 'Options for episode 2',
        exact: true,
      });
      await upcomingMenu.click();
      const markWatched = upcoming.getByRole('menuitem', { name: 'Mark watched' });
      await expect(markWatched).toBeVisible();
      await expect(upcoming.getByRole('menuitem', { name: 'Sources', exact: true })).toHaveCount(0);
      await markWatched.click();
      await expect(upcoming.locator('.watched')).toBeVisible();
      await expect(upcoming.locator('.overview')).toHaveText(
        'The investigation reaches a future turning point.',
      );
      // Within a week of its air date the episode still says when it airs, but Sources and Play work.
      const near = active.locator('.episode').filter({ hasText: 'Out early' });
      await expect(near.locator('.air-date')).toBeVisible();
      const nearMenu = near.getByRole('button', { name: 'Options for episode 3', exact: true });
      await nearMenu.click();
      await expect(near.getByRole('menuitem', { name: 'Sources', exact: true })).toBeVisible();
      await nearMenu.click();
      const nearPlay = near.getByRole('link', { name: /Play episode 3/ });
      await expect(nearPlay).not.toHaveAttribute('aria-disabled', 'true');
      await nearPlay.click();
      expect(await page.evaluate(() => window.plays.at(-1))).toMatchObject({
        season: 2,
        episode: 3,
      });
      await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
      const studioRow = active.getByRole('region', { name: 'More from Studio Ghibli' });
      await expect(
        studioRow.getByRole('heading').getByRole('link', { name: 'Studio Ghibli' }),
      ).toHaveAttribute('href', '/search?c=studio-Q174811');
      await expect(studioRow.getByRole('link', { name: /^Spirited Away/ })).toHaveAttribute(
        'href',
        '/movie/129-spirited-away',
      );
      // A Swedish title from Sweden gets its country's row, which says more than its language's would.
      await expect(active.getByRole('region', { name: 'More in Swedish' })).toHaveCount(0);
      const countryRow = active.getByRole('region', { name: 'More from Sweden' });
      await expect(
        countryRow.getByRole('heading').getByRole('link', { name: 'Sweden' }),
      ).toHaveAttribute('href', '/search?c=country-SE,lang-sv');
      await expect(
        countryRow.getByRole('link', { name: /^Another Swedish Series/ }),
      ).toHaveAttribute('href', '/tv/10-another-swedish-series');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
      await page.screenshot({ path: test.info().outputPath(`episodes-${width}.png`) });
      await page.evaluate(() => scrollTo(0, 0));
      await page.screenshot({ path: test.info().outputPath(`hero-${width}.png`) });
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
    }
  });

test('season tabs own Left and Right but Up returns to the title actions', async ({ browser }) => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await setup(page);
  await page.addInitScript(() => history.replaceState(null, '', '/tv/9?season=1'));
  await page.goto(`${E2E_ORIGIN}/test/detail-parity.html`);
  const active = page.locator('[data-active="true"]');
  const season1 = active.getByRole('tab', { name: 'Season 1', exact: true });
  const season2 = active.getByRole('tab', { name: 'Season 2', exact: true });
  await expect(season1).toBeVisible();

  await season1.focus();
  await page.keyboard.press('ArrowRight');
  await expect(season2).toBeFocused();

  await season2.focus();
  await page.keyboard.press('ArrowUp');
  await expect
    .poll(() => page.evaluate(() => Boolean(document.activeElement?.closest('.hero-actions'))))
    .toBe(true);
});

test('phone promotes Sources only when it replaces unavailable playback', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await setup(page);
  await page.addInitScript(() => history.replaceState(null, '', '/tv/9?no-play'));
  await page.goto(`${E2E_ORIGIN}/test/detail-parity.html?no-play`);
  const active = page.locator('[data-active="true"]');
  await expect(active.locator('h1')).toHaveText('The Series');
  await expect(
    active.locator('header.hero').getByRole('button', { name: 'Sources', exact: true }),
  ).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('provider routing retires an old locale answer', async ({ page }) => {
  let releaseSwedish;
  const swedishGate = new Promise((resolve) => (releaseSwedish = resolve));
  let sawSwedish;
  const swedishStarted = new Promise((resolve) => (sawSwedish = resolve));
  let releaseSpanish;
  const spanishGate = new Promise((resolve) => (releaseSpanish = resolve));
  let sawSpanish;
  const spanishStarted = new Promise((resolve) => (sawSpanish = resolve));
  const languages = [];
  await setup(page, {
    answerProviderDirectory: async (route) => {
      const language = new URL(route.request().url()).searchParams.get('language') ?? 'en';
      languages.push(language);
      if (language === 'sv-SE') {
        sawSwedish();
        await swedishGate;
        return providerDirectory(route, 8);
      }
      if (language === 'es-ES') {
        sawSpanish();
        await spanishGate;
        return providerDirectory(route, 9);
      }
      return route.fulfill({ status: 503, body: 'directory unavailable' });
    },
  });
  await page.addInitScript(() => history.replaceState(null, '', '/tv/9?language=sv'));
  await page.goto(`${E2E_ORIGIN}/test/detail-parity.html?language=sv`);
  await swedishStarted;
  await page.evaluate(async () => {
    const { setInterfaceLanguage } = await import('/src/lib/i18n.svelte.ts');
    await setInterfaceLanguage('es');
  });
  const active = page.locator('[data-active="true"]');
  releaseSwedish();
  await spanishStarted;
  await expect(active.locator('a.provider[href="/service/8-fi-netflix"]')).toHaveCount(0);
  releaseSpanish();
  await expect(active.locator('a.provider[href="/service/9-fi-netflix"]')).toBeVisible();
  await expect(active.locator('a.provider[href="/service/8-fi-netflix"]')).toHaveCount(0);
  expect(languages.filter((language) => language === 'sv-SE')).toHaveLength(2);
  expect(languages.filter((language) => language === 'es-ES')).toHaveLength(2);
});

test('a provider directory failure keeps its badges named without stale links', async ({
  page,
}) => {
  await setup(page, {
    answerProviderDirectory: (route) =>
      route.fulfill({ status: 503, body: 'directory unavailable' }),
  });
  await page.addInitScript(() => history.replaceState(null, '', '/tv/9?language=sv'));
  await page.goto(`${E2E_ORIGIN}/test/detail-parity.html?language=sv`);
  const active = page.locator('[data-active="true"]');
  await expect(
    active.getByRole('img', { name: 'Netflix Standard with Ads', exact: true }),
  ).toBeVisible({ timeout: 30_000 });
  await expect(active.locator('a.provider')).toHaveCount(0);
  await expect(active.locator('a.attribution')).toBeVisible();
});

test('season requests cannot overwrite a newer selection and retained detail and person filters survive history', async () => {
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
    let releaseSeason;
    const seasonGate = new Promise((r) => (releaseSeason = r));
    const requests = await setup(page, { seasonGate });
    await page.addInitScript(() => history.replaceState(null, '', '/tv/9'));
    await page.goto(`${E2E_ORIGIN}/test/detail-parity.html`);
    const active = () => page.locator('[data-active="true"]');
    await expect(active().getByText('Season 1 premiere', { exact: true })).toBeVisible();
    await active().getByRole('tab', { name: 'Season 2', exact: true }).click();
    await active().getByRole('tab', { name: 'Season 1', exact: true }).click();
    releaseSeason();
    await expect(active().getByText('Season 1 premiere', { exact: true })).toBeVisible();
    await active().getByRole('tab', { name: 'Season 2', exact: true }).click();
    await expect(active().getByText('Season 2 premiere', { exact: true })).toBeVisible();
    await expect(
      active().locator('.episode').filter({ hasText: 'Coming soon' }).locator('.overview'),
    ).toHaveText('The investigation reaches a future turning point.');
    expect(requests.filter((p) => p.endsWith('/season/2'))).toHaveLength(1);
    await expect(
      active().getByRole('heading', { name: 'More like this', exact: true }).getByRole('link'),
    ).toHaveCount(0);
    const personHeading = active().getByRole('link', {
      name: 'A Person',
      exact: true,
    });
    await expect(personHeading).toHaveAttribute('href', '/person/7-a-person');
    await active().getByRole('link', { name: 'A Person Detective', exact: true }).click();
    await expect(active().getByRole('button', { name: 'All' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await active().getByRole('button', { name: 'Series' }).click();
    await expect(active().getByRole('link', { name: 'Guest Series 2024' })).toBeVisible();
    await expect(active().getByRole('link', { name: 'Latest acting 2025' })).toHaveCount(0);
    await active().getByRole('button', { name: 'Movies' }).click();
    await expect(active().getByRole('heading', { name: 'Director', exact: true })).toBeVisible();
    const portrait = await active().locator('.portrait').boundingBox();
    expect(portrait.height / portrait.width).toBeCloseTo(1.5, 3);
    await active().getByRole('button', { name: 'More', exact: true }).click();
    await expect(active().getByRole('heading', { name: 'Producer', exact: true })).toBeVisible();
    const card = active().getByRole('link', { name: 'Production 8 2018' });
    await card.scrollIntoViewIfNeeded();
    const scroll = await page.evaluate(() => scrollY);
    expect(scroll).toBeGreaterThan(300);
    await card.click();
    await expect(active().locator('h1')).toHaveText('A Film');
    expect(await page.evaluate(() => scrollY)).toBe(0);
    await page.goBack();
    await expect(active().locator('h1')).toHaveText('A Person');
    await expect(active().getByRole('button', { name: 'Movies' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(active().getByRole('button', { name: 'Less', exact: true })).toBeVisible();
    await expect.poll(() => page.evaluate(() => scrollY)).toBe(scroll);
    await page.goBack();
    await expect(active().getByRole('tab', { name: 'Season 2', exact: true })).toHaveAttribute(
      'aria-selected',
      'true',
    );
  } finally {
    await browser.close();
  }
});

test('episode Sources target the selected episode and downloads submit one durable Hearth job', async () => {
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
    await setup(page);
    const commands = [];
    let started = false;
    const ad = {
      version: 1,
      targetResolution: 1,
      minimumClientGeneration: 1,
      cutoverId: 'cut_dp_1',
      phase: 'active',
    };
    await page.route('**/den/config/jobs**', (route) => {
      const req = route.request();
      const pathname = new URL(req.url()).pathname;
      if (req.method() === 'GET' && pathname === '/den/config/jobs') {
        return route.fulfill({
          json: {
            denJobs: ad,
            records: started
              ? {
                  requests: [
                    {
                      requestId: 'req_1',
                      kind: 'episode',
                      target: { kind: 'episode', ref: 'target_9_2_1' },
                      status: 'active',
                      requestedAt: 1_700_000_000_000,
                    },
                  ],
                  references: [
                    { referenceId: 'ref_1', requestId: 'req_1', jobId: 'job_1', status: 'active' },
                  ],
                  jobs: [
                    {
                      jobId: 'job_1',
                      target: { kind: 'episode', ref: 'target_9_2_1' },
                      state: 'active',
                      attempt: 1,
                      progress: { completedBytes: 300 * 1024 ** 2, totalBytes: 1000 * 1024 ** 2 },
                      actions: ['cancel'],
                      createdAt: 1_700_000_000_000,
                      updatedAt: 1_700_000_000_000,
                    },
                  ],
                }
              : { requests: [], references: [], jobs: [] },
            targets: started
              ? [
                  {
                    target: { kind: 'episode', ref: 'target_9_2_1' },
                    content: { namespace: 'tmdb', type: 'tv', id: '9' },
                    video: {
                      content: { namespace: 'tmdb', type: 'tv', id: '9' },
                      id: 'episode:2:1',
                    },
                    name: 'The Series',
                    season: 2,
                    episode: 1,
                  },
                ]
              : [],
          },
        });
      }
      if (req.method() === 'POST' && pathname === '/den/config/jobs/targets/resolve') {
        const target = { kind: 'episode', ref: 'target_9_2_1' };
        return route.fulfill({
          json: {
            target,
            descriptor: {
              target,
              content: { namespace: 'tmdb', type: 'tv', id: '9' },
              video: { content: { namespace: 'tmdb', type: 'tv', id: '9' }, id: 'episode:2:1' },
              name: 'The Series',
              season: 2,
              episode: 1,
            },
          },
        });
      }
      if (req.method() === 'POST' && pathname === '/den/config/jobs') {
        const body = JSON.parse(req.postData());
        commands.push(body);
        started = true;
        return route.fulfill({
          json: {
            commandId: body.commandId,
            denJobs: ad,
            requestId: 'req_1',
            referenceIds: ['ref_1'],
            jobIds: ['job_1'],
          },
        });
      }
      return route.fulfill({ status: 404, json: { error: 'not_found' } });
    });
    await page.addInitScript(() => history.replaceState(null, '', '/tv/9?jobs=1'));
    await page.goto(`${E2E_ORIGIN}/test/detail-parity.html?jobs=1`);
    const active = page.locator('[data-active="true"]');
    await active.getByRole('tab', { name: 'Season 2', exact: true }).click();
    const row = active.locator('.episode').first();
    await expect(row).toContainText('Season 2 premiere');
    await row.getByRole('button', { name: 'Options for episode 1', exact: true }).click();
    await row.getByRole('menuitem', { name: 'Sources', exact: true }).click();
    await expect(active.getByText('Sources for S2 · E1')).toBeVisible();
    const source = active.locator('.source-panel li').first();
    const sourcePlay = source.getByRole('link', { name: 'Play', exact: true });
    await expect(sourcePlay).toHaveAttribute(
      'href',
      '/tv/9-the-series?season=2&episode=1&play=1&source=Episode.1080p.WEB.mkv',
    );
    await sourcePlay.click();
    expect(await page.evaluate(() => window.plays.at(-1))).toMatchObject({
      season: 2,
      episode: 1,
      filename: 'Episode.1080p.WEB.mkv',
    });
    await row.getByRole('button', { name: 'Options for episode 1', exact: true }).click();
    await row.getByRole('menuitem', { name: 'Download', exact: true }).click();
    await expect(active.getByText('Downloading 30%', { exact: true })).toBeVisible();
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({
      type: 'start',
      arguments: { kind: 'episode', target: { kind: 'episode', ref: 'target_9_2_1' } },
    });
  } finally {
    await browser.close();
  }
});

test('retained Detail drops a source answer that completes while another identity is active', async () => {
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
    await setup(page);
    let releaseFirst;
    let releaseSecond;
    let firstFinished;
    const firstGate = new Promise((resolve) => (releaseFirst = resolve));
    const secondGate = new Promise((resolve) => (releaseSecond = resolve));
    const firstDone = new Promise((resolve) => (firstFinished = resolve));
    let calls = 0;
    await page.route('**/scout/config/stream/**', async (route) => {
      const call = calls++;
      await (call === 0 ? firstGate : secondGate);
      await route.fulfill({
        json: {
          streams: [
            {
              title: call === 0 ? 'Stale.mkv' : 'Fresh.mkv',
              url: 'http://scout.internal/p/ready',
              behaviorHints: { filename: call === 0 ? 'Stale.mkv' : 'Fresh.mkv' },
              attributes: { resolution: '1080p' },
              denSource: { sourceOptionId: 'src_ready', readiness: 'ready', actions: ['play'] },
            },
          ],
          den:
            call === 0
              ? { answerKind: 'partial', coverage: { sources: [{ outcome: 'late' }] } }
              : { answerKind: 'live', coverage: { sources: [] } },
        },
      });
      if (call === 0) firstFinished();
    });
    // Production's plain ask: the cancelled lookup must neither be joined nor kept for the Detail that returns.
    await page.addInitScript(() => history.replaceState(null, '', '/tv/9?cached-sources'));
    await page.goto(`${E2E_ORIGIN}/test/detail-parity.html?cached-sources`);
    const active = () => page.locator('[data-active="true"]');
    await active().getByRole('button', { name: 'Sources', exact: true }).click();
    await expect.poll(() => calls).toBe(1);
    await active().getByRole('link', { name: 'A Person Detective', exact: true }).click();
    await expect(active().locator('h1')).toHaveText('A Person');
    releaseFirst();
    await firstDone;

    await page.goBack();
    await expect(active().locator('h1')).toHaveText('The Series');
    const sources = active().locator('.sources-disclosure');
    await expect(sources).toBeVisible();
    if ((await sources.getAttribute('aria-expanded')) !== 'true') await sources.click();
    await expect(sources).toHaveAttribute('aria-expanded', 'true');
    await expect.poll(() => calls).toBe(2);
    await expect(active().getByText('Stale.mkv', { exact: true })).toHaveCount(0);
    await expect(
      active().getByRole('status').filter({ hasText: 'Sources still answering' }),
    ).toHaveCount(0);
    await expect(active().getByText('Loading sources', { exact: true })).toBeVisible();
    releaseSecond();
    await expect(active().getByText('Fresh.mkv', { exact: true })).toBeVisible();
    await expect(active().getByText('Stale.mkv', { exact: true })).toHaveCount(0);
  } finally {
    await browser.close();
  }
});

test('an empty early title list discloses late work without claiming authoritative absence', async () => {
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await setup(page);
    let requests = 0;
    await page.route('**/scout/config/stream/movie/**', (route) => {
      requests++;
      return route.fulfill({
        json: {
          streams: [],
          den: { answerKind: 'partial', coverage: { sources: [{ outcome: 'late' }] } },
        },
      });
    });
    await page.addInitScript(() => history.replaceState(null, '', '/movie/42'));
    await page.goto(`${E2E_ORIGIN}/test/detail-parity.html`);
    const active = page.locator('[data-active="true"]');
    await active
      .locator('header.hero')
      .getByRole('button', { name: 'Sources', exact: true })
      .click();
    const panel = active.locator('.source-panel');
    await expect(
      panel.getByRole('status').filter({
        hasText: 'Sources still answering when this early list arrived: 1. It may be short.',
      }),
    ).toBeVisible();
    await expect(panel.getByText('No sources found for this movie.')).toHaveCount(0);
    expect(requests).toBe(1);
  } finally {
    await browser.close();
  }
});

/** source-presentation-v1 for a release that plays now. */
const readyNow = { sourceOptionId: 'src_ready', readiness: 'ready', actions: ['play'] };

/**
 * One release of each readiness with Hearth's neutral `denSource`, and releases without it (a legacy answer): those
 * are unknown whatever provider attributes they carry, since readiness comes from `denSource` alone.
 */
const neutral = (readiness, actions = [], media) => ({
  denSource: {
    sourceOptionId: `src_${readiness}`,
    contentRef: 'content_x',
    readiness,
    actions,
    ...(media ? { media } : {}),
  },
});
const release = (filename, attributes, extra = {}) => ({
  title: filename,
  url: `http://scout.internal/p/${filename}`,
  behaviorHints: { filename },
  attributes,
  ...extra,
});
const readinessReleases = [
  release(
    'Ready.1080p.mkv',
    { resolution: '1080p' },
    neutral('ready', ['play'], { sizeBytes: 2 * 1024 ** 3 }),
  ),
  release('Preparing.Known.mkv', {}, neutral('preparing')),
  release('Preparing.Sized.mkv', { sizeBytes: 3 * 1024 ** 3 }, neutral('preparing')),
  release('Unavailable.mkv', {}, neutral('unavailable', ['prepare'])),
  release('Unknown.mkv', { resolution: '2160p', hdr: true }, neutral('unknown')),
  release('Legacy.Cached.mkv', {
    cached: true,
    audio: 'AAC',
    audioLanguages: ['en'],
    probed: true,
  }),
  release('Legacy.Uncached.mkv', { cached: false, seeders: 12, sizeBytes: 1024 ** 3 }),
  release('Legacy.Pack.mkv', { packSizeBytes: 30 * 1024 ** 3 }),
];
const readinessRows = [
  { text: '1080p 2.0 GB Ready.1080p.mkv Ready to play Play', ready: true },
  { text: 'Preparing.Known.mkv Preparing', ready: false },
  { text: '3.0 GB Preparing.Sized.mkv Preparing', ready: false },
  { text: 'Unavailable.mkv Download needed', ready: false },
  { text: '4K HDR Unknown.mkv Availability unknown', ready: false },
  { text: 'AAC Legacy.Cached.mkv Audio: en Availability unknown', ready: false },
  { text: '1.0 GB Legacy.Uncached.mkv Availability unknown', ready: false },
  { text: 'Legacy.Pack.mkv Availability unknown', ready: false },
];
for (const [name, order] of [
  ['a ready first release', [0, 1, 2, 3, 4, 5, 6, 7]],
  ['a release needing a download first', [1, 0, 2, 3, 4, 5, 6, 7]],
])
  test(`the source list renders every readiness, with and without denSource, behind ${name}`, async () => {
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      await setup(page);
      await page.route('**/scout/config/stream/movie/**', (route) =>
        route.fulfill({
          json: {
            streams: order.map((i) => readinessReleases[i]),
            den: { v: 1, answerKind: 'live', coverage: { sources: [] } },
          },
        }),
      );
      await page.addInitScript(() => history.replaceState(null, '', '/movie/42'));
      await page.goto(`${E2E_ORIGIN}/test/detail-parity.html`);
      const active = page.locator('[data-active="true"]');
      await active
        .locator('header.hero')
        .getByRole('button', { name: 'Sources', exact: true })
        .click();
      const rows = active.locator('.source-panel li');
      await expect(rows).toHaveCount(order.length);
      const rendered = await rows.evaluateAll((items) =>
        items.map((li) => ({
          text: li.innerText.replace(/\s+/g, ' ').trim(),
          ready: li.querySelector('.status')?.classList.contains('ready') ?? false,
        })),
      );
      expect(rendered).toEqual(order.map((i) => readinessRows[i]));
      await expect(
        active.getByText('This movie needs a download before it’s ready to play here.', {
          exact: true,
        }),
      ).toHaveCount(order[0] === 1 ? 1 : 0);
    } finally {
      await browser.close();
    }
  });

/** The title's Play button as the source list leaves it: ready plays, preparable adds a note, nothing replaces it. */
for (const [name, releases, expected] of [
  [
    'a ready source',
    [
      release('Prep.mkv', {}, neutral('unavailable', ['prepare'])),
      release('Ready.mkv', {}, neutral('ready', ['play'])),
    ],
    'play',
  ],
  ['only sources that need preparing', [release('Prep.mkv', {}, neutral('preparing'))], 'prepare'],
  [
    'only sources that can never be delivered',
    [release('Gone.mkv', {}, neutral('unavailable'))],
    'unavailable',
  ],
])
  test(`Play reads the fetched source list: ${name}`, async () => {
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      await setup(page);
      await page.route('**/scout/config/stream/movie/**', (route) =>
        route.fulfill({
          json: { streams: releases, den: { v: 1, answerKind: 'live', coverage: { sources: [] } } },
        }),
      );
      await page.addInitScript(() => history.replaceState(null, '', '/movie/42'));
      const listed = page.waitForResponse('**/scout/config/stream/movie/**');
      await page.goto(`${E2E_ORIGIN}/test/detail-parity.html`);
      const hero = page.locator('[data-active="true"] header.hero');
      const note = hero.getByText('Needs preparing — may take a while', { exact: true });
      const unavailable = hero.getByRole('button', {
        name: 'Not available to play right now',
        exact: true,
      });
      if (expected === 'unavailable') {
        await expect(unavailable).toBeDisabled();
        await expect(hero.getByRole('link', { name: 'Play', exact: true })).toHaveCount(0);
        return;
      }
      await expect(hero.getByRole('link', { name: 'Play', exact: true })).toBeVisible();
      await expect(unavailable).toHaveCount(0);
      if (expected === 'prepare') await expect(note).toBeVisible();
      else {
        // Ready looks like no verdict at all, so the list must have landed before its absence of a note means anything.
        await listed;
        await page.evaluate(
          () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
        );
        await expect(note).toHaveCount(0);
      }
    } finally {
      await browser.close();
    }
  });

/** A release Hearth says must be prepared, with an availability tier (or a value this client doesn't know). */
const tiered = (name, availability, readiness = 'unavailable') =>
  release(
    `${name}.mkv`,
    {},
    {
      denSource: {
        ...neutral(readiness, readiness === 'ready' ? ['play'] : ['prepare']).denSource,
        sourceOptionId: `src_${name}`,
        ...(availability ? { availability } : {}),
      },
    },
  );

test('the source list shows each availability tier, and Play names the best one to prepare', async () => {
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await setup(page);
    await page.route('**/scout/config/stream/movie/**', (route) =>
      route.fulfill({
        json: {
          streams: [
            tiered('Instant', 'instant', 'ready'),
            tiered('Fair', 'fair'),
            tiered('Weak', 'weak'),
            tiered('Strong', 'strong'),
            tiered('Gone', 'unavailable'),
            tiered('Future', 'excellent'),
            tiered('Untold'),
          ],
          den: { v: 1, answerKind: 'live', coverage: { sources: [] } },
        },
      }),
    );
    await page.addInitScript(() => history.replaceState(null, '', '/movie/42'));
    await page.goto(`${E2E_ORIGIN}/test/detail-parity.html`);
    const active = page.locator('[data-active="true"]');
    await active
      .locator('header.hero')
      .getByRole('button', { name: 'Sources', exact: true })
      .click();
    const rows = active.locator('.source-panel li');
    await expect(rows).toHaveCount(7);
    for (const [index, word, bars] of [
      [0, 'Instant', '3'],
      [1, 'Fair', '2'],
      [2, 'Weak', '1'],
      [3, 'Strong', '3'],
      [4, 'Unavailable', '0'],
    ]) {
      const tier = rows.nth(index).getByRole('img', { name: `Availability: ${word}`, exact: true });
      await expect(tier).toHaveText(word);
      await expect(tier).toHaveAttribute('data-bars', bars);
    }
    // An unknown value and an absent one show no tier, and the sources are still listed whole.
    for (const index of [5, 6]) {
      await expect(rows.nth(index).getByRole('img')).toHaveCount(0);
      await expect(rows.nth(index)).toContainText('Download needed');
    }
    await expect(rows.nth(0).locator('.tier')).toHaveClass(/instant/);
    await expect(rows.nth(4).locator('.tier')).toHaveClass(/unavailable/);
  } finally {
    await browser.close();
  }
});

for (const [streams, note] of [
  [
    [tiered('Weak', 'weak'), tiered('Fair', 'fair')],
    'Needs preparing — fair availability, may take a while',
  ],
  [[tiered('Untold'), tiered('Strong', 'strong')], 'Needs preparing — strong availability'],
  [[tiered('Untold'), tiered('Future', 'excellent')], 'Needs preparing — may take a while'],
])
  test(`Play's note names the best tier to prepare: ${note}`, async () => {
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      await setup(page);
      await page.route('**/scout/config/stream/movie/**', (route) =>
        route.fulfill({
          json: { streams, den: { v: 1, answerKind: 'live', coverage: { sources: [] } } },
        }),
      );
      await page.addInitScript(() => history.replaceState(null, '', '/movie/42'));
      await page.goto(`${E2E_ORIGIN}/test/detail-parity.html`);
      const hero = page.locator('[data-active="true"] header.hero');
      await expect(hero.getByText(note, { exact: true })).toBeVisible();
    } finally {
      await browser.close();
    }
  });

test('Check for sources again asks scout afresh, past the cached list, and says what it found', async () => {
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await setup(page);
    // Nothing listed yet: scout's ordinary answer for the episode is empty until a fresh rebuild finds it.
    const asked = [];
    await page.route('**/scout/config/stream/**', (r) => {
      const url = new URL(r.request().url());
      const fresh = url.searchParams.get('fresh') === '1';
      // Every ask is in source-presentation-v1 terms; what differs is whether it is fresh.
      expect(url.searchParams.get('denSourcePresentationClient')).toBe('1');
      asked.push(fresh ? 'fresh' : 'plain');
      return r.fulfill({
        headers: { 'cache-control': 'private, max-age=300' },
        json: {
          streams: fresh
            ? [
                {
                  title: 'Episode.1080p.WEB.mkv',
                  url: 'http://scout.internal/p/ready',
                  behaviorHints: { filename: 'Episode.1080p.WEB.mkv' },
                  attributes: { resolution: '1080p' },
                  denSource: readyNow,
                },
              ]
            : [],
          den: { v: 1, answerKind: fresh ? 'live' : 'empty', coverage: { sources: [] } },
        },
      });
    });
    await page.addInitScript(() => history.replaceState(null, '', '/tv/9'));
    await page.goto(`${E2E_ORIGIN}/test/detail-parity.html`);
    const active = page.locator('[data-active="true"]');
    await active.getByRole('tab', { name: 'Season 2', exact: true }).click();
    const row = active.locator('.episode').first();
    await expect(row).toContainText('Season 2 premiere');
    const menu = row.getByRole('button', { name: 'Options for episode 1', exact: true });
    await menu.click();
    await row.getByRole('menuitem', { name: 'Check for sources again', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Found' })).toHaveText(
      'Found 1 source.',
    );
    expect(asked).toContain('fresh');
    // The browser's copy of the plain address is replaced too, so a later ordinary look sees the new list.
    await expect.poll(() => asked.filter((q) => q === 'plain').length).toBeGreaterThan(0);
  } finally {
    await browser.close();
  }
});

test('an episode recheck cannot publish after its retained Detail loses and regains authority', async () => {
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await setup(page);
    let releaseFirst;
    const firstHeld = new Promise((resolve) => (releaseFirst = resolve));
    let freshRequests = 0;
    let firstSettled = false;
    await page.route('**/scout/config/stream/series/**', async (route) => {
      const fresh = new URL(route.request().url()).searchParams.get('fresh') === '1';
      if (fresh && ++freshRequests === 1) await firstHeld;
      await route.fulfill({
        headers: fresh ? { 'x-den-fresh': 'rebuilt' } : {},
        json: {
          streams: fresh
            ? [
                {
                  title: 'Episode.1080p.WEB.mkv',
                  url: 'http://scout.internal/p/ready',
                  behaviorHints: { filename: 'Episode.1080p.WEB.mkv' },
                  attributes: { resolution: '1080p' },
                  denSource: readyNow,
                },
              ]
            : [],
          den: { answerKind: fresh ? 'live' : 'empty', coverage: { sources: [] } },
        },
      });
      if (fresh && freshRequests === 1) firstSettled = true;
    });
    await page.addInitScript(() => history.replaceState(null, '', '/tv/9'));
    await page.goto(`${E2E_ORIGIN}/test/detail-parity.html`);
    const active = () => page.locator('[data-active="true"]');
    const recheck = async () => {
      const row = active().locator('.episode').first();
      await row.getByRole('button', { name: 'Options for episode 1', exact: true }).click();
      await row.getByRole('menuitem', { name: 'Check for sources again', exact: true }).click();
    };

    await recheck();
    await expect.poll(() => freshRequests).toBe(1);
    await active().getByRole('link', { name: 'A Person Detective', exact: true }).click();
    await expect(active().locator('h1')).toHaveText('A Person');
    await page.goBack();
    await expect(active().locator('h1')).toHaveText('The Series');
    await active().getByRole('tab', { name: 'Season 2', exact: true }).click();
    await active().getByRole('tab', { name: 'Season 1', exact: true }).click();
    releaseFirst();
    await expect.poll(() => firstSettled).toBe(true);
    await expect(page.getByRole('status').filter({ hasText: 'Found' })).toHaveCount(0);

    await recheck();
    await expect(page.getByRole('status').filter({ hasText: 'Found' })).toHaveText(
      'Found 1 source.',
    );
    expect(freshRequests).toBe(2);
  } finally {
    await browser.close();
  }
});

test('a held title lookup becomes truthful, reaches its deadline, and retries in place', async () => {
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.clock.install();
    await setup(page);
    await page.unroute('**/scout/config/stream/**');
    let releaseFirst;
    const firstHeld = new Promise((resolve) => (releaseFirst = resolve));
    let requests = 0;
    let freshRequests = 0;
    const listed = (name) => [
      {
        title: name,
        url: 'http://scout.internal/p/ready',
        behaviorHints: { filename: name },
        attributes: { resolution: '1080p' },
        denSource: readyNow,
      },
    ];
    await page.route('**/scout/config/stream/movie/**', async (route) => {
      const request = ++requests;
      if (new URL(route.request().url()).searchParams.get('fresh') === '1') freshRequests++;
      if (request === 1) await firstHeld;
      await route.fulfill({
        headers: request > 1 ? { 'x-den-fresh': 'rebuilt' } : {},
        json: {
          streams: listed(request > 1 ? 'Recovered.Movie.1080p.mkv' : 'Obsolete.Movie.mkv'),
          den: { answerKind: 'live', coverage: { sources: [] } },
        },
      });
    });
    await page.addInitScript(() => history.replaceState(null, '', '/movie/42'));
    await page.goto(`${E2E_ORIGIN}/test/detail-parity.html`);
    const active = page.locator('[data-active="true"]');
    await active
      .locator('header.hero')
      .getByRole('button', { name: 'Sources', exact: true })
      .click();
    const panel = active.locator('.source-panel');
    await expect.poll(() => requests).toBe(1);

    await page.clock.fastForward(5_001);
    await expect(
      panel.getByRole('status').filter({ hasText: 'taking longer than usual' }),
    ).toBeVisible();
    await page.clock.fastForward(15_000);
    await expect(
      panel.getByRole('status').filter({ hasText: 'didn’t answer in time' }),
    ).toBeVisible();
    expect(requests).toBe(1);

    await panel.getByRole('button', { name: 'Try again', exact: true }).click();
    await expect(panel.getByText('Recovered.Movie.1080p.mkv')).toBeVisible();
    await expect.poll(() => requests).toBe(3);
    expect(freshRequests).toBe(1);
    expect(new URL(page.url()).pathname).toBe('/movie/42');
    releaseFirst();
    await expect(panel.getByText('Obsolete.Movie.mkv')).toHaveCount(0);
  } finally {
    await browser.close();
  }
});

test('a source failure retries once when connectivity returns and does not storm', async () => {
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await setup(page);
    await page.unroute('**/scout/config/stream/**');
    let requests = 0;
    await page.route('**/scout/config/stream/movie/**', (route) => {
      const request = ++requests;
      if (request === 1) return route.abort('connectionfailed');
      return route.fulfill({
        headers: request === 2 ? { 'x-den-fresh': 'rebuilt' } : {},
        json: {
          streams: [
            {
              title: 'Online.Again.1080p.mkv',
              url: 'http://scout.internal/p/ready',
              behaviorHints: { filename: 'Online.Again.1080p.mkv' },
              attributes: { resolution: '1080p' },
              denSource: readyNow,
            },
          ],
          den: { answerKind: 'live', coverage: { sources: [] } },
        },
      });
    });
    await page.addInitScript(() => history.replaceState(null, '', '/movie/42'));
    await page.goto(`${E2E_ORIGIN}/test/detail-parity.html`);
    const panel = page.locator('[data-active="true"] .source-panel');
    await page
      .locator('[data-active="true"] header.hero')
      .getByRole('button', { name: 'Sources', exact: true })
      .click();
    await expect(panel.getByRole('button', { name: 'Try again', exact: true })).toBeVisible();
    expect(requests).toBe(1);

    await new Promise((resolve) => setTimeout(resolve, 200));
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect.poll(() => requests, { timeout: 4_000 }).toBeGreaterThan(1);
    await expect(panel.getByText('Online.Again.1080p.mkv')).toBeVisible();
    await expect.poll(() => requests).toBe(3);
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect(requests).toBe(3);
  } finally {
    await browser.close();
  }
});

test('a failed source recheck retains the admitted list and its recovery in place', async () => {
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await setup(page);
    await page.unroute('**/scout/config/stream/**');
    let requests = 0;
    await page.route('**/scout/config/stream/movie/**', (route) => {
      if (++requests > 1) return route.abort('connectionfailed');
      return route.fulfill({
        json: {
          streams: [
            {
              title: 'Admitted.Movie.1080p.mkv',
              url: 'http://scout.internal/p/ready',
              behaviorHints: { filename: 'Admitted.Movie.1080p.mkv' },
              attributes: { resolution: '1080p' },
              denSource: readyNow,
            },
          ],
          den: { answerKind: 'live', coverage: { sources: [] } },
        },
      });
    });
    await page.addInitScript(() => history.replaceState(null, '', '/movie/42'));
    await page.goto(`${E2E_ORIGIN}/test/detail-parity.html`);
    const panel = page.locator('[data-active="true"] .source-panel');
    await page
      .locator('[data-active="true"] header.hero')
      .getByRole('button', { name: 'Sources', exact: true })
      .click();
    await expect(panel.getByText('Admitted.Movie.1080p.mkv')).toBeVisible();
    await panel.getByRole('button', { name: 'Check for sources again', exact: true }).click();
    await expect(
      panel.getByRole('status').filter({ hasText: 'previous source results' }),
    ).toBeVisible();
    await expect(panel.getByText('Admitted.Movie.1080p.mkv')).toBeVisible();
    expect(requests).toBe(2);
  } finally {
    await browser.close();
  }
});

test('a title refresh keeps its prior list when limited, exposes Retry, then admits and warms once', async () => {
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await setup(page);
    let admitted = false;
    let freshRequests = 0;
    let plainRequests = 0;
    const listed = (name) => [
      {
        title: name,
        url: 'http://scout.internal/p/ready',
        behaviorHints: { filename: name },
        attributes: { resolution: '1080p' },
        denSource: readyNow,
      },
    ];
    await page.route('**/scout/config/stream/movie/**', (route) => {
      const fresh = new URL(route.request().url()).searchParams.get('fresh') === '1';
      if (!fresh) plainRequests++;
      else freshRequests++;
      if (fresh && freshRequests === 1)
        return route.fulfill({
          headers: { 'x-den-fresh': 'limited' },
          json: {
            streams: listed('Prior.Movie.1080p.mkv'),
            den: { answerKind: 'stale', coverage: { sources: [] } },
          },
        });
      if (fresh) admitted = true;
      return route.fulfill({
        headers: fresh ? { 'x-den-fresh': 'rebuilt' } : {},
        json: {
          streams: listed(admitted ? 'New.Movie.1080p.mkv' : 'Prior.Movie.1080p.mkv'),
          den: {
            answerKind: admitted ? 'live' : 'partial',
            coverage: {
              sources: admitted
                ? []
                : [{ outcome: 'late' }, { outcome: 'late' }, { outcome: 'timeout' }],
            },
          },
        },
      });
    });
    await page.addInitScript(() => history.replaceState(null, '', '/movie/42'));
    await page.goto(`${E2E_ORIGIN}/test/detail-parity.html`);
    const active = page.locator('[data-active="true"]');
    await active
      .locator('header.hero')
      .getByRole('button', { name: 'Sources', exact: true })
      .click();
    const panel = active.locator('.source-panel');
    await expect(panel.getByText('Prior.Movie.1080p.mkv')).toBeVisible();
    const late = panel.getByRole('status').filter({
      hasText: 'Sources still answering when this early list arrived: 2. It may be short.',
    });
    await expect(late).toBeVisible();
    await expect(
      panel.getByText('One source didn’t answer, so this list may be short.'),
    ).toBeVisible();
    const plainBefore = plainRequests;
    expect(plainRequests).toBe(plainBefore);
    await panel.getByRole('button', { name: 'Check for sources again', exact: true }).click();
    await expect(
      panel.getByRole('status').filter({ hasText: 'Sources were checked recently' }),
    ).toBeVisible();
    await expect(panel.getByText('Prior.Movie.1080p.mkv')).toBeVisible();
    await expect(late).toBeVisible();
    await expect(
      panel.getByText('One source didn’t answer, so this list may be short.'),
    ).toBeVisible();
    await expect(panel.getByText('New.Movie.1080p.mkv')).toHaveCount(0);
    expect({ freshRequests, plainRequests }).toEqual({
      freshRequests: 1,
      plainRequests: plainBefore,
    });

    const retry = panel.getByRole('button', { name: 'Try again', exact: true });
    await retry.focus();
    await retry.press('Enter');
    await expect(panel.getByText('New.Movie.1080p.mkv')).toBeVisible();
    await expect(late).toHaveCount(0);
    await expect(
      panel.getByText('One source didn’t answer, so this list may be short.'),
    ).toHaveCount(0);
    await expect.poll(() => plainRequests).toBe(plainBefore + 1);
    expect(freshRequests).toBe(2);
  } finally {
    await browser.close();
  }
});

test('a limited empty episode never claims fresh absence; failure and admitted retry recover', async () => {
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await setup(page);
    let freshRequests = 0;
    let plainRequests = 0;
    await page.route('**/scout/config/stream/series/**', (route) => {
      const fresh = new URL(route.request().url()).searchParams.get('fresh') === '1';
      if (!fresh) plainRequests++;
      else freshRequests++;
      if (freshRequests === 1 && fresh)
        return route.fulfill({
          headers: { 'x-den-fresh': 'limited' },
          json: {
            streams: [],
            den: {
              answerKind: 'stale',
              degraded: 'stale_list',
              generatedAt: '2026-01-01T00:00:00Z',
              coverage: { sources: [] },
            },
          },
        });
      if (freshRequests === 2 && fresh) return route.fulfill({ status: 503, json: {} });
      return route.fulfill({
        headers: fresh ? { 'x-den-fresh': 'rebuilt' } : {},
        json: {
          streams: [],
          den: { answerKind: 'empty', coverage: { sources: [] } },
        },
      });
    });
    await page.addInitScript(() => history.replaceState(null, '', '/tv/9?season=2'));
    await page.goto(`${E2E_ORIGIN}/test/detail-parity.html`);
    const active = page.locator('[data-active="true"]');
    const row = active.locator('.episode').first();
    const action = async () => {
      await row.getByRole('button', { name: 'Options for episode 1', exact: true }).click();
      await row.getByRole('menuitem', { name: 'Check for sources again', exact: true }).click();
    };
    await expect.poll(() => plainRequests).toBeGreaterThan(0);
    const plainBefore = plainRequests;
    await action();
    const status = page.getByRole('status').filter({ hasText: 'Sources were checked recently' });
    await expect(status).toBeVisible();
    await expect(page.getByRole('status').filter({ hasText: 'Still nothing' })).toHaveCount(0);
    expect({ freshRequests, plainRequests }).toEqual({
      freshRequests: 1,
      plainRequests: plainBefore,
    });

    const retry = status.getByRole('button', { name: 'Try again', exact: true });
    await retry.click();
    await expect(
      page.getByRole('status').filter({ hasText: 'Couldn’t check the sources' }),
    ).toBeVisible();
    await action();
    await expect(page.getByRole('status').filter({ hasText: 'Still nothing' })).toBeVisible();
    await expect.poll(() => plainRequests).toBe(plainBefore + 1);
    expect(freshRequests).toBe(3);
  } finally {
    await browser.close();
  }
});

test('a direct episode player URL starts its exact episode and selected release', async () => {
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await setup(page);
    await page.addInitScript(() =>
      history.replaceState(
        null,
        '',
        '/tv/9-the-series?season=2&episode=1&play=1&source=Episode.1080p.WEB.mkv',
      ),
    );
    await page.goto(`${E2E_ORIGIN}/test/detail-parity.html`);
    await expect
      .poll(() => page.evaluate(() => window.plays.at(-1)))
      .toMatchObject({
        id: 9,
        season: 2,
        episode: 1,
        filename: 'Episode.1080p.WEB.mkv',
      });
  } finally {
    await browser.close();
  }
});

test('optional title facts retain ready detail and retry only the failed lane', async ({
  page,
}) => {
  const requests = [];
  page.on('request', (request) => requests.push(new URL(request.url()).pathname));
  await setup(page);
  let factsCalls = 0;
  let studiosCalls = 0;
  let releaseRetry;
  const retryGate = new Promise((resolve) => (releaseRetry = resolve));
  await page.route('**/atlas/index/studios/series/9.json*', async (route) => {
    studiosCalls++;
    await route.fulfill({ status: 404, json: { error: 'not_found' } });
  });
  await page.route('**/atlas/index/title/series/9.json*', async (route) => {
    factsCalls++;
    if (factsCalls === 1)
      return route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } });
    await retryGate;
    await route.fulfill({
      json: {
        type: 'series',
        id: 9,
        indexed: true,
        networks: [{ id: 'Q907311', name: 'Netflix', titles: 100 }],
      },
    });
  });

  await page.addInitScript(() => history.replaceState(null, '', '/tv/9?language=sv'));
  await page.goto(`${E2E_ORIGIN}/test/detail-parity.html?language=sv`);
  const active = page.locator('[data-active="true"]');
  await expect(active.locator('h1')).toHaveText('The Series');
  await expect(active.getByText('IMDb', { exact: true })).toBeVisible();
  const alert = active.getByRole('alert').filter({
    hasText: 'Vissa titeldetaljer kunde inte läsas in.',
  });
  await expect(alert).toBeVisible();
  const retry = alert.getByRole('button', { name: 'Försök igen' });

  const unrelated = (path) =>
    path.includes('/external_ids') ||
    path.includes('/ratings/') ||
    path.includes('/warnings/') ||
    path.includes('/index/studios/');
  const unrelatedBefore = requests.filter(unrelated).length;
  await retry.focus();
  await retry.click();
  await expect.poll(() => factsCalls).toBe(2);
  await expect(retry).toBeDisabled();
  await expect(active.getByText('IMDb', { exact: true })).toBeVisible();
  releaseRetry();

  const recovered = active.getByRole('status').filter({ hasText: 'Titeldetaljerna har lästs in.' });
  await expect(recovered).toBeVisible();
  await expect(recovered).toBeFocused();
  await expect(alert).toHaveCount(0);
  await expect(
    active.locator('.production').first().getByRole('link', { name: 'Netflix' }),
  ).toHaveAttribute('href', '/search?c=network-Q907311');
  expect(studiosCalls).toBe(1);
  expect(requests.filter(unrelated)).toHaveLength(unrelatedBefore);
});

test('official maturity provenance reads from the title request, with no extra request', async ({
  page,
}) => {
  const requests = [];
  page.on('request', (request) => requests.push(new URL(request.url()).pathname));
  await setup(page);
  await page.route('**/atlas/index/studios/series/9.json*', (route) =>
    route.fulfill({ status: 404, json: { error: 'not_found' } }),
  );
  await page.route('**/atlas/index/title/series/9.json*', (route) =>
    route.fulfill({
      json: {
        type: 'series',
        id: 9,
        indexed: true,
        maturityRatings: [
          { authority: 'KAVI', authorityId: 'kavi', rating: 'K-12', normalizedAge: 12 },
        ],
        runtimeMaturityRatings: [
          { authority: 'IMDA', authorityId: 'imda', jurisdiction: 'sg', rating: 'R21' },
        ],
      },
    }),
  );

  await page.addInitScript(() => history.replaceState(null, '', '/tv/9?language=sv'));
  await page.goto(`${E2E_ORIGIN}/test/detail-parity.html?language=sv`);
  const active = page.locator('[data-active="true"]');
  const maturity = active.locator('[data-maturity]');
  await expect(maturity).toHaveText('KAVI K-12 · IMDA R21 (SG)');
  await expect(maturity).toHaveAttribute(
    'aria-label',
    'Officiella åldersgränser: KAVI K-12, IMDA R21 (SG)',
  );
  expect(requests.filter((path) => path.endsWith('/index/title/series/9.json'))).toHaveLength(1);
});

test('terminal and ready-empty optional title facts stay quiet', async ({ page }) => {
  await setup(page);
  let factsCalls = 0;
  await page.route('**/atlas/index/title/series/9.json*', async (route) => {
    factsCalls++;
    await route.fulfill({ status: 403, json: { error: 'forbidden' } });
  });
  await page.route('**/atlas/index/studios/series/9.json*', (route) =>
    route.fulfill({ json: { studios: [] } }),
  );
  let movieFactsCalls = 0;
  await page.route('**/atlas/index/title/movie/42.json*', (route) => {
    movieFactsCalls++;
    return route.fulfill({ json: { type: 'movie', id: 42, indexed: true } });
  });

  await page.addInitScript(() => history.replaceState(null, '', '/tv/9'));
  await page.goto(`${E2E_ORIGIN}/test/detail-parity.html`);
  const active = page.locator('[data-active="true"]');
  await expect(active.locator('h1')).toHaveText('The Series');
  await expect.poll(() => factsCalls).toBe(1);
  await expect(active.getByText('IMDb', { exact: true })).toBeVisible();
  await expect(active.getByRole('alert')).toHaveCount(0);
  await page.evaluate(() => {
    history.pushState(null, '', '/movie/42');
    dispatchEvent(new PopStateEvent('popstate'));
  });
  const replacement = page.locator('[data-active="true"]');
  await expect(replacement.locator('h1')).toHaveText('A Film');
  await expect.poll(() => movieFactsCalls).toBe(1);
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  await expect(replacement.getByRole('alert')).toHaveCount(0);
});

test('a failed title-facts retry restores focus and a later refusal stays quiet', async ({
  page,
}) => {
  await setup(page);
  let factsCalls = 0;
  await page.route('**/atlas/index/title/series/9.json*', (route) => {
    factsCalls++;
    return route.fulfill({
      status: factsCalls < 3 ? 503 : 403,
      json: { error: factsCalls < 3 ? 'temporarily_unavailable' : 'forbidden' },
    });
  });

  await page.addInitScript(() => history.replaceState(null, '', '/tv/9'));
  await page.goto(`${E2E_ORIGIN}/test/detail-parity.html`);
  const active = page.locator('[data-active="true"]');
  const alert = active
    .getByRole('alert')
    .filter({ hasText: 'Some title details couldn’t be loaded.' });
  const retry = alert.getByRole('button', { name: 'Try again' });
  await retry.focus();
  await retry.press('Enter');
  await expect.poll(() => factsCalls).toBe(2);
  await expect(retry).toBeFocused();
  await expect(retry).toBeEnabled();
  await retry.press('Enter');
  await expect.poll(() => factsCalls).toBe(3);
  await expect(alert).toHaveCount(0);
  await expect(active.getByRole('status').filter({ hasText: 'Title details loaded.' })).toHaveCount(
    0,
  );
  await expect(active.locator('h1')).toBeFocused();
});

test('a held title-facts retry cannot publish or steal focus after title replacement', async ({
  page,
}) => {
  await setup(page);
  let seriesFactsCalls = 0;
  let releaseRetry;
  const retryGate = new Promise((resolve) => (releaseRetry = resolve));
  await page.route('**/atlas/index/title/series/9.json*', async (route) => {
    seriesFactsCalls++;
    if (seriesFactsCalls === 1)
      return route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } });
    await retryGate;
    await route.fulfill({
      json: { type: 'series', id: 9, indexed: true, labels: { moods: ['Old title'] } },
    });
  });
  await page.route('**/atlas/index/title/movie/42.json*', (route) =>
    route.fulfill({ json: { type: 'movie', id: 42, indexed: true } }),
  );

  await page.addInitScript(() => history.replaceState(null, '', '/tv/9'));
  await page.goto(`${E2E_ORIGIN}/test/detail-parity.html`);
  const current = () => page.locator('[data-active="true"]');
  const retry = current().getByRole('alert').getByRole('button', { name: 'Try again' });
  await retry.focus();
  await retry.click();
  await expect.poll(() => seriesFactsCalls).toBe(2);
  await page.evaluate(() => {
    history.pushState(null, '', '/movie/42');
    dispatchEvent(new PopStateEvent('popstate'));
  });
  await expect(current().locator('h1')).toHaveText('A Film');
  const watchlist = current().getByRole('button', { name: 'Watchlist', exact: true });
  await watchlist.focus();
  releaseRetry();
  await expect(current().getByRole('alert')).toHaveCount(0);
  await expect(
    current().getByRole('status').filter({ hasText: 'Title details loaded.' }),
  ).toHaveCount(0);
  await expect(watchlist).toBeFocused();
});
