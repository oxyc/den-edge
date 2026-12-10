import { describe, expect, it, vi } from 'vitest';
import {
  AddonReadClient,
  addonCatalogPages,
  addonContentHref,
  addonDenTitle,
  contentIdentityKey,
  declaresMeta,
  validAddonIdentity,
  videoIdentityKey,
  type CatalogItem,
  type ReadAddon,
} from './addonContent';
import { addonItemHref } from './route';

const identity = {
  namespace: 'addon:0123456789abcdef0123456789abcdef',
  type: 'podcast/season',
  id: 'urn:show:mañana/2',
};

describe('provider-neutral addon content', () => {
  it('keeps content and video identities collision-free and opaque', () => {
    expect(validAddonIdentity(identity)).toBe(true);
    expect(contentIdentityKey(identity)).toMatch(/^c1:[A-Za-z0-9_-]+$/);
    expect(contentIdentityKey({ ...identity, id: `${identity.id}:1` })).not.toBe(
      contentIdentityKey(identity),
    );
    expect(videoIdentityKey({ content: identity, id: 'episode:1/part A' })).toMatch(
      /^v1:[A-Za-z0-9_-]+$/,
    );
    expect(addonContentHref(identity)).toContain(encodeURIComponent(identity.id));
    expect(validAddonIdentity({ ...identity, namespace: 'tmdb' })).toBe(false);
  });

  it('sends the exact projection context beside each operation with the v1 capability headers', async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async (_input, _init) =>
        new Response(JSON.stringify({ items: [{ identity, name: 'Mañana' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const context = {
      interfaceLocale: 'es-UY',
      profileId: 'kid-1',
      contentPolicy: { maximumAge: 13, unknownRatings: 'block' as const, revision: 'policy-7' },
      kidApprovals: [],
    };
    const client = new AddonReadClient('/den/config/read', context, fetchImpl);
    await expect(
      client.catalog(identity.namespace, { id: 'recent', type: identity.type }),
    ).resolves.toEqual([{ identity, name: 'Mañana' }]);

    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe('/den/config/read/catalog');
    expect(init?.headers).toMatchObject({
      'x-den-read-resources': '1',
      'x-den-client-version': '412',
      'x-den-library-wire': '6',
    });
    expect(JSON.parse(String(init?.body))).toEqual({
      projectionContext: context,
      request: {
        authority: identity.namespace,
        catalogId: 'recent',
        type: identity.type,
        arguments: {},
      },
    });
  });
});

const AUTHORITY = identity.namespace;
const item = (id: string, type = 'movie'): CatalogItem => ({
  identity: { namespace: AUTHORITY, type, id },
  name: id,
  external: [],
  minimumAge: null,
});
const ids = (items: CatalogItem[]) => items.map((one) => one.identity.id);
const paged = {
  type: 'movie',
  id: 'top',
  name: 'Top',
  extras: [{ name: 'skip', required: false }],
};

/** An addon catalog of `total` titles answered `size` at a time from `skip`, rounded down to `step` when given. */
function addon(total: number, size: number, step?: number) {
  const asked: Array<Record<string, string | string[]>> = [];
  const client = {
    catalog: vi.fn(async (_authority: string, _catalog: unknown, args: Record<string, string>) => {
      asked.push(args);
      const skip = Number(args.skip ?? 0);
      const from = step ? Math.floor(skip / step) * step : skip;
      return Array.from({ length: Math.max(0, Math.min(size, total - from)) }, (_, at) =>
        item(`tt${from + at + 1}`),
      );
    }),
  };
  return { client, asked };
}

async function drain(load: (page: number) => Promise<CatalogItem[]>) {
  const all: CatalogItem[] = [];
  for (let page = 1; page < 50; page++) {
    const next = await load(page);
    if (!next.length) return all;
    all.push(...next);
  }
  throw new Error('never ended');
}

describe('addon catalog pages', () => {
  it('asks each next page at the count already answered, and stops at the short last page', async () => {
    const { client, asked } = addon(130, 50);
    const all = await drain(addonCatalogPages(client, AUTHORITY, paged, { genre: 'Drama' }));
    expect(all).toHaveLength(130);
    expect(new Set(ids(all)).size).toBe(130);
    expect(asked).toEqual([
      { genre: 'Drama' },
      { genre: 'Drama', skip: '50' },
      { genre: 'Drama', skip: '100' },
    ]);
  });

  it('stops at an empty page when the last full page ends the catalog exactly', async () => {
    const { client, asked } = addon(100, 50);
    expect(await drain(addonCatalogPages(client, AUTHORITY, paged, {}))).toHaveLength(100);
    expect(asked.map((args) => args.skip)).toEqual([undefined, '50', '100']);
  });

  it('pages by 100 for an addon that answers an offset between with a page already held', async () => {
    const { client, asked } = addon(230, 60, 100);
    const all = await drain(addonCatalogPages(client, AUTHORITY, paged, {}));
    expect(ids(all)).toEqual([
      ...Array.from({ length: 60 }, (_, at) => `tt${at + 1}`),
      ...Array.from({ length: 60 }, (_, at) => `tt${at + 101}`),
      ...Array.from({ length: 30 }, (_, at) => `tt${at + 201}`),
    ]);
    expect(asked.map((args) => args.skip)).toEqual([undefined, '60', '100', '200']);
  });

  it('drops titles already shown and ends at a page of nothing new', async () => {
    const pages = [
      [item('tt1'), item('tt2'), item('tt2')],
      [item('tt2'), item('tt3'), item('tt4')],
      [item('tt1'), item('tt3'), item('tt4')],
    ];
    const client = { catalog: vi.fn(async () => pages.shift() ?? []) };
    const load = addonCatalogPages(client, AUTHORITY, paged, {});
    expect(ids(await load(1))).toEqual(['tt1', 'tt2']);
    expect(ids(await load(2))).toEqual(['tt3', 'tt4']);
    // A page of repeats at an offset of 6 is asked once more at 100, which answers nothing.
    expect(await load(3)).toEqual([]);
    expect(await load(4)).toEqual([]);
    expect(client.catalog).toHaveBeenCalledTimes(4);
  });

  it('shows a catalog without skip as its one answer', async () => {
    const { client } = addon(500, 20);
    const load = addonCatalogPages(client, AUTHORITY, { ...paged, extras: [] }, {});
    expect(await load(1)).toHaveLength(20);
    expect(await load(2)).toEqual([]);
    expect(client.catalog).toHaveBeenCalledTimes(1);
  });

  it('asks a failed page again at the same offset', async () => {
    const { client, asked } = addon(300, 100);
    const load = addonCatalogPages(client, AUTHORITY, paged, {});
    await load(1);
    client.catalog.mockRejectedValueOnce(new Error('addon_unavailable'));
    await expect(load(2)).rejects.toThrow('addon_unavailable');
    expect(await load(2)).toHaveLength(100);
    expect(asked.map((args) => args.skip)).toEqual([undefined, '100']);
  });
});

describe('opening an addon title', () => {
  const lessons: ReadAddon = {
    authority: AUTHORITY,
    manifestId: 'org.example',
    manifestVersion: '1.0.0',
    name: 'Example',
    catalogs: [],
    resources: [
      { name: 'catalog', types: ['movie', 'series'], idPrefixes: [], support: 'tested' },
      { name: 'meta', types: ['movie'], idPrefixes: ['ex:'], support: 'tested' },
    ],
  };

  it('uses the addon meta only where it declares the type and id prefix', () => {
    expect(declaresMeta(lessons, item('ex:1').identity)).toBe(true);
    expect(declaresMeta(lessons, item('tt1').identity)).toBe(false);
    expect(declaresMeta(lessons, item('ex:1', 'series').identity)).toBe(false);
    const open = {
      ...lessons,
      resources: [{ ...lessons.resources[1]!, idPrefixes: [], types: [] }],
    };
    expect(declaresMeta(open, item('anything', 'channel').identity)).toBe(true);
  });

  it('names the Den title by TMDB id first, then IMDb id, from the id or the external ids', () => {
    expect(addonDenTitle(item('tmdb:550').identity)).toEqual({ type: 'movie', tmdb: 550 });
    expect(addonDenTitle(item('tt0137523', 'series').identity)).toEqual({
      type: 'tv',
      imdb: 'tt0137523',
    });
    expect(
      addonDenTitle(item('tt0137523').identity, [{ namespace: 'tmdb', type: 'movie', id: '550' }]),
    ).toEqual({ type: 'movie', tmdb: 550 });
    expect(
      addonDenTitle(item('kitsu:1').identity, [{ namespace: 'imdb', type: 'movie', id: 'tt1' }]),
    ).toEqual({ type: 'movie', imdb: 'tt1' });
    expect(addonDenTitle(item('kitsu:1').identity)).toBeNull();
    expect(addonDenTitle(item('tt1', 'channel').identity)).toBeNull();
  });

  it('links the addon detail, the Den title, or the addon detail to look the IMDb id up', () => {
    expect(addonItemHref(lessons, item('ex:1'))).toBe(addonContentHref(item('ex:1').identity));
    expect(addonItemHref(lessons, item('tmdb:550'))).toBe('/movie/550-tmdb-550');
    expect(
      addonItemHref(lessons, {
        ...item('tt0137523', 'series'),
        name: 'Fight Club',
        external: [{ namespace: 'tmdb', type: 'series', id: '1399' }],
      }),
    ).toBe('/tv/1399-fight-club');
    expect(addonItemHref(lessons, item('tt0137523'))).toBe(
      addonContentHref(item('tt0137523').identity),
    );
  });
});
