import { expect, it } from 'vitest';
import {
  ageOf,
  cancelSource,
  EARLY_ANSWER_HEADER,
  fetchSourceList,
  parseAnswer,
  parseSources,
  prepareSource,
  scoutTicket,
  fetchSources,
} from './titleSources';
const addon = { install: 'http://lan:8080/config', base: '/scout/config' };
const routes = { scout: [{ url: 'http://lan:8080' }] };
const raw = {
  title: 'Film.mkv',
  url: 'http://lan:8080/p/ticket',
  behaviorHints: { filename: 'Film.mkv', bingeGroup: 'season-pack-hash' },
  attributes: { resolution: '2160p', hdr: true, cached: false, sizeBytes: 1000 },
};
it('rewrites current tickets and legacy play URLs only from configured Scout origins', () => {
  expect(scoutTicket(raw.url, addon, routes)).toBe('/scout/p/ticket');
  expect(scoutTicket('http://lan:8080/config/play/token', addon, {})).toBe(
    '/scout/config/play/token',
  );
  expect(scoutTicket('https://untrusted.example/p/ticket', addon, routes)).toBeNull();
  expect(scoutTicket('http://lan:8080/manifest.json', addon, routes)).toBeNull();
});
it('keeps Hearth’s tickets on the combined addon’s own /den routes, never Scout’s or Reel’s', () => {
  const hearth = { install: 'https://d.example/den/cfg', base: '/den/cfg' };
  const table = {
    den: [{ url: 'http://lan:8090/den' }, { url: 'https://d.example/den' }],
    scout: [{ url: 'http://lan:8080' }],
    play: [{ url: 'http://lan:8080' }],
  };
  expect(scoutTicket('https://d.example/den/p/T1', hearth, table)).toBe('/den/p/T1');
  expect(scoutTicket('http://lan:8090/den/p/T1', hearth, table)).toBe('/den/p/T1');
  // Hearth names its tickets under the base its install is on, whatever the table says.
  expect(scoutTicket('https://d.example/den/p/T1', hearth, {})).toBe('/den/p/T1');
  // Sealing off: the install's own config play route.
  expect(scoutTicket('https://d.example/den/cfg/play/tok', hearth, {})).toBe('/den/cfg/play/tok');
  // `/den/play/…` is Reel's; a Scout address is Scout's; anyone else's is nobody's.
  expect(scoutTicket('https://d.example/den/play/tok', hearth, table)).toBeNull();
  expect(scoutTicket('http://lan:8080/p/T1', hearth, table)).toBeNull();
  expect(scoutTicket('https://untrusted.example/den/p/T1', hearth, table)).toBeNull();
  expect(scoutTicket('https://d.example/den/manifest.json', hearth, table)).toBeNull();
  // A Scout install never names a ticket on Hearth's routes.
  expect(scoutTicket('https://d.example/den/p/T1', addon, table)).toBeNull();
});
it('asks and cancels only tickets on Scout’s or Hearth’s own ticket routes', async () => {
  const asked: string[] = [];
  const network = (async (input, init) => {
    asked.push(`${init?.method ?? 'GET'} ${String(input)}`);
    return new Response(null, { status: init?.method === 'DELETE' ? 204 : 302 });
  }) as typeof fetch;
  expect(await prepareSource('/den/p/T1', false, network)).toEqual({ state: 'ready' });
  expect(await prepareSource('/den/cfg/play/tok', true, network, true)).toEqual({
    state: 'ready',
  });
  expect(await cancelSource('/den/p/T1', true, network)).toBe(true);
  for (const refused of ['/den/play/tok', '/den/cfg/wanted', '/den/configure', '/denx/p/T1'])
    expect(await prepareSource(refused, true, network), refused).toEqual({ state: 'failed' });
  expect(await cancelSource('/den/cfg/wanted', false, network)).toBe(false);
  expect(asked).toEqual([
    'GET /den/p/T1?probe=1',
    'GET /den/cfg/play/tok?prefetch=1',
    'DELETE /den/p/T1?op=reannounce',
  ]);
});
it('takes readiness and actions from denSource alone; a stream without it is unknown and grants nothing', () => {
  const neutral = {
    ...raw,
    title: 'Neutral.mkv',
    behaviorHints: {},
    url: 'http://lan:8080/p/neutral',
    denSource: {
      sourceOptionId: 'src_1',
      readiness: 'unavailable',
      actions: ['prepare', 'prepare', 'rent'],
      media: { sizeBytes: 4_000, languages: ['sv'] },
    },
  };
  const sources = parseSources(
    {
      streams: [
        raw,
        raw,
        { ...raw, title: 'Other', behaviorHints: {}, attributes: {} },
        neutral,
        { ...neutral, title: 'Odd.mkv', denSource: { readiness: 'cached', actions: 'play' } },
      ],
    },
    addon,
    routes,
  )!;
  expect(sources).toHaveLength(4);
  // `cached: false` in Scout's attributes is not readiness.
  expect(sources[0]).toMatchObject({
    readiness: 'unknown',
    actions: [],
    size: 1000,
    badges: ['4K', 'HDR'],
    bingeGroup: 'season-pack-hash',
  });
  expect(sources[0]).not.toHaveProperty('cached');
  expect(sources[0]).not.toHaveProperty('attributes');
  expect(sources[1]).toMatchObject({ readiness: 'unknown', actions: [], probed: false });
  // `media` wins over Scout's own attribute for the size and the languages.
  expect(sources[2]).toMatchObject({
    readiness: 'unavailable',
    actions: ['prepare'],
    size: 4_000,
    languages: ['sv'],
  });
  expect(sources[3]).toMatchObject({ readiness: 'unknown', actions: [] });
});
it('reads videoCodec from denSource.media.videoCodec and falls back to legacy attributes.codec', () => {
  const sources = parseSources(
    {
      streams: [
        {
          ...raw,
          title: 'MediaCodec.mkv',
          behaviorHints: { filename: 'MediaCodec.mkv' },
          attributes: { codec: 'h264' },
          denSource: {
            sourceOptionId: 's1',
            contentRef: 'c1',
            readiness: 'ready',
            actions: ['play'],
            media: { videoCodec: 'hevc' },
          },
        },
        {
          ...raw,
          title: 'LegacyCodec.mkv',
          behaviorHints: { filename: 'LegacyCodec.mkv' },
          attributes: { codec: 'hevc' },
        },
      ],
    },
    addon,
    routes,
  )!;
  expect(sources[0]?.videoCodec).toBe('hevc');
  expect(sources[0]).not.toHaveProperty('attributes');
  expect(sources[1]?.videoCodec).toBe('hevc');
  expect(sources[1]).not.toHaveProperty('attributes');
});
it('keeps a denSource that carries availability, known or not, and shows only a known tier', () => {
  const neutral = (name: string, availability: unknown) => ({
    title: `${name}.mkv`,
    url: `http://lan:8080/p/${name}`,
    behaviorHints: { filename: `${name}.mkv` },
    denSource: {
      sourceOptionId: `src_${name}`,
      contentRef: 'content_1',
      readiness: 'unavailable',
      actions: ['prepare'],
      availability,
    },
  });
  const sources = parseSources(
    {
      streams: [
        neutral('fair', 'fair'),
        neutral('future', 'excellent'),
        neutral('odd', { tier: 'strong' }),
      ],
    },
    addon,
    routes,
  )!;
  expect(sources).toHaveLength(3);
  const binding = (name: string) => ({
    sourceOptionId: `src_${name}`,
    contentRef: 'content_1',
    readiness: 'unavailable',
    actions: ['prepare'],
  });
  expect(sources[0]).toMatchObject({
    readiness: 'unavailable',
    actions: ['prepare'],
    availability: 'fair',
    denSource: binding('fair'),
  });
  // An unknown value is no tier, and nothing else about the source changes.
  for (const [index, name] of [
    [1, 'future'],
    [2, 'odd'],
  ] as const) {
    expect(sources[index]).toMatchObject({
      readiness: 'unavailable',
      actions: ['prepare'],
      denSource: binding(name),
    });
    expect(sources[index]).not.toHaveProperty('availability');
  }
});
it('keeps Hearth-localized source presentation and opaque playback bindings', async () => {
  const hearth = { install: 'http://lan:8090/den/config', base: '/den/config' };
  const hearthRoutes = { den: [{ url: 'http://lan:8090/den' }] };
  let asked = '';
  const network = (async (input) => {
    asked = String(input);
    return Response.json({
      streams: [
        {
          ...raw,
          url: 'http://lan:8090/den/p/ticket',
          name: 'Hemmets server',
          description: 'Bäst kvalitet, tillgänglig nu',
          denSource: {
            sourceOptionId: 'source_opaque',
            contentRef: 'content_opaque',
            readiness: 'ready',
            actions: ['play'],
          },
        },
      ],
    });
  }) as typeof fetch;

  const result = await fetchSourceList(
    hearth,
    'tt1',
    hearthRoutes,
    undefined,
    undefined,
    undefined,
    network,
    false,
    false,
    false,
    'sv-SE',
  );
  expect(asked).toBe(
    '/den/config/stream/movie/tt1.json?denInterfaceLocale=sv-SE&denSourcePresentationClient=1',
  );
  expect(result.sources?.[0]).toMatchObject({
    name: 'Hemmets server',
    description: 'Bäst kvalitet, tillgänglig nu',
    denSource: {
      sourceOptionId: 'source_opaque',
      contentRef: 'content_opaque',
      readiness: 'ready',
      actions: ['play'],
    },
  });
});
it('maps only the bounded case-insensitive structured source badge contract', () => {
  const sourceValues = ['remux', 'BLURAY', 'WebDl', 'WEB-dl', 'web', 'HdTv'];
  const sources = parseSources(
    {
      streams: sourceValues.map((source, index) => ({
        title: `Film-${index}.mkv`,
        url: `http://lan:8080/p/source-${index}`,
        attributes: { source },
      })),
    },
    addon,
    routes,
  )!;
  expect(sources.map((source) => source.badges)).toEqual([
    ['REMUX'],
    ['BluRay'],
    ['WEB-DL'],
    ['WEB-DL'],
    ['WEB'],
    ['HDTV'],
  ]);
});
it('rejects rip, unknown, oversized, and malformed structured source badges without parsing filenames', () => {
  const sourceValues: unknown[] = [
    'rip',
    'webrip',
    'dvdrip',
    'junk',
    'unknown',
    'w'.repeat(256),
    ' webdl',
    'web_dl',
    'web.dl',
    null,
    { value: 'webdl' },
  ];
  const sources = parseSources(
    {
      streams: sourceValues.map((source, index) => ({
        title: `Film-${index}.WEB-DL.mkv`,
        url: `http://lan:8080/p/refused-source-${index}`,
        attributes: { source },
      })),
    },
    addon,
    routes,
  )!;
  expect(sources.map(({ filename, badges }) => ({ filename, badges }))).toEqual(
    sourceValues.map((_, index) => ({ filename: `Film-${index}.WEB-DL.mkv`, badges: [] })),
  );
});
const withAttributes = (attributes: Record<string, unknown>) =>
  parseSources(
    { streams: [{ ...raw, attributes: { resolution: '1080p', ...attributes } }] },
    addon,
    routes,
  )![0]!;
it('admits only positive safe-integer sizes, never 0 or NaN', () => {
  for (const bad of ['12', true, 1.5, 0.5, -1, 0, NaN, Infinity, 2 ** 53, 1e300, null, {}, []]) {
    const source = withAttributes({ sizeBytes: bad, hdr: true });
    expect(source.size, String(bad)).toBeUndefined();
    expect(source).toMatchObject({ badges: ['1080p', 'HDR'] });
  }
  expect(withAttributes({ sizeBytes: Number.MAX_SAFE_INTEGER }).size).toBe(Number.MAX_SAFE_INTEGER);
});
it('scopes series sources to the exact requested episode', async () => {
  let path = '';
  const network = (async (input) => {
    path = String(input);
    return Response.json({ streams: [] });
  }) as typeof fetch;
  await fetchSources(addon, 'tt1', routes, 3, 7, undefined, network);
  expect(path).toBe('/scout/config/stream/series/tt1%3A3%3A7.json');
});
it('a fresh ask goes past every cache, then reloads the plain address the browser keeps', async () => {
  const asked: Array<[string, RequestCache | undefined]> = [];
  let finishWarm!: () => void;
  let warmSettled = false;
  const network = (async (input, init) => {
    asked.push([String(input), init?.cache]);
    if (init?.cache === 'reload')
      return new Promise<Response>((resolve) => {
        finishWarm = () => {
          warmSettled = true;
          resolve(Response.json({ streams: [raw] }));
        };
      });
    return Response.json(
      { streams: [raw] },
      { headers: init?.cache === 'no-store' ? { 'x-den-fresh': 'rebuilt' } : {} },
    );
  }) as typeof fetch;
  const got = await fetchSourceList(addon, 'tt1', routes, 3, 7, undefined, network, true);
  expect(got.sources).toHaveLength(1);
  expect(got.fresh).toBe('rebuilt');
  // The cache warm is intentionally outside the foreground latency of the viewer's admitted refresh.
  expect(warmSettled).toBe(false);
  finishWarm();
  await Promise.resolve();
  expect(asked).toEqual([
    ['/scout/config/stream/series/tt1%3A3%3A7.json?fresh=1', 'no-store'],
    ['/scout/config/stream/series/tt1%3A3%3A7.json', 'reload'],
  ]);
  // A plain ask uses the browser's cache as before.
  asked.length = 0;
  await fetchSourceList(addon, 'tt1', routes, 3, 7, undefined, network);
  expect(asked).toEqual([['/scout/config/stream/series/tt1%3A3%3A7.json', undefined]]);
  // With source presentation, Scout is asked for it too, and the warm reloads the address a plain ask uses.
  asked.length = 0;
  const presented = (fresh: boolean) =>
    fetchSourceList(addon, 'tt1', routes, 3, 7, undefined, network, fresh, false, false, 'sv');
  await presented(true);
  finishWarm();
  await presented(false);
  const plain =
    '/scout/config/stream/series/tt1%3A3%3A7.json?denInterfaceLocale=sv&denSourcePresentationClient=1';
  expect(asked).toEqual([
    [plain.replace('?', '?fresh=1&'), 'no-store'],
    [plain, 'reload'],
    [plain, undefined],
  ]);
});
it('keeps refresh admission separate from coverage and skips the plain warm when limited', async () => {
  const asked: string[] = [];
  const network = (async (input) => {
    asked.push(String(input));
    return Response.json(
      {
        streams: [raw],
        den: { answerKind: 'partial', coverage: { sources: [{ outcome: 'timeout' }] } },
      },
      { headers: { 'x-den-fresh': 'limited' } },
    );
  }) as typeof fetch;
  const got = await fetchSourceList(addon, 'tt1', routes, 3, 7, undefined, network, true);
  await Promise.resolve();
  expect(got).toMatchObject({ fresh: 'limited', answer: { kind: 'partial', missing: 1 } });
  expect(asked).toEqual(['/scout/config/stream/series/tt1%3A3%3A7.json?fresh=1']);
});
it('isolates an explicit cinema-recording recovery in the stream-list URL', async () => {
  const asked: string[] = [];
  const network = (async (input) => {
    asked.push(String(input));
    return Response.json({ streams: [raw] });
  }) as typeof fetch;
  await fetchSourceList(
    addon,
    'tt1',
    routes,
    undefined,
    undefined,
    undefined,
    network,
    false,
    false,
    true,
  );
  expect(asked).toEqual(['/scout/config/stream/movie/tt1.json?allowCinema=1']);
});
it('reads what scout says about its list, and nothing from an older scout or a malformed one', () => {
  const den = (extra: object) => ({
    streams: [],
    den: { v: 1, generatedAt: '2026-09-22T12:00:00Z', coverage: { sources: [] }, ...extra },
  });
  expect(parseAnswer({ streams: [] })).toBeUndefined();
  expect(parseAnswer(den({ answerKind: 'maybe' }))).toBeUndefined();
  expect(parseAnswer({ streams: [], den: 'live' })).toBeUndefined();
  expect(parseAnswer(den({ answerKind: 'empty' }))).toEqual({ kind: 'empty', missing: 0 });
  // Only a source that could have been asked and did not answer counts as missing.
  expect(
    parseAnswer(
      den({
        answerKind: 'unknown',
        coverage: {
          sources: [
            { id: 'torrentio', outcome: 'answered' },
            { id: 'comet', outcome: 'timeout' },
            { id: 'mediafusion', outcome: 'skipped_misconfigured' },
            { id: 'torz', outcome: 'quarantined' },
            { id: 'own', outcome: 'unreachable' },
          ],
        },
      }),
    ),
  ).toMatchObject({ kind: 'unknown', missing: 2 });
  // A held list is an outage only when scout says so; a list merely past its freshness is not.
  expect(parseAnswer(den({ answerKind: 'stale', degraded: 'stale_list' }))?.outage).toEqual({
    builtAt: Date.parse('2026-09-22T12:00:00Z'),
  });
  expect(parseAnswer(den({ answerKind: 'stale' }))?.outage).toBeUndefined();
  // A late source is still answering: not missing, so no failure note, but counted, and the list is partial.
  expect(
    parseAnswer(
      den({
        answerKind: 'partial',
        coverage: {
          sources: [
            { id: 'torrentio', outcome: 'answered' },
            { id: 'mediafusion', outcome: 'late' },
          ],
        },
      }),
    ),
  ).toMatchObject({ kind: 'partial', missing: 0, late: 1 });
  expect(parseAnswer(den({ answerKind: 'live' }))).not.toHaveProperty('late');
});
it('only an early ask carries the header', async () => {
  const sent: Array<string | null> = [];
  const network = (async (_input, init) => {
    sent.push(new Headers(init?.headers).get(EARLY_ANSWER_HEADER));
    return Response.json({ streams: [raw] });
  }) as typeof fetch;
  await fetchSourceList(addon, 'tt1', routes, 3, 7, undefined, network);
  await fetchSourceList(addon, 'tt1', routes, 3, 7, undefined, network, false, true);
  expect(sent).toEqual([null, '1']);
});
it('hands the list and scout’s account of it back together', async () => {
  const network = (async () =>
    Response.json(
      {
        streams: [raw],
        den: {
          answerKind: 'partial',
          degraded: 'stale_list',
          generatedAt: '2026-09-22T12:00:00Z',
          coverage: { sources: [{ outcome: 'late' }] },
        },
      },
      { headers: { 'x-den-degraded': 'indexers', 'retry-after': '30' } },
    )) as typeof fetch;
  const got = await fetchSourceList(addon, 'tt1', routes, undefined, undefined, undefined, network);
  expect(got.sources).toHaveLength(1);
  expect(got.answer?.kind).toBe('partial');
  expect(got).toMatchObject({
    retryAfterMs: 30_000,
    reply: {
      reply: 'answered',
      streams: 1,
      degraded: 'indexers',
      answer: {
        kind: 'partial',
        missing: 0,
        late: 1,
        outage_built_at: Date.parse('2026-09-22T12:00:00Z'),
      },
    },
  });
  const down = (async () => new Response('', { status: 502 })) as typeof fetch;
  expect(
    await fetchSourceList(addon, 'tt1', routes, undefined, undefined, undefined, down),
  ).toEqual({ sources: null, reply: { reply: 'errored' } });
});

it('classifies an owned abort as timed out and does not expose response details', async () => {
  const controller = new AbortController();
  const network = (async (_input, init) => {
    controller.abort();
    if (init?.signal?.aborted) throw new DOMException('stopped', 'AbortError');
    return Response.json({ streams: [] });
  }) as typeof fetch;
  await expect(
    fetchSourceList(addon, 'tt1', routes, undefined, undefined, controller.signal, network),
  ).resolves.toEqual({ sources: null, reply: { reply: 'timed_out' } });
});
it('says how long ago a held list was built', () => {
  const now = Date.parse('2026-09-22T12:00:00Z');
  expect(ageOf(now - 20_000, now)).toBe('1 min');
  expect(ageOf(now - 5 * 60_000, now)).toBe('5 min');
  expect(ageOf(now - 3 * 3_600_000, now)).toBe('3 h');
  expect(ageOf(now - 3 * 86_400_000, now)).toBe('3 days');
});
it('queues once, probes without adding again, and never follows media redirects', async () => {
  const asked: { path: string; redirect?: string }[] = [];
  const network = (async (input, init) => {
    asked.push({ path: String(input), redirect: init?.redirect });
    return new Response(null, {
      status: 302,
      headers: { location: 'https://media.example/movie.mkv' },
    });
  }) as typeof fetch;
  expect(await prepareSource('/scout/p/ticket', true, network)).toEqual({ state: 'ready' });
  expect(await prepareSource('/scout/p/ticket', false, network)).toEqual({ state: 'ready' });
  expect(asked).toEqual([
    { path: '/scout/p/ticket', redirect: 'manual' },
    { path: '/scout/p/ticket?probe=1', redirect: 'manual' },
  ]);
  expect(await prepareSource('https://untrusted.example/', true, network)).toEqual({
    state: 'failed',
  });
});
it('does not mistake pending, absent or failed downloads for ready files', async () => {
  const response = (status: number, body: object) =>
    (async () => Response.json(body, { status })) as typeof fetch;
  expect(await prepareSource('/scout/p/ticket', false, response(202, { progress: 0.35 }))).toEqual({
    state: 'preparing',
    progress: 0.35,
  });
  expect(
    (await prepareSource('/scout/p/ticket', false, response(404, { error: 'not_queued' }))).state,
  ).toBe('not-queued');
  // A 503 is the debrid refusing, a fact about the account; anything else unexpected says nothing.
  expect(
    await prepareSource('/scout/p/ticket', false, response(503, { service: 'torbox' })),
  ).toEqual({ state: 'refused', service: 'torbox' });
  expect((await prepareSource('/scout/p/ticket', false, response(500, {}))).state).toBe('unknown');
});
it('reads everything scout says about a fetch, as the TV does', async () => {
  const response = (status: number, body: object, headers: Record<string, string> = {}) =>
    (async () => Response.json(body, { status, headers })) as typeof fetch;
  expect(
    await prepareSource(
      '/scout/p/ticket',
      false,
      response(202, {
        progress: 0.12,
        etaSeconds: 300,
        bytesPerSecond: 500_000,
        state: 'stalled',
        seeds: 0,
        peers: 2,
        service: 'torbox',
      }),
    ),
  ).toEqual({
    state: 'preparing',
    progress: 0.12,
    etaSeconds: 300,
    bytesPerSecond: 500_000,
    fetch: { state: 'stalled', seeds: 0, peers: 2, service: 'torbox' },
  });
  // An older scout's 202 carries none of the debrid's account.
  expect((await prepareSource('/scout/p/t', false, response(202, { progress: 0.5 }))).fetch).toBe(
    undefined,
  );
  // Parked behind the debrid's own slot limit — no torrent yet, so no swarm to report — must still read
  // as `fetch.state: 'queued'`, which is what turns into "Queued at TorBox" (downloadStatus.headline).
  expect(
    await prepareSource(
      '/scout/p/ticket',
      false,
      response(202, { progress: 0, state: 'queued', service: 'torbox' }),
    ),
  ).toEqual({
    state: 'preparing',
    progress: 0,
    fetch: { state: 'queued', service: 'torbox' },
  });
  expect(
    (await prepareSource('/scout/p/t', false, response(410, { error: 'ticket_expired' }))).state,
  ).toBe('expired');
  const held = await prepareSource(
    '/scout/p/t',
    true,
    response(503, { error: 'reserved_for_play' }, { 'retry-after': '600' }),
    true,
  );
  expect(held.state).toBe('paused');
  expect(held.until! - Date.now()).toBeGreaterThan(590_000);
});
it('asks to add as a prefetch, which scout holds back for Play', async () => {
  const asked: string[] = [];
  const network = (async (input) => {
    asked.push(String(input));
    return new Response(null, { status: 302 });
  }) as typeof fetch;
  await prepareSource('/scout/p/ticket', true, network, true);
  expect(asked).toEqual(['/scout/p/ticket?prefetch=1']);
});
