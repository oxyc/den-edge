import { describe, expect, it, vi } from 'vitest';
import type { Routes } from './routes';

/**
 * den-edge on the web app's own origin: it relays a path only under a prefix its relay table names (`ADDON_RELAY`), and
 * answers any other path's request the way an unrelayed one is, `404 no_relay`.
 */
const edge = vi.hoisted(() => ({ relays: new Set<string>() }));
vi.mock('./relayFetch', () => ({
  relayFetch: async (input: RequestInfo | URL) => {
    const path = new URL(String(input), 'https://den.example').pathname;
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    const prefix = path.split('/')[1] ?? '';
    if (!edge.relays.has(prefix)) return json({ error: 'no_relay' }, 404);
    if (path === `/den/${CONFIG}/manifest.json`)
      return json({
        id: 'com.den.hearth',
        resources: ['stream'],
        denCapabilities: ['playbackSessions', 'readResources', 'jobs', 'activity'],
      });
    if (path === '/atlas/manifest.json')
      return json({ id: 'com.den.atlas', denCapabilities: ['dataset'] });
    if (path === '/reel/health' || path === '/remux/health') return json({ status: 'ok' });
    return json({ error: 'not_found' }, 404);
  },
}));

const { discoverServices } = await import('./discoverServices');

const CONFIG = 'aGVhcnRoLWNvbmZpZw';
const HEARTH = `http://192.0.2.10:8090/den/${CONFIG}/manifest.json`;
/** A full deployment's tables: routes name the source service, and every service is relayed. */
const ROUTES: Routes = { den: [{ url: 'http://192.0.2.10:8090/den' }] };
const EVERY = ['den', 'atlas', 'reel', 'remux'];

/** What a household's page finds, once every service has answered. */
async function discovered(relays: string[], routes: Routes) {
  edge.relays = new Set(relays);
  const found: Record<string, unknown> = {};
  await new Promise<void>((done) => {
    const settle = (name: string) => (value: unknown) => {
      found[name] = value;
      if (Object.keys(found).length === 4) done();
    };
    discoverServices([HEARTH], routes, {
      scout: settle('source'),
      atlas: settle('catalog'),
      reel: settle('trailers'),
      remux: settle('conversion'),
    });
  });
  return found;
}

const ALL = {
  // Its playback and activity probes find nothing here, so it offers neither.
  source: {
    install: HEARTH.slice(0, -'/manifest.json'.length),
    base: `/den/${CONFIG}`,
    read: `/den/${CONFIG}/read`,
    jobs: `/den/${CONFIG}/jobs`,
  },
  catalog: { install: '/atlas', base: '/atlas' },
  trailers: { install: '/reel', base: '/reel' },
  conversion: '/remux',
};

describe('discoverServices with a service absent', () => {
  it('finds every service a full deployment names', async () => {
    expect(await discovered(EVERY, ROUTES)).toEqual(ALL);
  });

  // Absent is null — nothing to retry — never undefined, which says the server couldn't be reached at all.
  it.each([
    ['source', EVERY.filter((p) => p !== 'den'), {}],
    ['conversion', EVERY.filter((p) => p !== 'remux'), ROUTES],
    ['catalog', EVERY.filter((p) => p !== 'atlas'), ROUTES],
  ] as const)('finds no %s, and every other service as before', async (absent, relays, routes) => {
    expect(await discovered([...relays], routes)).toEqual({ ...ALL, [absent]: null });
  });
});
