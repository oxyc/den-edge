import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  forgetGrant,
  forgetLibraryCredential,
  holdLibraryRelayMembership,
  householdAssistantFetch,
  onGrantEnded,
  relayFetch,
  rememberGrant,
  RelaySession,
  useLibraryCredential,
  useLibraryRelayMembership,
} from './relayFetch';

const KEYS = { id: 'abc123', member: 'def456' };
const HEADER = 'x-den-library-member';
const GRANT = 'x-den-grant';
const GID = 'a1b2c3d4';
const HERE = 'https://den.example/movie/157336';

type FetchSpy = ReturnType<typeof stub>;

/** The headers the last call actually carried, as a plain object. */
function sent(spy: FetchSpy): Record<string, string> {
  return Object.fromEntries(new Headers(spy.mock.calls.at(-1)?.[1]?.headers).entries());
}

function stub() {
  const spy = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('{}'));
  vi.stubGlobal('fetch', spy);
  return spy;
}

beforeEach(() => vi.stubGlobal('location', { href: HERE, origin: new URL(HERE).origin }));

afterEach(() => {
  forgetLibraryCredential();
  vi.unstubAllGlobals();
});

test('claims membership on the relayed addon and household API paths', async () => {
  const spy = stub();
  useLibraryCredential(KEYS);
  for (const path of [
    '/scout/abc/manifest.json',
    '/den/abc/playback',
    '/atlas/recommend',
    '/reel/meta/movie/x.json',
    '/tmdb/3/movie/550',
    '/remux/health',
    '/remux/session',
    '/remux/releases',
    `/remux/s/${'a'.repeat(22)}/${'b'.repeat(22)}/subtitle-resync`,
    `/remux/s/${'a'.repeat(22)}/${'b'.repeat(22)}/sub2.aligned.vtt`,
    '/grant/den-configure',
  ]) {
    await relayFetch(path);
    expect(sent(spy)[HEADER]).toBe('abc123:def456');
  }
});

test('takes the bounded membership capability returned by LibraryService', async () => {
  const spy = stub();
  const dispose = useLibraryRelayMembership({ libraryId: 'abc123', memberToken: 'def456' });
  await relayFetch('/atlas/recommend');
  expect(sent(spy)[HEADER]).toBe('abc123:def456');
  dispose();
  await relayFetch('/atlas/recommend');
  expect(sent(spy)[HEADER]).toBeUndefined();
});

test('holds authority-less page relay traffic until its opening library installs membership', async () => {
  const spy = stub();
  let opened!: () => void;
  const opening = new Promise<void>((resolve) => (opened = resolve));
  const release = holdLibraryRelayMembership(opening);
  const pending = relayFetch('/oauth/connections');
  await Promise.resolve();
  expect(spy).not.toHaveBeenCalled();

  useLibraryCredential(KEYS);
  opened();
  await pending;
  expect(sent(spy)[HEADER]).toBe('abc123:def456');
  expect(sent(spy)[GRANT]).toBeUndefined();
  release();
});

test('a request held behind replacement opening keeps its originating membership', async () => {
  const spy = stub();
  useLibraryCredential({ id: 'old', member: 'member-a' });
  let opened!: () => void;
  const opening = new Promise<void>((resolve) => (opened = resolve));
  const release = holdLibraryRelayMembership(opening);
  const pending = relayFetch('/playback/receipts/ack', {
    method: 'POST',
    body: JSON.stringify({ upTo: 8 }),
  });
  await Promise.resolve();
  expect(spy).not.toHaveBeenCalled();

  useLibraryCredential({ id: 'new', member: 'member-b' });
  opened();
  await pending;
  expect(sent(spy)[HEADER]).toBe('old:member-a');
  release();
});

test.each([
  { from: 'member', to: 'guest', header: 'member-a:token-a', grant: undefined },
  { from: 'guest', to: 'member', header: undefined, grant: `${GID}:secret-a` },
  { from: 'guest', to: 'guest', header: undefined, grant: `${GID}:secret-a` },
  { from: 'member', to: 'member', header: 'member-a:token-a', grant: undefined },
] as const)(
  'keeps a blocked remux body paired with its $from authority across $from→$to replacement',
  async ({ from, to, header, grant }) => {
    const spy = stub();
    const other = 'bbbbbbbb';
    if (from === 'member') useLibraryCredential({ id: 'member-a', member: 'token-a' });
    else rememberGrant(GID, 'secret-a');
    const scout =
      from === 'member' ? 'https://den.example/scout/sealed' : `https://den.example/scout/~${GID}`;
    const body = JSON.stringify({ imdb: 'tt42', scout });
    let opened!: () => void;
    const release = holdLibraryRelayMembership(new Promise<void>((resolve) => (opened = resolve)));
    const pending = relayFetch('/remux/session', { method: 'POST', body });
    await Promise.resolve();
    expect(spy).not.toHaveBeenCalled();

    forgetLibraryCredential();
    forgetGrant(GID);
    if (to === 'member') useLibraryCredential({ id: 'member-b', member: 'token-b' });
    else rememberGrant(other, 'secret-b');
    opened();
    await pending;

    const call = spy.mock.calls.at(-1)!;
    expect(call[1]?.body).toBe(body);
    expect(sent(spy)[HEADER]).toBe(header);
    expect(sent(spy)[GRANT]).toBe(grant);
    release();
    forgetGrant(other);
  },
);

const implicitAuthorityRoutes = [
  { route: 'remux health', path: '/remux/health', init: undefined },
  {
    route: 'OAuth approval',
    path: `/oauth/request/${'a'.repeat(32)}/approve`,
    init: {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ write: { grant: 'connection', key: 'seed' } }),
    },
  },
] as const;

const authorityReplacements = [
  { from: 'guest', to: 'guest', header: undefined, grant: `${GID}:secret-a` },
  { from: 'guest', to: 'member', header: undefined, grant: `${GID}:secret-a` },
  { from: 'member', to: 'guest', header: 'member-a:token-a', grant: undefined },
  { from: 'member', to: 'member', header: 'member-a:token-a', grant: undefined },
] as const;

test.each(
  implicitAuthorityRoutes.flatMap((request) =>
    authorityReplacements.map((replacement) => ({ ...request, ...replacement })),
  ),
)(
  'keeps a blocked implicit-gid $route paired with its $from proof across $from→$to replacement',
  async ({ path, init, from, to, header, grant }) => {
    const spy = stub();
    if (from === 'member') useLibraryCredential({ id: 'member-a', member: 'token-a' });
    else rememberGrant(GID, 'secret-a');
    let opened!: () => void;
    const release = holdLibraryRelayMembership(new Promise<void>((resolve) => (opened = resolve)));
    const pending = relayFetch(path, init);
    await Promise.resolve();
    expect(spy).not.toHaveBeenCalled();

    forgetLibraryCredential();
    forgetGrant(GID);
    if (to === 'member') useLibraryCredential({ id: 'member-b', member: 'token-b' });
    else rememberGrant(GID, 'secret-b');
    opened();
    await pending;

    expect(spy.mock.calls.at(-1)?.[1]?.body).toBe(init?.body);
    expect(sent(spy)[HEADER]).toBe(header);
    expect(sent(spy)[GRANT]).toBe(grant);
    release();
  },
);

test.each(
  implicitAuthorityRoutes.flatMap((request) =>
    (['guest', 'member'] as const).map((to) => ({ ...request, to })),
  ),
)(
  'lets a genuinely authority-less blocked $route take the first $to proof',
  async ({ path, init, to }) => {
    const spy = stub();
    let opened!: () => void;
    const release = holdLibraryRelayMembership(new Promise<void>((resolve) => (opened = resolve)));
    const pending = relayFetch(path, init);
    await Promise.resolve();
    expect(spy).not.toHaveBeenCalled();

    if (to === 'member') useLibraryCredential({ id: 'member-b', member: 'token-b' });
    else rememberGrant(GID, 'secret-b');
    opened();
    await pending;

    expect(spy.mock.calls.at(-1)?.[1]?.body).toBe(init?.body);
    expect(sent(spy)[HEADER]).toBe(to === 'member' ? 'member-b:token-b' : undefined);
    expect(sent(spy)[GRANT]).toBe(to === 'guest' ? `${GID}:secret-b` : undefined);
    release();
  },
);

test.each(['guest', 'member'] as const)(
  'keeps split-household OAuth approval on its captured membership while page authority becomes $to',
  async (to) => {
    const spy = stub();
    const householdFetch = householdAssistantFetch({
      libraryId: 'household-a',
      memberToken: 'token-a',
    });
    if (to === 'member') useLibraryCredential({ id: 'profile-b', member: 'token-b' });
    else rememberGrant(GID, 'secret-b');
    await householdFetch(`/oauth/request/${'a'.repeat(32)}/approve`, {
      method: 'POST',
      headers: { [GRANT]: 'smuggled' },
    });
    expect(sent(spy)[HEADER]).toBe('household-a:token-a');
    expect(sent(spy)[GRANT]).toBeUndefined();
  },
);

test('an old model cannot clear the membership installed by its replacement', async () => {
  const spy = stub();
  const disposeOld = useLibraryRelayMembership({ libraryId: 'old', memberToken: 'member' });
  const disposeCurrent = useLibraryRelayMembership({ libraryId: 'current', memberToken: 'member' });
  disposeOld();
  await relayFetch('/atlas/recommend');
  expect(sent(spy)[HEADER]).toBe('current:member');
  disposeCurrent();
});

test('claims nothing anywhere else, on this origin or another', async () => {
  const spy = stub();
  useLibraryCredential(KEYS);
  for (const url of [
    // Another origin borrowing a relayed path is the case this allow-list exists for: the token opens
    // the library to whoever holds it, so a matching path is not enough to be given one.
    'https://elsewhere.example/scout/stream/movie/tt1.json',
    'https://flux-002.wnam.tb-cdn.io/opaque/index.m3u8',
    'https://api.themoviedb.org/3/movie/157336',
    // Ours, but not relayed: remux and the library log take their own credentials, not this one.
    '/remux/hls/x.m3u8',
    '/lib/abc/log',
    '/scoutish/nope',
  ]) {
    await relayFetch(url);
    expect(sent(spy)[HEADER]).toBeUndefined();
  }
});

test('claims nothing when there is no page to judge the origin against', async () => {
  const spy = stub();
  vi.stubGlobal('location', undefined);
  useLibraryCredential(KEYS);
  await relayFetch('/atlas/recommend');
  expect(sent(spy)[HEADER]).toBeUndefined();
});

test('is plain fetch with no library open, and again once one is forgotten', async () => {
  const spy = stub();
  await relayFetch('/atlas/recommend');
  expect(sent(spy)[HEADER]).toBeUndefined();
  useLibraryCredential(KEYS);
  forgetLibraryCredential();
  await relayFetch('/atlas/recommend');
  expect(sent(spy)[HEADER]).toBeUndefined();
});

test('keeps the caller’s own headers and init', async () => {
  const spy = stub();
  useLibraryCredential(KEYS);
  await relayFetch('/atlas/recommend', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
  });
  expect(sent(spy)['content-type']).toBe('application/json');
  expect(sent(spy)[HEADER]).toBe('abc123:def456');
  expect(spy.mock.calls.at(-1)?.[1]?.method).toBe('POST');
});

afterEach(() => {
  forgetGrant(GID);
  onGrantEnded(null);
});

test('a shared addon’s ~gid base carries the grant and never the library’s claim', async () => {
  const spy = stub();
  useLibraryCredential(KEYS);
  rememberGrant(GID, 'sekrit');
  for (const path of [
    `/scout/~${GID}/manifest.json`,
    `/den/~${GID}/playback`,
    `/atlas/~${GID}/recommend`,
    `/reel/~${GID}/meta/movie/x.json`,
    `/subtitles/~${GID}/x`,
  ]) {
    await relayFetch(path, { headers: { [HEADER]: 'smuggled', a: 'b' } });
    expect(sent(spy)[GRANT], path).toBe(`${GID}:sekrit`);
    expect(sent(spy)[HEADER], path).toBeUndefined();
    expect(sent(spy).a).toBe('b');
  }
});

test('the grant is not attached to another origin or another path', async () => {
  const spy = stub();
  rememberGrant(GID, 'sekrit');
  for (const url of [
    `https://elsewhere.example/scout/~${GID}/manifest.json`,
    `/remux/s/abc/~${GID}`,
    `/tmdb/~${GID}/3/movie/1`,
  ]) {
    await relayFetch(url);
    expect(sent(spy)[GRANT], url).toBeUndefined();
  }
});

test('a ~gid call for a grant it holds no secret for is refused here, once out loud, and never sent', async () => {
  const spy = stub();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  rememberGrant(GID, 'sekrit');
  for (let i = 0; i < 2; i++)
    await expect(relayFetch('/atlas/~ffffffff/recommend/home.json')).rejects.toThrow(
      'no secret held for grant ffffffff',
    );
  expect(spy).not.toHaveBeenCalled();
  expect(warn).toHaveBeenCalledTimes(1);
  expect(String(warn.mock.calls[0]?.[0])).toContain('ffffffff');
  expect(String(warn.mock.calls[0]?.[0])).not.toContain('sekrit');
  warn.mockRestore();
});

test('a session naming a shared install goes to the relay under the grant, not the membership', async () => {
  const spy = stub();
  useLibraryCredential(KEYS);
  rememberGrant(GID, 'sekrit');
  const body = JSON.stringify({
    imdb: 'tt1',
    scout: `https://den.example/scout/~${GID}`,
    subtitles: `https://den.example/subtitles/~${GID}`,
  });
  for (const path of ['/remux/session', '/remux/releases']) {
    await relayFetch(path, { method: 'POST', body });
    expect(sent(spy)[GRANT], path).toBe(`${GID}:sekrit`);
    expect(sent(spy)[HEADER], path).toBeUndefined();
  }
});

test('a remux body naming an unheld grant never falls back to another held grant', async () => {
  const spy = stub();
  rememberGrant(GID, 'sekrit');
  const body = JSON.stringify({ scout: 'https://den.example/den/~ffffffff' });
  for (const path of ['/remux/releases', '/remux/session'])
    await expect(relayFetch(path, { method: 'POST', body })).rejects.toThrow(
      'no secret held for grant ffffffff',
    );
  expect(spy).not.toHaveBeenCalled();
});

test('keeps remux header and body gids equal for releases, session, and its 428 retry', async () => {
  const other = 'bbbbbbbb';
  rememberGrant(GID, 'first');
  rememberGrant(other, 'second');
  const calls: Array<{ header: string | null; body: { scout: string; ipv4Hint?: string } }> = [];
  let sessions = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        header: new Headers(init?.headers).get(GRANT),
        body: JSON.parse(String(init?.body)),
      });
      const session = new URL(String(input), HERE).pathname === '/remux/session';
      const wantsHint = session && sessions++ === 0;
      return new Response(
        JSON.stringify(wantsHint ? { error: 'ipv4_hint_wanted' } : { releases: [] }),
        { status: wantsHint ? 428 : 200 },
      );
    }),
  );
  const base = { scout: `https://den.example/den/~${other}`, imdb: 'tt42' };
  await relayFetch('/remux/releases', { method: 'POST', body: JSON.stringify(base) });
  await relayFetch('/remux/releases', {
    method: 'POST',
    body: JSON.stringify({ ...base, season: 2, episode: 3 }),
  });
  await relayFetch('/remux/session', { method: 'POST', body: JSON.stringify(base) });
  await relayFetch('/remux/session', {
    method: 'POST',
    body: JSON.stringify({ ...base, ipv4Hint: '198.51.100.7' }),
  });
  expect(calls).toHaveLength(4);
  for (const call of calls) {
    const bodyGid = /~([0-9a-f]{8})$/.exec(call.body.scout)?.[1];
    expect(call.header?.split(':')[0]).toBe(bodyGid);
    expect(call.header).toBe(`${other}:second`);
  }
  expect(calls[3]!.body.ipv4Hint).toBe('198.51.100.7');
  forgetGrant(other);
});

test('a member who is also a guest plays their own library as a member', async () => {
  const spy = stub();
  useLibraryCredential(KEYS);
  rememberGrant(GID, 'sekrit');
  await relayFetch('/remux/session', {
    method: 'POST',
    body: JSON.stringify({ imdb: 'tt1', scout: 'http://192.168.1.2:8080/sealed' }),
  });
  expect(sent(spy)[HEADER]).toBe('abc123:def456');
  expect(sent(spy)[GRANT]).toBeUndefined();
  await relayFetch('/remux/health');
  expect(sent(spy)[HEADER]).toBe('abc123:def456');
  expect(sent(spy)[GRANT]).toBeUndefined();
});

test('a guest with no library of their own probes the relay under their grant', async () => {
  const spy = stub();
  rememberGrant(GID, 'sekrit');
  await relayFetch('/remux/health');
  expect(sent(spy)[GRANT]).toBe(`${GID}:sekrit`);
  await relayFetch('/scout/sealed/manifest.json');
  expect(sent(spy)[GRANT]).toBeUndefined();
});

test('a guest proves its grant for kept content warnings, and a member its membership', async () => {
  const spy = stub();
  rememberGrant(GID, 'sekrit');
  await relayFetch('/warnings/imdb/tt0050798');
  expect(sent(spy)[GRANT]).toBe(`${GID}:sekrit`);
  await relayFetch('/warnings/check');
  expect(sent(spy)[GRANT]).toBeUndefined();
  useLibraryCredential(KEYS);
  await relayFetch('/warnings/imdb/tt0050798');
  expect(sent(spy)[HEADER]).toBe('abc123:def456');
  expect(sent(spy)[GRANT]).toBeUndefined();
});

test('a grant_expired answer is passed on, and only that one', async () => {
  const ended = vi.fn();
  onGrantEnded(ended);
  rememberGrant(GID, 'sekrit');
  const answer = (status: number, body: unknown) =>
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify(body), { status })),
    );
  answer(410, { error: 'gone' });
  await relayFetch(`/scout/~${GID}/manifest.json`);
  expect(ended).not.toHaveBeenCalled();
  answer(410, { error: 'grant_expired', expiredAt: 1 });
  const res = await relayFetch(`/scout/~${GID}/manifest.json`);
  expect(ended).toHaveBeenCalledWith(GID);
  // The caller still reads the body it was sent.
  expect(await res.json()).toEqual({ error: 'grant_expired', expiredAt: 1 });
});

test('takes a Request’s own url and headers', async () => {
  const spy = stub();
  useLibraryCredential(KEYS);
  await relayFetch(
    new Request(`${new URL(HERE).origin}/scout/x/manifest.json`, { headers: { a: 'b' } }),
  );
  expect(sent(spy)[HEADER]).toBe('abc123:def456');
  expect(sent(spy).a).toBe('b');
});

test('isolates identical grant ids and memberships between SharedWorker clients', async () => {
  const spy = stub();
  const first = new RelaySession();
  const second = new RelaySession();
  first.membership({ libraryId: 'first', memberToken: 'member-a' });
  second.membership({ libraryId: 'second', memberToken: 'member-b' });
  first.configureGrants([{ gid: GID, secret: 'secret-a' }]);
  second.configureGrants([{ gid: GID, secret: 'secret-b' }]);

  await first.fetch(`/scout/~${GID}/manifest.json`);
  expect(sent(spy)[GRANT]).toBe(`${GID}:secret-a`);
  await second.fetch(`/scout/~${GID}/manifest.json`);
  expect(sent(spy)[GRANT]).toBe(`${GID}:secret-b`);
  await first.fetch('/atlas/recommend');
  expect(sent(spy)[HEADER]).toBe('first:member-a');
  await second.fetch('/atlas/recommend');
  expect(sent(spy)[HEADER]).toBe('second:member-b');
});

test('RelaySession honors the scout named in remux bodies and verifies grant expiry', async () => {
  const session = new RelaySession();
  const other = 'deadbeef';
  session.configureGrants([
    { gid: GID, secret: 'first' },
    { gid: other, secret: 'named' },
  ]);
  const ended = vi.fn();
  session.onGrantEnded(ended);
  const spy = vi.fn(
    async () => new Response(JSON.stringify({ error: 'grant_expired' }), { status: 410 }),
  );
  vi.stubGlobal('fetch', spy);

  await session.fetch('/remux/session', {
    method: 'POST',
    body: JSON.stringify({ scout: `https://den.example/scout/~${other}` }),
  });
  expect(sent(spy)[GRANT]).toBe(`${other}:named`);
  expect(ended).toHaveBeenCalledWith(other);
});

test('RelaySession refuses an explicitly named unheld grant instead of signing as another', async () => {
  const session = new RelaySession();
  session.configureGrants([{ gid: GID, secret: 'first' }]);
  const spy = stub();
  const body = JSON.stringify({ scout: 'https://den.example/scout/~ffffffff' });
  for (const path of ['/remux/releases', '/remux/session'])
    await expect(session.fetch(path, { method: 'POST', body })).rejects.toThrow(
      'no secret held for grant ffffffff',
    );
  expect(spy).not.toHaveBeenCalled();
});
