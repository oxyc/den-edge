// A third-party Stremio addon behind the household's Hearth, for browsing its catalogs page by page and opening its
// titles. The addon is a stub of a real one — a manifest and its metas, as the addon itself would answer — and the
// read routes project it the way Hearth does (`den-hearth` crates/hearth/src/read.rs): `skip` is an item offset into
// the addon's list, `genre` picks the list, the identity is the addon's own id under its authority, `external` is
// read off `imdb_id`/`moviedb_id`, and `meta` for a type or id prefix the manifest does not declare is refused with
// `resource_not_found`.
import { expect } from '@playwright/test';
import { remoteKey } from './avplay-fixture.mjs';
import { E2E_ORIGIN } from './base-url.mjs';
import { CODE, GID, routeGuestEdge } from './guest-edge.mjs';

const AUTHORITY = 'addon:fedcba9876543210fedcba9876543210';
const PAGE = 50;

const film = (id, name, more = {}) => ({ id, type: 'movie', name, ...more });

/** 130 films keyed by IMDb id, with one repeated where page 1 meets page 2, as a moving chart does. */
const popular = Array.from({ length: 130 }, (_, at) =>
  film(`tt${1_000_001 + at}`, `Popular ${at + 1}`),
);
popular.splice(PAGE, 0, popular[PAGE - 1]);
const comedy = [film('tt2000001', 'Comedy 1'), film('tt2000002', 'Comedy 2')];
const picks = [
  film('stub:lesson-1', 'A stub lesson'),
  film('tmdb:603', 'Picked by TMDB id'),
  { id: 'kitsu:42', type: 'series', name: 'An anime with no other id' },
];

export const STUB_ADDON = {
  manifest: {
    id: 'org.example.stub',
    version: '1.0.0',
    name: 'Stub catalogs',
    types: ['movie', 'series'],
    resources: ['catalog', { name: 'meta', types: ['movie'], idPrefixes: ['stub:'] }],
    catalogs: [
      {
        type: 'movie',
        id: 'popular',
        name: 'Popular films',
        extra: [{ name: 'genre', options: ['Drama', 'Comedy'] }, { name: 'skip' }],
      },
      { type: 'movie', id: 'picks', name: 'Staff picks' },
    ],
  },
  catalog(id, extra) {
    const list = id === 'picks' ? picks : extra.genre === 'Comedy' ? comedy : popular;
    const skip = Number(extra.skip ?? 0);
    return { metas: id === 'picks' ? list : list.slice(skip, skip + PAGE) };
  },
  meta(type, id) {
    return id === 'stub:lesson-1'
      ? { meta: { id, type, name: 'A stub lesson', description: 'Told by the addon’s own meta.' } }
      : null;
  },
};

const strings = (value) => (Array.isArray(value) ? value : value === undefined ? [] : [value]);

/** Hearth's `resource_allowed`: the resource is declared, for this type, and for this id's prefix. */
function declared(manifest, name, type, id) {
  const resource = manifest.resources.find(
    (candidate) => candidate === name || candidate?.name === name,
  );
  if (!resource) return false;
  const types = typeof resource === 'object' && resource.types ? resource.types : manifest.types;
  const prefixes =
    typeof resource === 'object' && resource.idPrefixes
      ? resource.idPrefixes
      : (manifest.idPrefixes ?? []);
  return (
    (!types.length || types.includes(type)) &&
    (!prefixes.length || prefixes.some((prefix) => id.startsWith(prefix)))
  );
}

const projectMeta = (meta) => ({
  identity: { namespace: AUTHORITY, type: meta.type, id: meta.id },
  name: meta.name,
  external: [
    ...strings(meta.imdb_id).map((id) => ({ namespace: 'imdb', type: meta.type, id })),
    ...strings(meta.moviedb_id).map((id) => ({ namespace: 'tmdb', type: meta.type, id: `${id}` })),
  ],
  minimumAge: null,
  ...(meta.description ? { facts: { description: meta.description } } : {}),
});

function projectManifest(manifest) {
  return {
    authority: AUTHORITY,
    manifestId: manifest.id,
    manifestVersion: manifest.version,
    name: manifest.name,
    resources: manifest.resources.map((resource) => {
      const name = typeof resource === 'string' ? resource : resource.name;
      return {
        name,
        types: resource.types ?? manifest.types,
        idPrefixes: resource.idPrefixes ?? manifest.idPrefixes ?? [],
        support: 'tested',
      };
    }),
    catalogs: manifest.catalogs.map((catalog) => ({
      type: catalog.type,
      id: catalog.id,
      name: catalog.name,
      extras: (catalog.extra ?? []).map((extra) => ({
        name: extra.name,
        required: extra.isRequired ?? false,
        ...(extra.options ? { choices: extra.options } : {}),
      })),
    })),
  };
}

/**
 * Route the guest's Hearth to `STUB_ADDON`, and TMDB's `/find` to `found` (an IMDb id → TMDB movie id). Returns every
 * read and every `/find` asked.
 */
export async function routeAddonCatalogs(page, edge, found = { tt1000001: 550 }) {
  await routeGuestEdge(page, edge);
  const reads = [];
  const finds = [];
  const { manifest } = STUB_ADDON;
  await page.route(`${E2E_ORIGIN}/den/~${GID}/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname.endsWith('/manifest.json'))
      return route.fulfill({
        json: { id: 'com.den.hearth', name: 'Hearth', version: '1.0.0', resources: ['stream'] },
      });
    if (url.pathname.endsWith('/playback/capabilities'))
      return route.fulfill({ json: { v: 1, playbackSessions: 1, minimumClientVersion: 1 } });
    const operation = url.pathname.match(/\/read\/(addons|catalog|metadata)$/)?.[1];
    if (!operation) return route.fulfill({ status: 404, json: { error: 'not_found' } });
    const body = request.postDataJSON();
    reads.push({ operation, request: body.request });
    if (operation === 'addons')
      return route.fulfill({ json: { addons: [projectManifest(manifest)] } });
    const { request: asked } = body;
    if (operation === 'catalog') {
      const catalog = manifest.catalogs.find(
        (candidate) => candidate.id === asked.catalogId && candidate.type === asked.type,
      );
      const names = (catalog?.extra ?? []).map((extra) => extra.name);
      if (!catalog) return route.fulfill({ status: 404, json: { error: 'catalog_not_found' } });
      if (Object.keys(asked.arguments).some((name) => !names.includes(name)))
        return route.fulfill({ status: 400, json: { error: 'unknown_extra' } });
      const answer = STUB_ADDON.catalog(catalog.id, asked.arguments);
      return route.fulfill({ json: { items: answer.metas.map(projectMeta) } });
    }
    const { type, id } = asked.locator;
    if (!declared(manifest, 'meta', type, id))
      return route.fulfill({ status: 404, json: { error: 'resource_not_found' } });
    const answer = STUB_ADDON.meta(type, id);
    return answer
      ? route.fulfill({ json: projectMeta(answer.meta) })
      : route.fulfill({ status: 502, json: { error: 'addon_unavailable' } });
  });
  // Registered after the guest edge's TMDB routes, so these win for `/find`; titles still come from the guest edge.
  for (const pattern of ['https://api.themoviedb.org/3/find/**', '**/tmdb/3/find/**'])
    await page.route(pattern, (route) => {
      const imdb = new URL(route.request().url()).pathname.split('/').pop();
      finds.push(imdb);
      const id = found[imdb];
      return route.fulfill({
        json: { movie_results: id ? [{ id }] : [], tv_results: [], person_results: [] },
      });
    });
  return { reads, finds };
}

const catalogReads = (routed, catalogId) =>
  routed.reads.filter(
    ({ operation, request }) => operation === 'catalog' && request.catalogId === catalogId,
  );

/** Move along a shelf to its end: by scrolling it, or on a TV by the remote's Right, a card at a time. */
async function towardEnd(page, shelf, remote) {
  if (!remote) {
    await shelf.locator('.addon-row').evaluate((row) => {
      row.scrollLeft = row.scrollWidth;
    });
    return;
  }
  for (let press = 0; press < 12; press++) await remoteKey(page, 'ArrowRight', 39);
}

/**
 * Accept the invite, page through a third-party catalog to its end, filter it by genre, and open its titles: by the
 * addon's own meta, by the TMDB id in its id, by the IMDb id in its id, and one that names no title Den knows.
 */
export async function completeAddonCatalogJourney(page, routed, { remote = false } = {}) {
  await page.goto(`${E2E_ORIGIN}/#invite=${CODE}`);
  await page
    .getByRole('dialog', { name: 'Accept this invite?' })
    .getByRole('button', { name: 'Accept', exact: true })
    .click();
  const popular = page.getByRole('region', { name: 'Popular films' });
  const picks = page.getByRole('region', { name: 'Staff picks' });
  await expect(popular.getByRole('link', { name: 'Popular 1', exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await expect(popular.getByRole('link')).toHaveCount(PAGE);
  expect(catalogReads(routed, 'popular').map(({ request }) => request.arguments)).toEqual([{}]);

  // The shelf asks for the next page as its end nears, at the count of items the addon has answered.
  if (remote) await popular.getByRole('link', { name: 'Popular 1', exact: true }).focus();
  await expect
    .poll(
      async () => {
        await towardEnd(page, popular, remote);
        return catalogReads(routed, 'popular').length;
      },
      { timeout: 30_000 },
    )
    .toBe(3);
  await expect(popular.getByRole('link', { name: 'Popular 130', exact: true })).toBeAttached();
  // The repeat where page 1 met page 2 is shown once.
  await expect(popular.getByRole('link')).toHaveCount(130);
  expect(catalogReads(routed, 'popular').map(({ request }) => request.arguments)).toEqual([
    {},
    { skip: '50' },
    { skip: '100' },
  ]);
  // Page 3 was short: the catalog has ended, and the shelf's end asks for nothing more.
  for (let tries = 0; tries < 3; tries++) await towardEnd(page, popular, remote);
  await page.waitForTimeout(500);
  expect(catalogReads(routed, 'popular')).toHaveLength(3);

  // A catalog without `skip` is its one answer.
  await expect(picks.getByRole('link')).toHaveCount(3);
  expect(catalogReads(routed, 'picks').map(({ request }) => request.arguments)).toEqual([{}]);

  // The manifest's genre extra filters the catalog, and its pages carry the genre.
  await popular.getByRole('combobox', { name: /genre/ }).selectOption('Comedy');
  await popular.getByRole('button', { name: 'Apply' }).click();
  await expect(popular.getByRole('link', { name: 'Comedy 1', exact: true })).toBeVisible();
  await expect(popular.getByRole('link')).toHaveCount(2);
  await expect
    .poll(() =>
      catalogReads(routed, 'popular')
        .slice(3)
        .map(({ request }) => request.arguments),
    )
    .toEqual([{ genre: 'Comedy' }, { genre: 'Comedy', skip: '2' }]);

  // The addon declares `meta` for `stub:` films: its own detail.
  await picks.getByRole('link', { name: 'A stub lesson' }).click();
  await expect(page.getByRole('heading', { name: 'A stub lesson', level: 1 })).toBeVisible();
  await expect(page.getByText('Told by the addon’s own meta.')).toBeVisible();
  await expect(page).toHaveURL(
    /\/addon\/addon%3Afedcba9876543210fedcba9876543210\/movie\/stub%3Alesson-1/,
  );
  await page.goBack();

  // No `meta` for a `tmdb:` id: Den's own title page for it.
  await picks.getByRole('link', { name: 'Picked by TMDB id' }).click();
  await expect(page).toHaveURL(/\/movie\/603(?:-|$)/);
  await expect(page.getByRole('heading', { name: 'Movie 603', level: 1 })).toBeVisible();
  await page.goBack();

  // No `meta` for an IMDb-keyed film: looked up by its IMDb id, and opened as that Den title.
  await page.reload();
  await expect(popular.getByRole('link', { name: 'Popular 1', exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await popular.getByRole('link', { name: 'Popular 1', exact: true }).click();
  await expect(page).toHaveURL(/\/movie\/550(?:-|$)/);
  await expect(page.getByRole('heading', { name: 'Movie 550', level: 1 })).toBeVisible();
  expect(routed.finds).toEqual(['tt1000001']);
  await page.goBack();

  // Nothing to look up: the page shows what the catalog said, not a failure.
  await picks.getByRole('link', { name: 'An anime with no other id' }).click();
  await expect(
    page.getByRole('heading', { name: 'An anime with no other id', level: 1 }),
  ).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
}
