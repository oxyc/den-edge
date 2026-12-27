import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Routes } from './routes';
import {
  denAddonOf,
  denConfigureURL,
  DEN,
  findAddon,
  findAtlas,
  findReel,
  findScout,
  hostedInstalls,
  installsOf,
  SCOUT,
} from './scout';

const ROUTES: Routes = {
  den: [{ url: 'http://192.168.1.10:8090/den' }],
  scout: [
    { url: 'http://192.168.1.10:8080' },
    { url: 'https://box.example:8443/scout' },
    { url: 'https://scout.den.example', access: true },
  ],
  subs: [
    { url: 'http://192.168.1.10:8093' },
    { url: 'https://box.example:8443/subs' },
    { url: 'https://subs.den.example', access: true },
  ],
  atlas: [
    { url: 'http://192.168.1.10:8081' },
    { url: 'https://box.example:8443/atlas' },
    { url: 'https://atlas.den.example', access: true },
  ],
  reel: [
    { url: 'http://192.168.1.10:8092' },
    { url: 'https://box.example:8443/reel' },
    { url: 'https://reel.den.example', access: true },
  ],
};
const SCOUT_LAN = 'http://192.168.1.10:8080/sealed-cfg/manifest.json';
const DEN_LAN = 'http://192.168.1.10:8090/den/hearth-cfg/manifest.json';
const SCOUT_PUBLIC = 'https://scout.den.example/sealed-cfg/manifest.json';
const SUBS_LAN = 'http://192.168.1.10:8093/subs-cfg/manifest.json';
const SUBS_PUBLIC = 'https://subs.den.example/subs-cfg/manifest.json';
const THEIRS = 'https://torrentio.example/debrid-token/manifest.json';

describe('Den addon settings routes', () => {
  it('derives Hearth configure only from matching first-party route metadata', () => {
    expect(denConfigureURL('http://192.168.1.10:8090/den/sealed-cfg/manifest.json', ROUTES)).toBe(
      'http://192.168.1.10:8090/den/configure',
    );
    expect(denConfigureURL(THEIRS, ROUTES)).toBeNull();
    expect(denConfigureURL('http://192.168.1.10:8090/den/sealed-cfg/manifest.json', {})).toBeNull();
    expect(denConfigureURL('http://192.168.1.10:8090/den/sealed-cfg', ROUTES)).toBeNull();
  });

  it('never offers the owner setup page for a shared access', () => {
    expect(
      denConfigureURL('http://192.168.1.10:8090/den/~a1b2c3d4/manifest.json', ROUTES),
    ).toBeNull();
  });
});

/** Manifests by URL; anything else is this origin's app shell, which is not JSON. */
function addons(manifests: Record<string, string | Record<string, unknown>>) {
  const asked: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    asked.push(String(input));
    const manifest = manifests[String(input)];
    return manifest
      ? new Response(JSON.stringify(typeof manifest === 'string' ? { id: manifest } : manifest))
      : new Response('<!doctype html>', { status: 200 });
  };
  return { asked, fetchImpl };
}

describe('findAddon', () => {
  it('asks scout under this origin, whichever of its addresses the install is on, and nobody else’s addon', async () => {
    for (const install of [SCOUT_LAN, SCOUT_PUBLIC]) {
      const { asked, fetchImpl } = addons({ '/scout/sealed-cfg/manifest.json': 'com.den.scout' });
      expect(await findAddon([THEIRS, SUBS_LAN, install], ROUTES, SCOUT, fetchImpl)).toEqual({
        install: install.replace('/manifest.json', ''),
        base: '/scout/sealed-cfg',
      });
      expect(asked, install).toEqual(['/scout/sealed-cfg/manifest.json']);
    }
  });

  it('is null when no plugin is scout, or the table has none', async () => {
    expect(await findAddon([THEIRS], ROUTES, SCOUT, addons({}).fetchImpl)).toBeNull();
    expect(await findAddon([SCOUT_LAN], {}, SCOUT, addons({}).fetchImpl)).toBeNull();
  });
});

describe('findScout', () => {
  const install = 'http://192.168.1.10:8090/den/sealed-cfg/manifest.json';

  it('opts into neutral playback only for the supported versioned capability', async () => {
    const asked: [string, RequestInit | undefined][] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      asked.push([String(input), init]);
      if (String(input).endsWith('/playback/capabilities'))
        return Response.json({ v: 1, playbackSessions: 1, minimumClientVersion: 411 });
      if (String(input).endsWith('/activity/capabilities'))
        return Response.json({
          v: 1,
          addonActivity: 1,
          minimumClientVersion: 412,
          minimumLibraryWire: 6,
        });
      return new Response(JSON.stringify({ id: DEN.id }));
    };
    expect(await findScout([install], ROUTES, fetchImpl)).toEqual({
      install: install.replace('/manifest.json', ''),
      base: '/den/sealed-cfg',
      playback: '/den/sealed-cfg/playback',
      read: '/den/sealed-cfg/read',
      jobs: '/den/sealed-cfg/jobs',
      activity: '/den/sealed-cfg/activity',
    });
    expect(asked.map(([url]) => url)).toEqual([
      '/den/sealed-cfg/manifest.json',
      '/den/sealed-cfg/playback/capabilities',
      '/den/sealed-cfg/activity/capabilities',
    ]);
    expect(asked[1]?.[1]).toMatchObject({ cache: 'no-store' });
    const headers = new Headers(asked[1]?.[1]?.headers);
    expect(headers.get('x-den-playback-sessions')).toBe('1');
    expect(headers.get('x-den-client-version')).toBe('411');
  });

  it('keeps combined installs on legacy playback for a concealed or unsupported capability', async () => {
    for (const capability of [
      new Response(null, { status: 404 }),
      Response.json({ v: 1, playbackSessions: 1, minimumClientVersion: 412 }),
      Response.json({ v: 2, playbackSessions: 1, minimumClientVersion: 411 }),
    ]) {
      const fetchImpl: typeof fetch = async (input) => {
        if (String(input).endsWith('/playback/capabilities')) return capability.clone();
        if (String(input).endsWith('/activity/capabilities'))
          return new Response(null, { status: 404 });
        return new Response(JSON.stringify({ id: DEN.id }));
      };
      expect(await findScout([install], ROUTES, fetchImpl)).toEqual({
        install: install.replace('/manifest.json', ''),
        base: '/den/sealed-cfg',
        read: '/den/sealed-cfg/read',
        jobs: '/den/sealed-cfg/jobs',
      });
    }
  });

  it('keeps a minimum-version refusal on the neutral boundary while stale Web reloads once', async () => {
    const reload = vi.fn();
    const stored = new Map<string, string>();
    vi.stubGlobal('sessionStorage', {
      getItem: (name: string) => stored.get(name) ?? null,
      removeItem: (name: string) => stored.delete(name),
      setItem: (name: string, value: string) => stored.set(name, value),
    });
    vi.stubGlobal('location', { href: 'https://den.example/', reload });
    const fetchImpl: typeof fetch = async (input) =>
      String(input).endsWith('/playback/capabilities')
        ? Response.json(
            { action: 'reload', displayText: 'Reload Den to continue.' },
            { status: 426 },
          )
        : Response.json({ id: DEN.id });
    await expect(findScout([install], ROUTES, fetchImpl)).resolves.toMatchObject({
      playback: '/den/sealed-cfg/playback',
    });
    expect(reload).toHaveBeenCalledOnce();
    await findScout([install], ROUTES, fetchImpl);
    expect(reload).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
  });

  it('keeps combined installs on legacy playback when the live probe fails', async () => {
    const fetchImpl: typeof fetch = async (input) => {
      if (String(input).endsWith('/playback/capabilities')) throw new TypeError('offline');
      if (String(input).endsWith('/activity/capabilities')) throw new TypeError('offline');
      return new Response(JSON.stringify({ id: DEN.id }));
    };
    expect(await findScout([install], ROUTES, fetchImpl)).toEqual({
      install: install.replace('/manifest.json', ''),
      base: '/den/sealed-cfg',
      read: '/den/sealed-cfg/read',
      jobs: '/den/sealed-cfg/jobs',
    });
  });

  it('accepts Hearth’s canonical id and the deployed transition id', async () => {
    for (const id of ['com.den.hearth', 'com.den.addon']) {
      const fetchImpl: typeof fetch = async (_input) =>
        String(_input).endsWith('/playback/capabilities')
          ? new Response(null, { status: 404 })
          : new Response(JSON.stringify({ id }));
      expect(await findScout([install], ROUTES, fetchImpl)).toMatchObject({
        base: '/den/sealed-cfg',
      });
    }
  });
});

/** den-spec capabilities-v1 §5: what Hearth and atlas declare on every manifest. */
const HEARTH_CAPABILITIES = [
  'playbackSessions',
  'readResources',
  'jobs',
  'activity',
  'trailers',
  'wakeController',
  'segmentScan',
];

describe('declared capabilities (den-spec capabilities-v1)', () => {
  const install = 'http://192.168.1.10:8090/den/sealed-cfg/manifest.json';
  const hearth = (manifest: Record<string, unknown>): typeof fetch => {
    const asked: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      asked.push(String(input));
      if (String(input).endsWith('/playback/capabilities'))
        return Response.json({ v: 1, playbackSessions: 1, minimumClientVersion: 411 });
      if (String(input).endsWith('/activity/capabilities'))
        return Response.json({ v: 1, addonActivity: 1 });
      return Response.json(manifest);
    };
    return Object.assign(fetchImpl, { asked });
  };

  it('finds Hearth exactly as its id did when the manifest declares what Hearth emits', async () => {
    const byId = await findScout([install], ROUTES, hearth({ id: DEN.id }));
    const declared = await findScout(
      [install],
      ROUTES,
      hearth({ id: DEN.id, denCapabilities: HEARTH_CAPABILITIES }),
    );
    expect(declared).toEqual(byId);
    expect(declared).toEqual({
      install: install.replace('/manifest.json', ''),
      base: '/den/sealed-cfg',
      playback: '/den/sealed-cfg/playback',
      read: '/den/sealed-cfg/read',
      jobs: '/den/sealed-cfg/jobs',
      activity: '/den/sealed-cfg/activity',
    });
  });

  it('offers only the routes a declared list names, and never probes the others', async () => {
    const fetchImpl = hearth({ id: DEN.id, denCapabilities: ['playbackSessions', 'jobs'] });
    expect(await findScout([install], ROUTES, fetchImpl)).toEqual({
      install: install.replace('/manifest.json', ''),
      base: '/den/sealed-cfg',
      playback: '/den/sealed-cfg/playback',
      jobs: '/den/sealed-cfg/jobs',
    });
    expect((fetchImpl as unknown as { asked: string[] }).asked).toEqual([
      '/den/sealed-cfg/manifest.json',
      '/den/sealed-cfg/playback/capabilities',
    ]);
  });

  it('a declared list decides alone; a malformed one falls back to the id', async () => {
    expect(
      await findScout([install], ROUTES, hearth({ id: DEN.id, denCapabilities: ['jobs'] })),
      'Hearth’s id without playbackSessions in its own list',
    ).toBeNull();
    for (const malformed of ['playbackSessions', ['jobs', 1], null, { jobs: true }]) {
      expect(
        await findScout([install], ROUTES, hearth({ id: DEN.id, denCapabilities: malformed })),
        JSON.stringify(malformed),
      ).toMatchObject({ read: '/den/sealed-cfg/read', jobs: '/den/sealed-cfg/jobs' });
    }
  });

  it('finds atlas by its dataset capability, as its id did', async () => {
    const atlasInstall = ['https://atlas.den.example/manifest.json'];
    for (const manifest of [
      { id: 'com.den.atlas' },
      { id: 'com.den.atlas', denCapabilities: ['dataset'] },
    ]) {
      const { fetchImpl } = addons({ '/atlas/manifest.json': manifest });
      expect(await findAtlas(atlasInstall, ROUTES, fetchImpl), JSON.stringify(manifest)).toEqual({
        install: 'https://atlas.den.example',
        base: '/atlas',
      });
    }
    const hearthHere = addons({
      '/atlas/manifest.json': { id: 'com.den.atlas', denCapabilities: HEARTH_CAPABILITIES },
    });
    expect(await findAtlas(atlasInstall, ROUTES, hearthHere.fetchImpl)).toBeNull();
  });

  it('retired standalone ids are still matched by id alone', async () => {
    const { fetchImpl } = addons({
      '/scout/sealed-cfg/manifest.json': { id: DEN.id, denCapabilities: HEARTH_CAPABILITIES },
    });
    expect(await findAddon([SCOUT_LAN], ROUTES, SCOUT, fetchImpl)).toBeNull();
  });
});

describe('a table that names no address for the service', () => {
  /** What a public name serves: the household's LAN addresses and tailnet name are nobody else's. */
  const PUBLIC_ONLY: Routes = { edge: [{ url: 'https://api.den.example' }] };

  it('reads the config segment off the install itself, whichever shape it is', async () => {
    const TAILNET = 'https://box.tail0000.ts.net:8443/scout/sealed-cfg/manifest.json';
    for (const install of [SCOUT_LAN, TAILNET]) {
      const { asked, fetchImpl } = addons({ '/scout/sealed-cfg/manifest.json': 'com.den.scout' });
      expect(await findAddon([install], PUBLIC_ONLY, SCOUT, fetchImpl)).toEqual({
        install: install.replace('/manifest.json', ''),
        base: '/scout/sealed-cfg',
      });
      // The mount is stripped as a whole segment, so both shapes land on the same place to ask.
      expect(asked, install).toEqual(['/scout/sealed-cfg/manifest.json']);
    }
  });

  /**
   * Never a host outside the household, and never even a request. A guess is asked of this origin,
   * which on a public name means the edge logs the path — and a third-party config is often
   * plaintext, carrying its owner's debrid key. Den's own configs are sealed; other people's are
   * not ours to copy into somebody's request log.
   */
  it('never probes an addon on a host outside the household', async () => {
    const { asked, fetchImpl } = addons({});
    expect(await findAddon([THEIRS], PUBLIC_ONLY, SCOUT, fetchImpl)).toBeNull();
    expect(asked, 'a stranger’s config segment is never put in a URL').toEqual([]);
  });

  /**
   * The household's OWN install, on a public name, is refused just the same — and this is the live
   * shape, not a hypothetical: a table cut down to edge and play, with installs that are public
   * names. `scout.den.example` is not the page's host, not the tailnet, not a LAN address and not named
   * by that table, so nothing here can tell it from a stranger's addon, and the safe answer is none.
   *
   * Which means a table that names no address for a service is not a neutral state for one whose
   * installs are public names: it is the service switched off. What turns it back on is the entry.
   */
  it('refuses the household’s own public-name install while the table names no address', async () => {
    const { asked, fetchImpl } = addons({ '/scout/sealed-cfg/manifest.json': 'com.den.scout' });
    expect(await findAddon([SCOUT_PUBLIC], PUBLIC_ONLY, SCOUT, fetchImpl)).toBeNull();
    expect(asked, 'and it is never asked about either').toEqual([]);
  });

  /** Naming that public address is the whole fix, and it costs no request to the address itself. */
  it('places that install as soon as the table names its public address', async () => {
    const named: Routes = {
      ...PUBLIC_ONLY,
      scout: [{ url: 'https://scout.den.example', access: true }],
    };
    const { asked, fetchImpl } = addons({ '/scout/sealed-cfg/manifest.json': 'com.den.scout' });
    expect(await findAddon([SCOUT_PUBLIC], named, SCOUT, fetchImpl)).toEqual({
      install: 'https://scout.den.example/sealed-cfg',
      base: '/scout/sealed-cfg',
    });
    // The entry identifies the install; it is never fetched. The browser asks this origin, which the
    // relay serves — and d-scout itself is behind Access, which a page has no service token for.
    expect(asked).toEqual(['/scout/sealed-cfg/manifest.json']);
  });

  /** And while the table CAN disqualify it, a stranger's URL is never touched at all. */
  it('leaves other addons alone while the table names addresses', async () => {
    const { asked, fetchImpl } = addons({});
    expect(await findAddon([THEIRS], ROUTES, SCOUT, fetchImpl)).toBeNull();
    expect(asked).toEqual([]);
  });
});

describe('findAtlas', () => {
  it('is a plugin, else this origin’s own, else none', async () => {
    const plugin = addons({ '/atlas/manifest.json': 'com.den.atlas' });
    expect(
      await findAtlas(['https://atlas.den.example/manifest.json'], ROUTES, plugin.fetchImpl),
    ).toEqual({
      install: 'https://atlas.den.example',
      base: '/atlas',
    });
    expect((await findAtlas([], ROUTES, plugin.fetchImpl))?.base).toBe('/atlas');
    expect(
      await findAtlas([], ROUTES, addons({}).fetchImpl),
      'nothing under /atlas here',
    ).toBeNull();
  });

  /** An origin that cannot answer (Cloudflare's 52x, a dropped connection) says nothing about whether atlas is there. */
  it('is undefined, not none, when this origin could not be reached', async () => {
    const down = async () => new Response('<html>522</html>', { status: 522 });
    expect(await findAtlas([], ROUTES, down)).toBeUndefined();
    const offline = async () => Promise.reject(new TypeError('Failed to fetch'));
    expect(
      await findAtlas(['https://atlas.den.example/manifest.json'], ROUTES, offline),
    ).toBeUndefined();
  });
});

describe('findReel', () => {
  it('is a plugin, else this origin’s own, else none', async () => {
    const plugin = addons({ '/reel/manifest.json': 'com.den.reel' });
    expect(
      await findReel(['https://reel.den.example/manifest.json'], ROUTES, plugin.fetchImpl),
    ).toEqual({
      install: 'https://reel.den.example',
      base: '/reel',
    });
    // A guest lists no plugins, because a guest has no library — and the billboard still wants its trailer.
    // Hearth serves Reel under /reel with a health check and no manifest of its own.
    const hearth = addons({ '/reel/health': { status: 'ok' } });
    expect((await findReel([], ROUTES, hearth.fetchImpl))?.base).toBe('/reel');
    expect(hearth.asked).toEqual(['/reel/health']);
    // An origin without Reel answers its app's HTML.
    expect(await findReel([], ROUTES, addons({}).fetchImpl), 'nothing under /reel here').toBeNull();
  });

  // Trailers come from Reel by its id, never from whichever addon serves `meta`: atlas serves `meta` for stock
  // Stremio clients (oxyc/den-atlas#252) and has no trailers to give.
  it('is never atlas, though atlas serves meta', async () => {
    const atlas = {
      id: 'com.den.atlas',
      resources: ['dataset', 'catalog', 'meta'],
      idPrefixes: ['tt', 'tmdb:'],
    };
    const { asked, fetchImpl } = addons({ '/atlas/manifest.json': atlas });
    expect(
      await findReel(['https://d-atlas.den.example/manifest.json'], ROUTES, fetchImpl),
    ).toBeNull();
    expect(asked).toEqual(['/reel/health']);
  });

  it('uses /reel/health without probing a guessed manifest when the public routes table omits reel', async () => {
    const { asked, fetchImpl } = addons({ '/reel/health': { status: 'ok' } });
    expect(
      await findReel(
        ['https://box.tailce93d3.ts.net:8443/reel/sealed-cfg/manifest.json'],
        {},
        fetchImpl,
      ),
    ).toEqual({
      install: '/reel',
      base: '/reel',
    });
    expect(asked).toEqual(['/reel/health']);
  });
});

describe('denAddonOf', () => {
  it('names Den’s own plugins on any of their addresses, and nobody else’s', () => {
    expect(denAddonOf(SUBS_LAN, ROUTES)).toEqual({
      name: 'subs',
      label: 'Den Subtitles',
      role: 'Subtitles',
    });
    expect(denAddonOf(SCOUT_PUBLIC, ROUTES)?.label).toBe('Den Scout');
    expect(denAddonOf(THEIRS, ROUTES)).toBeNull();
    expect(denAddonOf(SUBS_LAN, {}), 'before the table arrives').toBeNull();
  });
});

describe('installsOf', () => {
  it('lists the installs of one service, without their manifest file', () => {
    expect(installsOf([THEIRS, SUBS_LAN, SUBS_PUBLIC, SCOUT_PUBLIC], ROUTES, 'subs')).toEqual([
      'http://192.168.1.10:8093/subs-cfg',
      'https://subs.den.example/subs-cfg',
    ]);
  });
});

describe('addons shared through a grant', () => {
  const SHARED = (addon: string) => `https://den.example/${addon}/~a1b2c3d4/manifest.json`;
  beforeEach(() =>
    vi.stubGlobal('location', { href: 'https://den.example/', hostname: 'den.example' }),
  );
  afterEach(() => vi.unstubAllGlobals());

  it('are asked on their own ~gid base, whatever the routes table says', async () => {
    const { asked, fetchImpl } = addons({ '/scout/~a1b2c3d4/manifest.json': 'com.den.scout' });
    // The library's own plugin comes first, and a shared one is what is left when it has none.
    expect(await findAddon([SHARED('scout')], {}, SCOUT, fetchImpl)).toEqual({
      install: 'https://den.example/scout/~a1b2c3d4',
      base: '/scout/~a1b2c3d4',
    });
    expect(asked).toEqual(['/scout/~a1b2c3d4/manifest.json']);
    expect(await findAddon([SHARED('atlas')], ROUTES, SCOUT, addons({}).fetchImpl)).toBeNull();
    expect(
      await findAddon(
        [SCOUT_LAN, SHARED('scout')],
        ROUTES,
        SCOUT,
        addons({ '/scout/sealed-cfg/manifest.json': 'com.den.scout' }).fetchImpl,
      ),
    ).toMatchObject({
      base: '/scout/sealed-cfg',
    });
  });

  it('find atlas and reel the same way', async () => {
    expect(
      await findAtlas(
        [SHARED('atlas')],
        {},
        addons({ '/atlas/~a1b2c3d4/manifest.json': 'com.den.atlas' }).fetchImpl,
      ),
    ).toMatchObject({ base: '/atlas/~a1b2c3d4' });
    expect(
      await findReel(
        [SHARED('reel')],
        {},
        addons({ '/reel/~a1b2c3d4/manifest.json': 'com.den.reel' }).fetchImpl,
      ),
    ).toMatchObject({ base: '/reel/~a1b2c3d4' });
  });

  it('give den-remux their ~gid subtitles install, as an origin and one segment', () => {
    expect(installsOf([SHARED('scout'), SHARED('subtitles'), SUBS_LAN], ROUTES, 'subs')).toEqual([
      'https://den.example/subtitles/~a1b2c3d4',
      'http://192.168.1.10:8093/subs-cfg',
    ]);
  });
});

describe('hostedInstalls', () => {
  it('is the config segment of each Den addon the library has, and nothing for one it lacks', () => {
    expect(
      hostedInstalls(
        [
          THEIRS,
          DEN_LAN,
          SCOUT_LAN,
          SUBS_PUBLIC,
          'http://192.168.1.10:8081/atlas-cfg/manifest.json',
        ],
        ROUTES,
      ),
    ).toEqual({
      den: 'hearth-cfg',
      scout: 'sealed-cfg',
      subtitles: 'subs-cfg',
      atlas: 'atlas-cfg',
    });
  });

  it('skips an install that is not a plain base64url segment', () => {
    expect(hostedInstalls(['http://192.168.1.10:8080/a.b%20c/manifest.json'], ROUTES)).toEqual({});
    expect(hostedInstalls(['http://192.168.1.10:8080/~x/manifest.json'], ROUTES)).toEqual({});
    expect(hostedInstalls([], ROUTES)).toEqual({});
  });

  it('accepts a combined Hearth segment larger than the legacy addon bound', () => {
    const large = 'h'.repeat(3_000);
    expect(hostedInstalls([`http://192.168.1.10:8090/den/${large}/manifest.json`], ROUTES)).toEqual(
      {
        den: large,
      },
    );
    expect(hostedInstalls([`http://192.168.1.10:8080/${large}/manifest.json`], ROUTES)).toEqual({});
  });
});
