import { describe, expect, it } from 'vitest';
import { fetchRoutes, fetchRoutesForDiscovery, within } from './routes';

describe('fetchRoutes', () => {
  it('reads den-edge’s table, and is empty when it has none', async () => {
    const answer =
      (body: string, status = 200): typeof fetch =>
      async () =>
        new Response(body, { status });
    const table =
      '{"v":1,"addons":{"scout":[{"url":"https://box.example:8443/scout"},{"url":"https://scout.den.example","access":true},3]}}';
    expect(await fetchRoutes(answer(table))).toEqual({
      scout: [
        { url: 'https://box.example:8443/scout', access: false },
        { url: 'https://scout.den.example', access: true },
      ],
    });
    expect(await fetchRoutes(answer('<!doctype html>'))).toEqual({});
    expect(await fetchRoutes(answer('{}', 404))).toEqual({});
    expect(await fetchRoutesForDiscovery(answer('{"addons":{}}'))).toEqual({});
    expect(await fetchRoutesForDiscovery(answer('{}'))).toEqual({});
    expect(await fetchRoutesForDiscovery(answer('<!doctype html>'))).toBeNull();
    expect(await fetchRoutesForDiscovery(answer('{}', 503))).toBeNull();
  });
});

describe('within', () => {
  it('is the rest of a URL past the entry it is on', () => {
    const entries = [
      { url: 'http://192.168.1.10:8080' },
      { url: 'https://box.example:8443/scout' },
    ];
    expect(within('http://192.168.1.10:8080/cfg', entries)).toBe('/cfg');
    expect(within('https://box.example:8443/scout/cfg', entries)).toBe('/cfg');
    expect(
      within('https://box.example:8443/scoutx/cfg', entries),
      'a whole path segment',
    ).toBeNull();
    expect(within('https://elsewhere.example/cfg', entries)).toBeNull();
    expect(within('https://elsewhere.example/cfg')).toBeNull();
  });
});
