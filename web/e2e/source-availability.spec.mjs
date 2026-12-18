// What the player and the Play button say when a title's sources can't be played: every source dead, a source that
// reports no progress, and the Play button's three states, all from Hearth's neutral source list and session answers.
import { test, expect } from '@playwright/test';
import { E2E_ORIGIN as ORIGIN } from './base-url.mjs';
import { guardNetwork, routeTmdb } from './network.mjs';

const source = (name, readiness, actions) => ({
  title: `${name}.mkv`,
  name,
  description: `${name} description`,
  url: `http://scout.test/config/play/${name}-ticket`,
  behaviorHints: { filename: `${name}.mkv` },
  attributes: { sizeBytes: 1 },
  denSource: {
    sourceOptionId: `source-${name}`,
    contentRef: 'content-film',
    readiness,
    actions,
  },
});

/** Six sources that can be prepared (so each is tried) and none of which ever plays. */
const deadSources = Array.from({ length: 6 }, (_, index) =>
  source(`dead${index + 1}`, 'unavailable', ['prepare']),
);

/** The answer Hearth gives to a start whose swarm is gone: a 404 naming the source. */
const deadAnswer = (operation) => ({
  status: 404,
  json: {
    v: 1,
    availability: 'unavailable',
    failure: { code: 'source_dead', scope: 'source' },
    selection: {
      mode: 'explicit',
      sourceOptionId: operation.body?.selection?.sourceOptionId ?? 'source-dead1',
    },
  },
});

/** A start Hearth has accepted and is preparing, with nothing downloaded yet. */
const preparingAnswer = (percent) => ({
  status: 202,
  json: {
    v: 1,
    availability: 'preparing',
    allowedActions: ['close'],
    ...(percent === undefined ? {} : { progress: { percent } }),
  },
});

async function mockSources(page, sources, answer) {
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
  await page.route(`${ORIGIN}/direct/releases`, (route) =>
    route.fulfill({ json: { releases: [] } }),
  );
  await page.route(`${ORIGIN}/playback/**`, (route) => route.fulfill({ status: 204 }));
  const operations = [];
  await page.route(`${ORIGIN}/den/config/playback/**`, (route) => {
    const request = route.request();
    const operation = {
      method: request.method(),
      path: new URL(request.url()).pathname,
      body: request.postDataJSON(),
    };
    operations.push(operation);
    return route.fulfill(answer(operation, operations.length));
  });
  return operations;
}

const starts = (operations) => operations.filter(({ path }) => path.endsWith('/sessions'));

test.describe('a title whose sources are all dead', () => {
  test('goes through every source at once and ends on one screen', async ({ page }) => {
    const operations = await mockSources(page, deadSources, deadAnswer);
    await page.goto(`${ORIGIN}/test/player.html?playback=managed&watchlist`);
    const ended = page.getByTestId('sources-exhausted');
    await expect(ended).toContainText('The Movie isn’t available to play right now', {
      timeout: 15_000,
    });
    // Each source asked once, the old 31 s wait per source never taken.
    expect(starts(operations)).toHaveLength(6);
    expect(new Set(starts(operations).map(({ body }) => body.selection.sourceOptionId)).size).toBe(
      6,
    );
    await expect(page.getByTestId('source-preparing')).toHaveCount(0);

    await ended.getByRole('button', { name: 'Add to watchlist' }).click();
    await expect(page.getByTestId('player-watchlist-count')).toHaveText('1');
    await expect(ended.getByRole('button', { name: 'Add to watchlist' })).toHaveCount(0);
  });

  test('lists every source with its readiness under Choose a source', async ({ page }) => {
    await mockSources(page, deadSources, deadAnswer);
    await page.goto(`${ORIGIN}/test/player.html?playback=managed&listed`);
    const ended = page.getByTestId('sources-exhausted');
    await expect(ended).toBeVisible({ timeout: 15_000 });
    await expect(ended.getByRole('button', { name: 'Add to watchlist' })).toHaveCount(0);
    await ended.getByRole('button', { name: 'Choose a source' }).click();
    await expect(ended.locator('.source-choices li')).toHaveCount(6);
    await expect(ended.locator('.source-readiness').first()).toHaveText('Unavailable');
  });

  test('never tries a source that can never be delivered', async ({ page }) => {
    const operations = await mockSources(
      page,
      [source('gone', 'unavailable', []), ...deadSources.slice(0, 2)],
      deadAnswer,
    );
    await page.goto(`${ORIGIN}/test/player.html?playback=managed`);
    await expect(page.getByTestId('sources-exhausted')).toBeVisible({ timeout: 15_000 });
    expect(starts(operations).map(({ body }) => body.selection.sourceOptionId)).not.toContain(
      'source-gone',
    );
    expect(starts(operations)).toHaveLength(2);
  });
});

test.describe('availability tiers', () => {
  const tiered = (name, availability) => {
    const listed = source(name, 'unavailable', ['prepare']);
    return availability ? { ...listed, denSource: { ...listed.denSource, availability } } : listed;
  };
  const sources = [
    tiered('weak', 'weak'),
    tiered('untold'),
    tiered('fair', 'fair'),
    tiered('future', 'excellent'),
    tiered('strong', 'strong'),
    tiered('gone', 'unavailable'),
  ];

  test('a start prepares the strongest first, then fair, weak, the rest in list order', async ({
    page,
  }) => {
    const operations = await mockSources(page, sources, deadAnswer);
    await page.goto(`${ORIGIN}/test/player.html?playback=managed`);
    await expect(page.getByTestId('sources-exhausted')).toBeVisible({ timeout: 15_000 });
    expect(starts(operations).map(({ body }) => body.selection.sourceOptionId)).toEqual([
      'source-strong',
      'source-fair',
      'source-weak',
      'source-untold',
      'source-future',
      'source-gone',
    ]);
  });

  test('Choose a source shows each known tier and nothing for an unknown one', async ({ page }) => {
    await mockSources(page, sources, deadAnswer);
    await page.goto(`${ORIGIN}/test/player.html?playback=managed&listed`);
    const ended = page.getByTestId('sources-exhausted');
    await expect(ended).toBeVisible({ timeout: 15_000 });
    await ended.getByRole('button', { name: 'Choose a source' }).click();
    const choices = ended.locator('.source-choices li');
    await expect(choices).toHaveCount(6);
    for (const [index, word, bars] of [
      [0, 'Weak', '1'],
      [2, 'Fair', '2'],
      [4, 'Strong', '3'],
      [5, 'Unavailable', '0'],
    ]) {
      const tier = choices.nth(index).getByRole('img', { name: `Availability: ${word}` });
      await expect(tier).toHaveText(word);
      await expect(tier).toHaveAttribute('data-bars', bars);
    }
    for (const index of [1, 3]) await expect(choices.nth(index).getByRole('img')).toHaveCount(0);
  });
});

test.describe('a source that is preparing without progress', () => {
  test('says so, then offers another source and Cancel after 10 s, and Try another source advances', async ({
    page,
  }) => {
    await page.clock.install();
    const operations = await mockSources(
      page,
      [source('slow', 'preparing', []), source('other', 'preparing', [])],
      () => preparingAnswer(),
    );
    await page.goto(`${ORIGIN}/test/player.html?playback=managed`);
    const waiting = page.getByTestId('source-preparing');
    await expect(waiting).toContainText('Getting the source ready… no progress yet');
    await expect(waiting).not.toContainText('0%');
    await expect(waiting.getByRole('button', { name: 'Try another source' })).toHaveCount(0);

    await page.clock.fastForward(10_000);
    const another = waiting.getByRole('button', { name: 'Try another source' });
    await expect(another).toBeVisible();
    await expect(waiting.getByRole('button', { name: 'Cancel' })).toBeVisible();

    const before = starts(operations).length;
    await another.click();
    await expect.poll(() => starts(operations).length).toBeGreaterThan(before);
    expect(starts(operations).at(-1).body.selection.sourceOptionId).toBe('source-other');
  });

  test('Cancel closes the player', async ({ page }) => {
    await page.clock.install();
    await mockSources(page, [source('slow', 'preparing', [])], () => preparingAnswer());
    await page.goto(`${ORIGIN}/test/player.html?playback=managed`);
    const waiting = page.getByTestId('source-preparing');
    await expect(waiting).toBeVisible();
    await page.clock.fastForward(10_000);
    await waiting.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByTestId('player-close-count')).toHaveText('1');
  });

  test('shows a percentage once there is progress', async ({ page }) => {
    await mockSources(page, [source('slow', 'preparing', [])], () => preparingAnswer(42));
    await page.goto(`${ORIGIN}/test/player.html?playback=managed`);
    await expect(page.getByTestId('source-preparing')).toContainText('42%');
  });
});
