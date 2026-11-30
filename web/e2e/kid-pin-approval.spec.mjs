// A Kid who reaches a title its policy withholds can ask for the Owner PIN on the spot. The real app, Worker and
// Vault: a wrong PIN writes nothing, the right one writes the same persistent per-title approval the Owner's menu
// writes, the page admits the title, and the approval is still there after a reload.
import { expect, test } from '@playwright/test';
import { E2E_ORIGIN } from './base-url.mjs';
import { CODE, newEdge, routeGuestEdge } from './guest-edge.mjs';

const TITLE = 1002;

async function makeProtectedHousehold(page, edge) {
  await routeGuestEdge(page, edge);
  await page.goto(`${E2E_ORIGIN}/`);
  await page.getByRole('button', { name: 'Look around instead' }).click();
  await page.goto(`${E2E_ORIGIN}/movie/${TITLE}`);
  await expect(page.getByRole('button', { name: 'Watchlist', exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await page.goto(`${E2E_ORIGIN}/#invite=${CODE}`);
  await page
    .getByRole('dialog', { name: 'Accept this invite?' })
    .getByRole('button', { name: 'Accept' })
    .click();
  const owner = page.getByRole('button', { name: 'Switch profile, current Owner' });
  await expect(owner).toBeVisible({ timeout: 30_000 });
  await owner.click();
  await page.getByRole('button', { name: 'Use Kids' }).click();
  await page.getByLabel('New Owner PIN').fill('1234');
  await page.getByLabel('Confirm Owner PIN').fill('1234');
  await expect(page.getByRole('button', { name: 'Switch profile, current Kids' })).toBeVisible({
    timeout: 30_000,
  });
}

const heads = (edge) =>
  JSON.stringify([...edge.libraries].map(([id, library]) => [id, library.head]));

test('a Kid asks for the Owner PIN on a blocked title, and the approval persists', async ({
  page,
  browserName,
}) => {
  test.skip(
    browserName !== 'chromium',
    'DedicatedWorker/Vault authority is covered once; package builds cover TV engines.',
  );
  test.setTimeout(180_000);
  const edge = newEdge({ profiles: true });
  await makeProtectedHousehold(page, edge);
  // Atlas withholds this one title from the Kid's policy; every other answer stays the guest edge's.
  // A same-origin Atlas, which is what lets a Kid's policy be asked at all (without one the title is unavailable).
  await page.route(`${E2E_ORIGIN}/atlas/manifest.json`, (route) =>
    route.fulfill({ json: { id: 'com.den.atlas', name: 'Atlas', catalogs: [] } }),
  );
  // The policy rides on the query string, so match the path whatever follows it.
  await page.route(
    (url) => url.pathname === `/atlas/index/title/movie/${TITLE}.json`,
    (route) => route.fulfill({ json: { eligible: false, minimumAge: 18 } }),
  );

  await page.goto(`${E2E_ORIGIN}/movie/${TITLE}`);
  await expect(page.getByText('This title isn’t available on this profile.')).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByRole('button', { name: 'Watchlist', exact: true })).toHaveCount(0);

  await page.getByRole('button', { name: 'Ask Owner' }).click();
  const dialog = page.getByRole('dialog', { name: 'Allow for Kids?' });
  await expect(dialog).toBeVisible();
  const before = heads(edge);

  // A wrong PIN is refused and nothing is written.
  await dialog.getByLabel('Owner PIN').fill('0000');
  await expect(dialog.getByRole('alert')).toHaveText('That PIN didn’t match.');
  expect(heads(edge)).toBe(before);
  await expect(page.getByText('This title isn’t available on this profile.')).toBeVisible();

  // The right one writes the approval and the page admits the title.
  await dialog.getByLabel('Owner PIN').fill('1234');
  await expect(dialog).toBeHidden({ timeout: 30_000 });
  await expect(page.getByRole('button', { name: 'Watchlist', exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByText('This title isn’t available on this profile.')).toHaveCount(0);
  expect(heads(edge)).not.toBe(before);

  // The approval is durable: a fresh load of the Kid still opens the title.
  await page.reload();
  await expect(page.getByRole('button', { name: 'Watchlist', exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByText('This title isn’t available on this profile.')).toHaveCount(0);
});

// Search without a working atlas still finds the Kid's approved titles by name, and stops once the Owner revokes one.
test('a Kid finds its approved title by name while atlas search fails, until it is revoked', async ({
  page,
  browserName,
}) => {
  test.skip(
    browserName !== 'chromium',
    'DedicatedWorker/Vault authority is covered once; package builds cover TV engines.',
  );
  test.setTimeout(240_000);
  const edge = newEdge({ profiles: true });
  await makeProtectedHousehold(page, edge);
  await page.route(`${E2E_ORIGIN}/atlas/manifest.json`, (route) =>
    route.fulfill({ json: { id: 'com.den.atlas', name: 'Atlas', catalogs: [] } }),
  );
  await page.route(
    (url) => url.pathname === `/atlas/index/title/movie/${TITLE}.json`,
    (route) => route.fulfill({ json: { eligible: false, minimumAge: 18 } }),
  );
  const atlasSearches = [];
  await page.route(
    (url) => url.pathname === '/atlas/index/query.json',
    (route) => {
      atlasSearches.push(route.request().url());
      return route.fulfill({ status: 503, json: { error: 'down' } });
    },
  );
  // The Owner's search finds the title through TMDB, which is where the Owner revokes it from.
  await page.route(
    (url) => url.pathname.endsWith('/search/multi'),
    (route) =>
      route.fulfill({
        json: {
          page: 1,
          total_pages: 1,
          results: [
            {
              media_type: 'movie',
              id: TITLE,
              title: `Movie ${TITLE}`,
              release_date: '2026-01-01',
              poster_path: '/poster.jpg',
              vote_average: 7.5,
              vote_count: 500,
              genre_ids: [18],
            },
          ],
        },
      }),
  );

  await page.goto(`${E2E_ORIGIN}/movie/${TITLE}`);
  await page.getByRole('button', { name: 'Ask Owner' }).click();
  const allow = page.getByRole('dialog', { name: 'Allow for Kids?' });
  await allow.getByLabel('Owner PIN').fill('1234');
  await expect(allow).toBeHidden({ timeout: 30_000 });

  const result = page.getByRole('link', { name: new RegExp(`Movie ${TITLE}`) });
  await page.goto(`${E2E_ORIGIN}/search?q=${encodeURIComponent(`movie ${TITLE}`)}`);
  await expect(result.first()).toBeVisible({ timeout: 30_000 });
  expect(atlasSearches.length, 'atlas was asked, and failed').toBeGreaterThan(0);

  // The Owner revokes it.
  await page.getByRole('button', { name: 'Switch profile, current Kids' }).click();
  await page.getByRole('button', { name: 'Use Owner' }).click();
  await page.getByLabel('Owner PIN').fill('1234');
  await expect(page.getByRole('button', { name: 'Switch profile, current Owner' })).toBeVisible({
    timeout: 30_000,
  });
  await page.goto(`${E2E_ORIGIN}/search?q=${encodeURIComponent(`movie ${TITLE}`)}`);
  await page
    .getByRole('button', { name: `Actions for Movie ${TITLE}` })
    .first()
    .click({ timeout: 30_000 });
  await page
    .getByRole('menu', { name: `Actions for Movie ${TITLE}` })
    .getByRole('menuitem', { name: 'Remove for Kids' })
    .click();
  const remove = page.getByRole('dialog', { name: 'Remove for Kids?' });
  await remove.getByLabel('Owner PIN').fill('1234');
  await expect(remove).toBeHidden({ timeout: 30_000 });

  // Back on the Kid, the revoked title is no longer found.
  await page.getByRole('button', { name: 'Switch profile, current Owner' }).click();
  await page.getByRole('button', { name: 'Use Kids' }).click();
  await expect(page.getByRole('button', { name: 'Switch profile, current Kids' })).toBeVisible({
    timeout: 30_000,
  });
  const asked = atlasSearches.length;
  await page.goto(`${E2E_ORIGIN}/search?q=${encodeURIComponent(`movie ${TITLE}`)}`);
  await expect.poll(() => atlasSearches.length, { timeout: 30_000 }).toBeGreaterThan(asked);
  await expect(result).toHaveCount(0);
});
