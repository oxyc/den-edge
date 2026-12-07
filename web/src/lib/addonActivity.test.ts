import { describe, expect, it, vi } from 'vitest';
import {
  ACTIVITY_MAX_AGE_MS,
  ACTIVITY_MAX_EVENTS,
  ACTIVITY_PLAYING_INTERVAL_MS,
  ACTIVITY_RETRY_DELAYS_MS,
  ADDON_ACTIVITY_CLIENT_VERSION,
  ADDON_ACTIVITY_LIBRARY_WIRE,
  ADDON_ACTIVITY_VERSION,
  ActivityUpdateRequiredError,
  AddonActivityService,
  AddonPlaybackActivitySession,
  HearthActivityClient,
  addonActivityTarget,
  declaredActivityScopes,
  isPersistentActivityProfile,
  projectionRole,
  supportsActivity,
  tmdbActivityTarget,
  type ActivityEvent,
  type ActivityTransport,
  type AddonActivityConsent,
  type UploadOutcome,
} from './addonActivity';
import type { ProjectionContext, ReadAddon } from './addonContent';
import {
  legacyProfileIdentity,
  persistentProfileIdentity,
  visitorProfileIdentity,
} from './profileIdentity';

const ADDON_A = 'addon:11111111111111111111111111111111';
const ADDON_B = 'addon:22222222222222222222222222222222';

function makeStorage() {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
  };
}

function makeAddon(
  authority: string,
  resources: Array<{ name: string; types?: string[]; idPrefixes?: string[] }>,
): ReadAddon {
  return {
    authority,
    manifestId: `test.${authority.slice(-4)}`,
    manifestVersion: '1.0.0',
    name: `Addon ${authority.slice(-4)}`,
    catalogs: [],
    resources: resources.map((resource) => ({
      name: resource.name,
      types: resource.types ?? ['movie', 'series'],
      idPrefixes: resource.idPrefixes ?? [],
      support: 'tested',
    })),
  };
}

const ownerContext: ProjectionContext = {
  interfaceLocale: 'en-US',
  profileId: 'owner',
  role: 'owner',
  contentPolicy: { maximumAge: null, unknownRatings: 'allow', revision: 'unrestricted' },
  kidApprovals: [],
};

describe('activity-events-v1 contract constants & profile helpers', () => {
  it('matches spec bounds and cutover versions', () => {
    expect(ADDON_ACTIVITY_VERSION).toBe(1);
    expect(ADDON_ACTIVITY_CLIENT_VERSION).toBe(412);
    expect(ADDON_ACTIVITY_LIBRARY_WIRE).toBe(6);
    expect(ACTIVITY_MAX_EVENTS).toBe(256);
    expect(ACTIVITY_MAX_AGE_MS).toBe(86_400_000);
    expect([...ACTIVITY_RETRY_DELAYS_MS]).toEqual([
      0, 60_000, 300_000, 1_800_000, 7_200_000, 43_200_000,
    ]);
  });

  it('classifies persistent profiles vs visitor/public correctly', () => {
    const visitor = visitorProfileIdentity('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    const pub = legacyProfileIdentity(null, false);
    const owner = legacyProfileIdentity('lib-key', false);
    const kid = persistentProfileIdentity('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'kid-key');

    expect(isPersistentActivityProfile(visitor)).toBe(false);
    expect(isPersistentActivityProfile(pub)).toBe(false);
    expect(isPersistentActivityProfile(owner)).toBe(true);
    expect(isPersistentActivityProfile(kid)).toBe(true);

    expect(projectionRole(visitor, false)).toBe('visitor');
    expect(projectionRole(pub, false)).toBe('visitor');
    expect(projectionRole(owner, false)).toBe('owner');
    expect(projectionRole(kid, true)).toBe('kid');
  });
});

describe('HearthActivityClient wire format', () => {
  it('sends required headers and projectionContext+request envelope', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init: init ?? {} });
      return new Response(JSON.stringify({ v: 1, profileId: 'owner', settings: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const client = new HearthActivityClient('/den/cfg/activity', () => ownerContext, fetchImpl);
    await client.listSettings('owner');

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('/den/cfg/activity/settings');
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers['x-den-addon-activity']).toBe('1');
    expect(headers['x-den-client']).toBe('web');
    expect(headers['x-den-client-version']).toBe('412');
    expect(headers['x-den-library-wire']).toBe('6');
    expect(headers['x-den-interface-locale']).toBe('en-US');

    const body = JSON.parse(String(calls[0]!.init.body));
    expect(body).toEqual({
      projectionContext: ownerContext,
      request: { profileId: 'owner' },
    });
  });

  it('throws ActivityUpdateRequiredError on 426 and maps upload outcomes cleanly', async () => {
    const sampleEvent: ActivityEvent = {
      v: 1,
      eventId: 'ev-1',
      profileId: 'owner',
      addon: ADDON_A,
      kind: 'save',
      occurredAt: 2_000,
      content: { namespace: ADDON_A, type: 'series', id: 'stock:shared' },
      locator: { type: 'series', contentId: 'stock:shared' },
      consentGeneration: 1,
      policyAllowed: true,
    };

    const makeClient = (status: number, json: unknown) =>
      new HearthActivityClient(
        '/den/cfg/activity',
        () => ownerContext,
        async () =>
          new Response(JSON.stringify(json), {
            status,
            headers: { 'content-type': 'application/json' },
          }),
      );

    await expect(
      makeClient(426, { error: 'update_required' }).listSettings('owner'),
    ).rejects.toBeInstanceOf(ActivityUpdateRequiredError);
    expect(await makeClient(426, { error: 'update_required' }).upload(sampleEvent)).toEqual({
      kind: 'updateRequired',
    });
    expect(
      await makeClient(202, { v: 1, eventId: 'ev-1', status: 'queued' }).upload(sampleEvent),
    ).toEqual({ kind: 'accepted' });
    expect(
      await makeClient(200, { v: 1, eventId: 'ev-1', status: 'duplicate' }).upload(sampleEvent),
    ).toEqual({ kind: 'accepted' });
    expect(
      await makeClient(200, {
        v: 1,
        eventId: 'ev-1',
        status: 'settled',
        reason: 'policy_disallowed',
      }).upload(sampleEvent),
    ).toEqual({ kind: 'settled', reason: 'policy_disallowed' });
    expect(await makeClient(503, { error: 'busy' }).upload(sampleEvent)).toEqual({
      kind: 'retryable',
    });
    expect(await makeClient(429, { error: 'slow_down' }).upload(sampleEvent)).toEqual({
      kind: 'retryable',
    });
    expect(await makeClient(403, { error: 'forbidden' }).upload(sampleEvent)).toEqual({
      kind: 'settled',
      reason: 'http_403',
    });
  });
});

describe('manifest capability matching & targets', () => {
  it('declares scopes only for explicit player/library resources and checks types + idPrefixes', () => {
    const addon = makeAddon(ADDON_A, [
      { name: 'catalog' },
      { name: 'player', types: ['movie', 'series'], idPrefixes: ['tt'] },
      { name: 'library', types: ['series'], idPrefixes: ['stock:'] },
    ]);
    expect(declaredActivityScopes(addon)).toEqual({ player: true, library: true });
    expect(supportsActivity(addon, 'player', 'movie', 'tt0133093')).toBe(true);
    expect(supportsActivity(addon, 'player', 'movie', 'stock:1')).toBe(false);
    expect(supportsActivity(addon, 'library', 'series', 'stock:shared')).toBe(true);
    expect(supportsActivity(addon, 'library', 'movie', 'stock:shared')).toBe(false);
  });

  it('builds TMDB targets with strict IMDb validation and movie/episode video ids', () => {
    expect(tmdbActivityTarget({ mediaType: 'movie', tmdbId: 603, imdbId: '' })).toBeNull();
    expect(tmdbActivityTarget({ mediaType: 'movie', tmdbId: 603, imdbId: 'not-imdb' })).toBeNull();

    expect(
      tmdbActivityTarget({ mediaType: 'movie', tmdbId: 603, imdbId: 'tt0133093', withVideo: true }),
    ).toEqual({
      content: { namespace: 'tmdb', type: 'movie', id: '603' },
      video: { content: { namespace: 'tmdb', type: 'movie', id: '603' }, id: 'movie' },
      locator: { type: 'movie', contentId: 'tt0133093', videoId: 'tt0133093' },
    });

    expect(
      tmdbActivityTarget({
        mediaType: 'tv',
        tmdbId: 1396,
        imdbId: 'tt0903747',
        season: 1,
        episode: 2,
      }),
    ).toEqual({
      content: { namespace: 'tmdb', type: 'tv', id: '1396' },
      video: { content: { namespace: 'tmdb', type: 'tv', id: '1396' }, id: 'episode:1:2' },
      locator: { type: 'series', contentId: 'tt0903747', videoId: 'tt0903747:1:2' },
    });

    expect(tmdbActivityTarget({ mediaType: 'tv', tmdbId: 1396, imdbId: 'tt0903747' })).toEqual({
      content: { namespace: 'tmdb', type: 'tv', id: '1396' },
      locator: { type: 'series', contentId: 'tt0903747' },
    });
  });
});

describe('activity-events-v1 queue vector conformance', () => {
  const content = { namespace: ADDON_A, type: 'series', id: 'stock:shared' };
  const video = { content, id: 'stock:shared:s1e2' };
  const playerLocator = { type: 'series', contentId: 'stock:shared', videoId: 'stock:shared:s1e2' };
  const libraryLocator = { type: 'series', contentId: 'stock:shared' };

  function makeEvent(partial: {
    eventId: string;
    profileId: string;
    addon: string;
    kind: ActivityEvent['kind'];
    occurredAt: number;
    consentGeneration: number;
    policyAllowed?: boolean;
  }): ActivityEvent {
    const isPlayer = partial.kind === 'play' || partial.kind === 'progress';
    return {
      v: 1,
      eventId: partial.eventId,
      profileId: partial.profileId,
      addon: partial.addon,
      kind: partial.kind,
      occurredAt: partial.occurredAt,
      content: { ...content, namespace: partial.addon },
      ...(isPlayer
        ? { video: { ...video, content: { ...content, namespace: partial.addon } } }
        : {}),
      locator: isPlayer ? playerLocator : libraryLocator,
      ...(partial.kind === 'progress' ? { state: 'paused' as const } : {}),
      ...(isPlayer ? { positionMillis: 1200, durationMillis: 2400000 } : {}),
      consentGeneration: partial.consentGeneration,
      ...(partial.policyAllowed !== undefined ? { policyAllowed: partial.policyAllowed } : {}),
    };
  }

  function mockTransport(results: Array<'offline' | 'timeout' | 'ok'>): {
    calls: string[];
    transport: ActivityTransport;
  } {
    const calls: string[] = [];
    const queue = [...results];
    const transport: ActivityTransport = {
      listSettings: vi.fn(),
      setConsent: vi.fn(),
      upload: vi.fn(async (event: ActivityEvent): Promise<UploadOutcome> => {
        const next = queue.shift() ?? 'ok';
        if (next === 'offline') return { kind: 'offline' };
        calls.push(event.eventId);
        if (next === 'timeout') return { kind: 'retryable' };
        return { kind: 'accepted' };
      }),
    };
    return { calls, transport };
  }

  it('offline retry preserves FIFO order and does not burn an attempt while offline', async () => {
    let now = 1_500;
    let online = false;
    const { calls, transport } = mockTransport(['timeout', 'ok', 'ok']);
    const service = new AddonActivityService({
      storage: makeStorage(),
      now: () => now,
      isOnline: () => online,
      transport,
    });
    service.applySettings('owner', [
      {
        addon: ADDON_A,
        player: { enabled: true, generation: 3, enabledAt: 1_000 },
        library: { enabled: true, generation: 4, enabledAt: 1_000 },
      },
    ]);

    expect(
      service.enqueueForTest(
        makeEvent({
          eventId: 'save-1',
          profileId: 'owner',
          addon: ADDON_A,
          kind: 'save',
          occurredAt: 1_100,
          consentGeneration: 4,
        }),
      ),
    ).toBe(true);
    expect(
      service.enqueueForTest(
        makeEvent({
          eventId: 'remove-1',
          profileId: 'owner',
          addon: ADDON_A,
          kind: 'remove',
          occurredAt: 1_200,
          consentGeneration: 4,
        }),
      ),
    ).toBe(true);

    // Offline drain makes zero network calls.
    await service.drainQueue('owner', ADDON_A);
    expect(calls).toEqual([]);
    expect(service.pendingCount('owner', ADDON_A)).toBe(2);

    // Come online: attempt 1 times out on save-1, next retry after 60s succeeds, then remove-1 succeeds.
    online = true;
    await service.drainQueue('owner', ADDON_A);
    expect(calls).toEqual(['save-1']);
    expect(service.pendingCount('owner', ADDON_A)).toBe(2);

    now += ACTIVITY_RETRY_DELAYS_MS[1];
    await service.drainQueue('owner', ADDON_A);
    expect(calls).toEqual(['save-1', 'save-1', 'remove-1']);
    expect(service.pendingCount('owner', ADDON_A)).toBe(0);
    service.close();
  });

  it('enforces independent player and library consent & generation fences', async () => {
    const now = 2_500;
    const { calls, transport } = mockTransport(['ok', 'ok']);
    const service = new AddonActivityService({
      storage: makeStorage(),
      now: () => now,
      isOnline: () => true,
      transport,
    });

    // Disabled player + enabled library with enabledAt=2000.
    service.applySettings('owner', [
      {
        addon: ADDON_A,
        player: { enabled: false, generation: 3, enabledAt: 2_000 },
        library: { enabled: true, generation: 4, enabledAt: 2_000 },
      },
    ]);
    expect(
      service.enqueueForTest(
        makeEvent({
          eventId: 'player-after-enable',
          profileId: 'owner',
          addon: ADDON_A,
          kind: 'play',
          occurredAt: 2_100,
          consentGeneration: 3,
        }),
      ),
    ).toBe(false);
    expect(
      service.enqueueForTest(
        makeEvent({
          eventId: 'library-before-enable',
          profileId: 'owner',
          addon: ADDON_A,
          kind: 'save',
          occurredAt: 1_900,
          consentGeneration: 4,
        }),
      ),
    ).toBe(false);
    expect(
      service.enqueueForTest(
        makeEvent({
          eventId: 'library-after-enable',
          profileId: 'owner',
          addon: ADDON_A,
          kind: 'save',
          occurredAt: 2_100,
          consentGeneration: 4,
        }),
      ),
    ).toBe(true);
    await service.drainQueue('owner', ADDON_A);
    expect(calls).toEqual(['library-after-enable']);

    // Library generation change leaves pending player event eligible while pruning stale library event.
    const { calls: calls2, transport: transport2 } = mockTransport(['ok', 'ok']);
    let online2 = false;
    const service2 = new AddonActivityService({
      storage: makeStorage(),
      now: () => 1_500,
      isOnline: () => online2,
      transport: transport2,
    });
    service2.applySettings('owner', [
      {
        addon: ADDON_A,
        player: { enabled: true, generation: 3, enabledAt: 1_000 },
        library: { enabled: true, generation: 3, enabledAt: 1_000 },
      },
    ]);
    service2.enqueueForTest(
      makeEvent({
        eventId: 'player-pending',
        profileId: 'owner',
        addon: ADDON_A,
        kind: 'progress',
        occurredAt: 1_100,
        consentGeneration: 3,
      }),
    );
    service2.enqueueForTest(
      makeEvent({
        eventId: 'library-stale',
        profileId: 'owner',
        addon: ADDON_A,
        kind: 'save',
        occurredAt: 1_200,
        consentGeneration: 3,
      }),
    );

    // Bump only library generation to 4 (enabledAt 1250).
    service2.applyConsentUpdate('owner', {
      addon: ADDON_A,
      player: { enabled: true, generation: 3, enabledAt: 1_000 },
      library: { enabled: true, generation: 4, enabledAt: 1_250 },
    });
    service2.enqueueForTest(
      makeEvent({
        eventId: 'library-current',
        profileId: 'owner',
        addon: ADDON_A,
        kind: 'save',
        occurredAt: 1_300,
        consentGeneration: 4,
      }),
    );

    expect(service2.pendingCount('owner', ADDON_A)).toBe(2);
    online2 = true;
    await service2.drainQueue('owner', ADDON_A);
    expect(calls2).toEqual(['player-pending', 'library-current']);
    expect(service2.pendingCount('owner', ADDON_A)).toBe(0);
    service2.close();
    service.close();
  });

  it('drains only the active profile queue and suspends draining during Visitor mode', async () => {
    let online = false;
    const { calls, transport } = mockTransport(['ok', 'ok']);
    const service = new AddonActivityService({
      storage: makeStorage(),
      now: () => 1_500,
      isOnline: () => online,
      transport,
    });
    const consent: AddonActivityConsent = {
      addon: ADDON_A,
      player: { enabled: true, generation: 1, enabledAt: 1_000 },
      library: { enabled: true, generation: 1, enabledAt: 1_000 },
    };
    service.applySettings('owner', [consent]);
    service.applySettings('kid', [consent]);

    service.enqueueForTest(
      makeEvent({
        eventId: 'owner-ev',
        profileId: 'owner',
        addon: ADDON_A,
        kind: 'save',
        occurredAt: 1_100,
        consentGeneration: 1,
      }),
    );
    service.enqueueForTest(
      makeEvent({
        eventId: 'kid-ev',
        profileId: 'kid',
        addon: ADDON_A,
        kind: 'save',
        occurredAt: 1_200,
        consentGeneration: 1,
      }),
    );

    // Owner active: draining delivers ONLY owner's event; kid's stays queued intact.
    online = true;
    service.configure(transport, 'owner');
    await service.drainQueue('owner', ADDON_A);
    await service.drainQueue('kid', ADDON_A);
    expect(calls).toEqual(['owner-ev']);
    expect(service.pendingCount('kid', ADDON_A)).toBe(1);

    // Visitor mode (`null`): suspends all draining.
    service.setActiveProfile(null);
    await service.drainQueue('kid', ADDON_A);
    expect(calls).toEqual(['owner-ev']);
    expect(service.pendingCount('kid', ADDON_A)).toBe(1);

    // Switching to Kid drains Kid's queued event under Kid's session.
    service.setActiveProfile('kid');
    await service.drainQueue('kid', ADDON_A);
    expect(calls).toEqual(['owner-ev', 'kid-ev']);
    expect(service.pendingCount('kid', ADDON_A)).toBe(0);
    service.close();
  });

  it('prevents synced replay duplication and enforces profile/addon/parental/visitor boundaries', async () => {
    const { calls, transport } = mockTransport(['ok']);
    const service = new AddonActivityService({
      storage: makeStorage(),
      now: () => 1_500,
      isOnline: () => true,
      transport,
    });
    service.applySettings('kid', [
      {
        addon: ADDON_A,
        player: { enabled: true, generation: 3, enabledAt: 1_000 },
        library: { enabled: true, generation: 4, enabledAt: 1_000 },
      },
    ]);

    // Wrong profile, wrong addon, blocked kid policy, visitor profile all rejected.
    expect(
      service.enqueueForTest(
        makeEvent({
          eventId: 'owner-1',
          profileId: 'owner',
          addon: ADDON_A,
          kind: 'play',
          occurredAt: 1_100,
          consentGeneration: 3,
        }),
      ),
    ).toBe(false);
    expect(
      service.enqueueForTest(
        makeEvent({
          eventId: 'other-addon-1',
          profileId: 'kid',
          addon: ADDON_B,
          kind: 'play',
          occurredAt: 1_200,
          consentGeneration: 3,
        }),
      ),
    ).toBe(false);
    expect(
      service.enqueueForTest(
        makeEvent({
          eventId: 'blocked-kid-1',
          profileId: 'kid',
          addon: ADDON_A,
          kind: 'play',
          occurredAt: 1_300,
          consentGeneration: 3,
          policyAllowed: false,
        }),
      ),
    ).toBe(false);
    expect(
      service.enqueueForTest(
        makeEvent({
          eventId: 'guest-1',
          profileId: 'visitor',
          addon: ADDON_A,
          kind: 'play',
          occurredAt: 1_400,
          consentGeneration: 3,
        }),
      ),
    ).toBe(false);

    // Synced replay (origin: false) is never queued; duplicate eventId is deduplicated.
    const watch = makeEvent({
      eventId: 'watch-mutation-7',
      profileId: 'kid',
      addon: ADDON_A,
      kind: 'watched',
      occurredAt: 1_450,
      consentGeneration: 4,
      policyAllowed: true,
    });
    expect(service.enqueueForTest(watch, false)).toBe(false);
    expect(service.enqueueForTest(watch, true)).toBe(true);
    expect(service.enqueueForTest(watch, true)).toBe(false);

    await service.drainQueue('kid', ADDON_A);
    expect(calls).toEqual(['watch-mutation-7']);
    service.close();
  });

  it('bounds queue to 256 events, expires after 24h, latches 426, and purges profiles', async () => {
    let now = 10_000;
    const storage = makeStorage();
    let outcome: UploadOutcome = { kind: 'accepted' };
    const uploaded: ActivityEvent[] = [];
    const transport: ActivityTransport = {
      listSettings: vi.fn(),
      setConsent: vi.fn(),
      upload: vi.fn(async (event) => {
        uploaded.push(event);
        return outcome;
      }),
    };
    const service = new AddonActivityService({
      storage,
      now: () => now,
      isOnline: () => false,
      transport,
    });
    const consent: AddonActivityConsent = {
      addon: ADDON_A,
      player: { enabled: true, generation: 1, enabledAt: 1_000 },
      library: { enabled: true, generation: 1, enabledAt: 1_000 },
    };
    service.applySettings('owner', [consent]);
    service.setAddons([
      makeAddon(ADDON_A, [
        { name: 'player', types: ['movie'], idPrefixes: ['tt'] },
        { name: 'library', types: ['movie'], idPrefixes: ['tt'] },
      ]),
    ]);

    const target = tmdbActivityTarget({ mediaType: 'movie', tmdbId: 1, imdbId: 'tt0000001' })!;
    for (let i = 0; i < 270; i++) {
      service.capture({
        eventId: `m-${i}`,
        profileId: 'owner',
        kind: 'save',
        occurredAt: now + i,
        target,
        policyAllowed: true,
      });
    }
    expect(service.pendingCount('owner', ADDON_A)).toBe(ACTIVITY_MAX_EVENTS);

    // Reloading from storage after >24h expires old events.
    now += ACTIVITY_MAX_AGE_MS + 1_000;
    const reloaded = new AddonActivityService({
      storage,
      now: () => now,
      isOnline: () => true,
      transport,
    });
    expect(reloaded.pendingCount('owner', ADDON_A)).toBe(0);

    // 426 latches updateRequired and halts further captures.
    reloaded.applySettings('owner', [consent]);
    reloaded.setAddons([
      makeAddon(ADDON_A, [{ name: 'library', types: ['movie'], idPrefixes: ['tt'] }]),
    ]);
    outcome = { kind: 'updateRequired' };
    reloaded.capture({
      eventId: 'trigger-426',
      profileId: 'owner',
      kind: 'save',
      occurredAt: now,
      target,
      policyAllowed: true,
    });
    await reloaded.drainQueue('owner', ADDON_A);
    expect(reloaded.updateRequired).toBe(true);
    expect(
      reloaded.capture({
        eventId: 'after-426',
        profileId: 'owner',
        kind: 'save',
        occurredAt: now + 1,
        target,
        policyAllowed: true,
      }),
    ).toEqual([]);

    // Purge profile clears consents and queues.
    service.purgeProfile('owner');
    expect(service.consentsFor('owner')).toEqual([]);
    expect(service.pendingCount('owner')).toBe(0);

    service.close();
    reloaded.close();
  });
});

describe('AddonPlaybackActivitySession & multi-video capture', () => {
  it('throttles playing progress to 30s, flushes pause, and emits completion once', () => {
    let now = 5_000;
    const service = new AddonActivityService({
      storage: makeStorage(),
      now: () => now,
      isOnline: () => false,
    });
    service.applySettings('owner', [
      {
        addon: ADDON_A,
        player: { enabled: true, generation: 2, enabledAt: 1_000 },
        library: { enabled: true, generation: 3, enabledAt: 1_000 },
      },
    ]);
    service.setAddons([
      makeAddon(ADDON_A, [
        { name: 'player', types: ['series'], idPrefixes: ['stock:'] },
        { name: 'library', types: ['series'], idPrefixes: ['stock:'] },
      ]),
    ]);

    const target = addonActivityTarget(
      { namespace: ADDON_A, type: 'series', id: 'stock:shared' },
      {
        content: { namespace: ADDON_A, type: 'series', id: 'stock:shared' },
        id: 'stock:shared:s1e2',
      },
    )!;
    const session = new AddonPlaybackActivitySession(service, 'owner', target, {
      sessionId: 'sess-1',
      now: () => now,
    });

    session.emitPlay(1.2, 2400);
    expect(service.pendingCount('owner', ADDON_A)).toBe(1);

    // Within 30s window: throttled.
    now += 10_000;
    session.emitProgress('playing', 11.2, 2400);
    expect(service.pendingCount('owner', ADDON_A)).toBe(1);

    // At 30s: emitted.
    now += ACTIVITY_PLAYING_INTERVAL_MS;
    session.emitProgress('playing', 41.2, 2400);
    expect(service.pendingCount('owner', ADDON_A)).toBe(2);

    // Pause emits immediately.
    now += 2_000;
    session.emitProgress('paused', 43.2, 2400, true);
    expect(service.pendingCount('owner', ADDON_A)).toBe(3);

    // Completion emits stopped + watched(video) once; subsequent end/completion are no-ops.
    now += 5_000;
    session.emitCompletion(2400, 2400);
    expect(service.pendingCount('owner', ADDON_A)).toBe(5);
    session.emitCompletion(2400, 2400);
    session.end(2400, 2400);
    expect(service.pendingCount('owner', ADDON_A)).toBe(5);

    service.close();
  });

  it('splits multi-video season actions into ordered per-video events and routes generic addons only to owner', () => {
    const service = new AddonActivityService({
      storage: makeStorage(),
      now: () => 5_000,
      isOnline: () => false,
    });
    service.applySettings('owner', [
      {
        addon: ADDON_A,
        player: { enabled: false, generation: 0, enabledAt: 0 },
        library: { enabled: true, generation: 1, enabledAt: 1_000 },
      },
      {
        addon: ADDON_B,
        player: { enabled: false, generation: 0, enabledAt: 0 },
        library: { enabled: true, generation: 1, enabledAt: 1_000 },
      },
    ]);
    service.setAddons([
      makeAddon(ADDON_A, [{ name: 'library', types: ['series'], idPrefixes: ['tt', 'stock:'] }]),
      makeAddon(ADDON_B, [{ name: 'library', types: ['series'], idPrefixes: ['tt', 'stock:'] }]),
    ]);

    // Generic addon content goes ONLY to ADDON_A, never ADDON_B.
    const generic = addonActivityTarget({
      namespace: ADDON_A,
      type: 'series',
      id: 'stock:shared',
    })!;
    const genericEvents = service.capture({
      eventId: 'save-generic',
      profileId: 'owner',
      kind: 'save',
      target: generic,
      policyAllowed: true,
    });
    expect(genericEvents.map((event) => event.addon)).toEqual([ADDON_A]);

    // TMDB season split fans out to both enabled addons in episode order.
    const episodeTargets = [1, 2, 3].map((episode) =>
      tmdbActivityTarget({
        mediaType: 'tv',
        tmdbId: 1396,
        imdbId: 'tt0903747',
        season: 1,
        episode,
      })!,
    );
    const seasonEvents = service.captureVideos({
      mutationId: 'season-1',
      profileId: 'owner',
      kind: 'watched',
      targets: episodeTargets,
      policyAllowed: true,
    });
    expect(seasonEvents).toHaveLength(6);
    expect(seasonEvents.filter((e) => e.addon === ADDON_A).map((e) => e.locator.videoId)).toEqual([
      'tt0903747:1:1',
      'tt0903747:1:2',
      'tt0903747:1:3',
    ]);
    service.close();
  });
});
