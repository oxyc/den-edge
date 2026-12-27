import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectionContext } from './addonContent';
import {
  JOBS_RELOAD_GUARD_KEY,
  WEB_JOBS_CLIENT_GENERATION,
  HearthJobsClient,
  HearthJobsConflictError,
  HearthJobsCutoverInProgressError,
  HearthJobsUnavailableError,
  HearthJobsUpdateRequiredError,
  episodeTargetRequest,
  filmTargetRequest,
  projectHearthDownloads,
  seasonTargetRequest,
  type HearthJobsSnapshot,
} from './hearthJobs';
import { HearthJobsStore } from './hearthJobs.svelte';
import { ensureSyncPolicy } from './syncLoader';

const CONTEXT: ProjectionContext = {
  interfaceLocale: 'en-US',
  profileId: 'owner',
  contentPolicy: { maximumAge: null, unknownRatings: 'allow', revision: 'p1' },
  kidApprovals: [],
};

const activeSnapshot = (overrides: Partial<HearthJobsSnapshot> = {}): HearthJobsSnapshot => ({
  denJobs: {
    version: 1,
    targetResolution: 1,
    minimumClientGeneration: 1,
    cutoverId: 'cut_1',
    phase: 'active',
  },
  records: {
    requests: [
      {
        requestId: 'req_1',
        kind: 'season',
        target: { kind: 'season', ref: 'target_s1' },
        status: 'active',
        requestedAt: 1_700_000_000_000,
      },
    ],
    references: [
      { referenceId: 'ref_1', requestId: 'req_1', jobId: 'job_1', status: 'active' },
      { referenceId: 'ref_2', requestId: 'req_1', jobId: 'job_2', status: 'active' },
    ],
    jobs: [
      {
        jobId: 'job_1',
        target: { kind: 'episode', ref: 'target_e1' },
        state: 'active',
        attempt: 1,
        progress: { completedBytes: 500_000_000, totalBytes: 1_000_000_000 },
        actions: ['cancel'],
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_001_000,
      },
      {
        jobId: 'job_2',
        target: { kind: 'episode', ref: 'target_e2' },
        state: 'failed',
        attempt: 2,
        actions: ['retry', 'cancel'],
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_002_000,
      },
    ],
  },
  targets: [
    {
      target: { kind: 'episode', ref: 'target_e1' },
      content: { namespace: 'tmdb', type: 'tv', id: '42' },
      video: { content: { namespace: 'tmdb', type: 'tv', id: '42' }, id: 'episode:1:1' },
      name: 'Severance',
      videoTitle: 'Good News About Hell',
      season: 1,
      episode: 1,
      artwork: { poster: '/sev.jpg', still: '/e1.jpg' },
    },
    {
      target: { kind: 'episode', ref: 'target_e2' },
      content: { namespace: 'tmdb', type: 'tv', id: '42' },
      video: { content: { namespace: 'tmdb', type: 'tv', id: '42' }, id: 'episode:1:2' },
      name: 'Severance',
      videoTitle: 'Half Loop',
      season: 1,
      episode: 2,
      artwork: { poster: '/sev.jpg', still: '/e2.jpg' },
    },
  ],
  ...overrides,
});

beforeAll(async () => {
  await ensureSyncPolicy();
});

beforeEach(() => {
  try {
    globalThis.sessionStorage?.removeItem(JOBS_RELOAD_GUARD_KEY);
  } catch {
    // Ignore when storage unavailable.
  }
});

describe('HearthJobsClient and HearthJobsStore (hearth-jobs-v1)', () => {
  it('validates active snapshots via real den-core jobs_project and rejects leaked provider fields', async () => {
    const valid = activeSnapshot();
    const okClient = new HearthJobsClient(
      '/den/cfg/jobs',
      () => 'en-US',
      async () => Response.json(valid),
    );
    const snap = await okClient.read();
    const projected = projectHearthDownloads(snap);
    expect(projected).toHaveLength(2);
    expect(projected[0]).toMatchObject({
      jobId: 'job_2',
      state: 'failed',
      canRetry: true,
      canCancel: true,
      requestKind: 'season',
      tmdbTitle: { type: 'tv', id: 42 },
      season: 1,
      episode: 2,
    });
    expect(projected[1]).toMatchObject({
      jobId: 'job_1',
      state: 'active',
      fraction: 0.5,
      canRetry: false,
      canCancel: true,
    });

    // Injecting provider/debrid telemetry into a job record must be rejected by den-core jobs_project.
    const leaked = structuredClone(valid);
    (leaked.records.jobs[0] as unknown as Record<string, unknown>).provider = 'torbox';
    const badClient = new HearthJobsClient(
      '/den/cfg/jobs',
      () => 'en-US',
      async () => Response.json(leaked),
    );
    await expect(badClient.read()).rejects.toThrow();
  });

  it('sends generation headers, resolves targets, starts with kind+requestedAt, and refreshes snapshot', async () => {
    const calls: Array<{ method: string; url: string; headers: Headers; body?: unknown }> = [];
    const snap = activeSnapshot();
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url, headers, body });

      if (method === 'GET' && url === '/den/cfg/jobs') {
        return Response.json(snap);
      }
      if (method === 'POST' && url === '/den/cfg/jobs/targets/resolve') {
        return Response.json({
          target: { kind: 'season', ref: 'target_s1' },
          descriptor: {
            target: { kind: 'season', ref: 'target_s1' },
            content: { namespace: 'tmdb', type: 'tv', id: '42' },
            group: { content: { namespace: 'tmdb', type: 'tv', id: '42' }, id: 'season:1' },
            name: 'Severance',
            season: 1,
          },
        });
      }
      if (method === 'POST' && url === '/den/cfg/jobs') {
        return Response.json({
          commandId: body.commandId,
          denJobs: snap.denJobs,
          requestId: 'req_1',
          referenceIds: ['ref_1', 'ref_2'],
          jobIds: ['job_1', 'job_2'],
        });
      }
      return new Response(null, { status: 404 });
    };

    const store = new HearthJobsStore();
    store.configure('/den/cfg/jobs', () => CONTEXT, fetchImpl);
    await store.startSeason(42, 1);

    const resolveCall = calls.find((c) => c.url.endsWith('/targets/resolve'));
    expect(resolveCall?.headers.get('x-den-client')).toBe('web');
    expect(resolveCall?.headers.get('x-den-client-generation')).toBe(
      String(WEB_JOBS_CLIENT_GENERATION),
    );
    expect(resolveCall?.body).toEqual({
      projectionContext: CONTEXT,
      request: seasonTargetRequest(42, 1),
    });

    const startCall = calls.find((c) => c.method === 'POST' && c.url === '/den/cfg/jobs');
    expect(startCall?.body).toMatchObject({
      cutoverId: 'cut_1',
      type: 'start',
      arguments: {
        kind: 'season',
        target: { kind: 'season', ref: 'target_s1' },
        requestedAt: expect.any(Number),
      },
    });
    expect(store.items).toHaveLength(2);
    expect(store.canMutate).toBe(true);
  });

  it('recovers from a lost command response by checking /commands/<id> before replaying the exact commandId', async () => {
    const commandIds: string[] = [];
    const seenUrls: string[] = [];
    let posts = 0;

    // Case 1: command was already committed before response was lost → GET /commands/<id> returns 200, no second POST.
    const committedFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      seenUrls.push(`${init?.method ?? 'GET'} ${url}`);
      if (init?.method === 'POST') {
        posts++;
        const body = JSON.parse(String(init.body));
        commandIds.push(body.commandId);
        throw new TypeError('network reset');
      }
      if (url.includes('/commands/')) {
        return Response.json({
          commandId: commandIds[0],
          denJobs: activeSnapshot().denJobs,
          jobId: 'job_2',
          attempt: 3,
        });
      }
      return new Response(null, { status: 404 });
    };
    const client1 = new HearthJobsClient('/den/cfg/jobs', () => 'en-US', committedFetch);
    const receipt1 = await client1.retry('job_2', 'ref_2', 'cut_1');
    expect(receipt1.commandId).toBe(commandIds[0]);
    expect(posts).toBe(1);
    expect(seenUrls).toContain(`GET /den/cfg/jobs/commands/${commandIds[0]}`);

    // Case 2: command never reached Hearth → GET /commands/<id> returns 404 → replays exact same commandId.
    const replayIds: string[] = [];
    let attempt = 0;
    const replayFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (init?.method === 'POST') {
        attempt++;
        const body = JSON.parse(String(init.body));
        replayIds.push(body.commandId);
        if (attempt === 1) throw new TypeError('connection dropped');
        return Response.json({
          commandId: body.commandId,
          denJobs: activeSnapshot().denJobs,
          cancelledReferenceIds: ['ref_1'],
        });
      }
      if (url.includes('/commands/')) return new Response(null, { status: 404 });
      return new Response(null, { status: 404 });
    };
    const client2 = new HearthJobsClient('/den/cfg/jobs', () => 'en-US', replayFetch);
    const receipt2 = await client2.cancel({ referenceId: 'ref_1' }, 'cut_1');
    expect(replayIds).toHaveLength(2);
    expect(replayIds[0]).toBe(replayIds[1]);
    expect(receipt2.commandId).toBe(replayIds[0]);
  });

  it('reloads once on 426 client_reload_required and latches updateRequired on repeat without replaying mutations', async () => {
    const replace = vi.fn();
    const storage = new Map<string, string>();
    vi.stubGlobal('sessionStorage', {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
    });
    vi.stubGlobal('location', { href: 'https://den.example/downloads', replace });

    try {
      let posts = 0;
      const staleFetch: typeof fetch = async (_input, init) => {
        if (init?.method === 'POST') posts++;
        return new Response(
          JSON.stringify({
            error: 'client_reload_required',
            minimumClientGeneration: 2,
            reload: true,
          }),
          { status: 426, headers: { 'content-type': 'application/json' } },
        );
      };
      const client = new HearthJobsClient('/den/cfg/jobs', () => 'en-US', staleFetch);
      await expect(client.start({ kind: 'film', ref: 't1' }, 'cut_1')).rejects.toBeInstanceOf(
        HearthJobsUpdateRequiredError,
      );
      expect(posts).toBe(1);
      expect(replace).toHaveBeenCalledTimes(1);

      // Second 426 in the same tab session must not loop-reload.
      await expect(client.read()).rejects.toBeInstanceOf(HearthJobsUpdateRequiredError);
      expect(replace).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('marks store read-only on 503 jobs_cutover_in_progress and freezing snapshots, and keeps host-only 403 non-destructive', async () => {
    const freezing = activeSnapshot({
      denJobs: {
        version: 1,
        targetResolution: 1,
        minimumClientGeneration: 1,
        cutoverId: 'cut_1',
        phase: 'freezing',
      },
      records: {
        ...activeSnapshot().records,
        jobs: activeSnapshot().records.jobs.map((j) => ({ ...j, actions: [] })),
      },
    });
    const store = new HearthJobsStore();
    store.configure(
      '/den/cfg/jobs',
      () => CONTEXT,
      async () => Response.json(freezing),
    );
    await store.refresh();
    expect(store.phase).toBe('freezing');
    expect(store.cutoverInProgress).toBe(true);
    expect(store.canMutate).toBe(false);
    expect(store.items).toHaveLength(2);

    // 503 jobs_cutover_in_progress on mutation sets cutoverInProgress cleanly.
    const active = activeSnapshot();
    const freezeOnPost: typeof fetch = async (_input, init) => {
      if (init?.method === 'POST') {
        return new Response(JSON.stringify({ error: 'jobs_cutover_in_progress' }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        });
      }
      return Response.json(active);
    };
    const store2 = new HearthJobsStore();
    store2.configure('/den/cfg/jobs', () => CONTEXT, freezeOnPost);
    await store2.refresh();
    await expect(store2.retry(store2.items[0]!)).rejects.toBeInstanceOf(
      HearthJobsCutoverInProgressError,
    );
    expect(store2.cutoverInProgress).toBe(true);

    // 403 jobs_personal_install_required keeps read snapshot intact while refusing mutations.
    const hostOnlyGuestFetch: typeof fetch = async (_input, init) => {
      if (init?.method === 'POST') {
        return new Response(JSON.stringify({ error: 'jobs_personal_install_required' }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        });
      }
      return Response.json(active);
    };
    const guestStore = new HearthJobsStore();
    guestStore.configure('/den/~abcd1234/jobs', () => CONTEXT, hostOnlyGuestFetch);
    await guestStore.refresh();
    expect(guestStore.items).toHaveLength(2);
    await expect(guestStore.cancel(guestStore.items[0]!)).rejects.toBeInstanceOf(
      HearthJobsUnavailableError,
    );
    expect(guestStore.availability).toBe('available');
    expect(guestStore.mutationRefused).toBe(true);
    expect(guestStore.canMutate).toBe(false);
  });

  it('refreshes state automatically after 409 action_not_allowed conflict', async () => {
    const active = activeSnapshot();
    let reads = 0;
    const conflictFetch: typeof fetch = async (_input, init) => {
      if (init?.method === 'POST') {
        return new Response(JSON.stringify({ error: 'action_not_allowed' }), {
          status: 409,
          headers: { 'content-type': 'application/json' },
        });
      }
      reads++;
      return Response.json(active);
    };
    const store = new HearthJobsStore();
    store.configure('/den/cfg/jobs', () => CONTEXT, conflictFetch);
    await store.refresh();
    await expect(store.retry(store.items[0]!)).rejects.toBeInstanceOf(HearthJobsConflictError);
    expect(reads).toBe(2);
  });

  it('latches store error state when /targets/resolve fails with 426, 503, or 403', async () => {
    for (const [status, body, check] of [
      [
        426,
        { error: 'client_update_required', minimumClientGeneration: 2 },
        (store: HearthJobsStore) => expect(store.updateRequired).toBe(true),
      ],
      [
        503,
        { error: 'jobs_cutover_in_progress' },
        (store: HearthJobsStore) => {
          expect(store.cutoverInProgress).toBe(true);
          expect(store.canMutate).toBe(false);
        },
      ],
      [
        403,
        { error: 'jobs_personal_install_required' },
        (store: HearthJobsStore) => {
          expect(store.mutationRefused).toBe(true);
          expect(store.canMutate).toBe(false);
        },
      ],
    ] as const) {
      const store = new HearthJobsStore();
      const resolveErrorFetch: typeof fetch = async (input) => {
        if (String(input).endsWith('/targets/resolve')) {
          return new Response(JSON.stringify(body), {
            status,
            headers: { 'content-type': 'application/json' },
          });
        }
        return Response.json(activeSnapshot());
      };
      store.configure('/den/cfg/jobs', () => CONTEXT, resolveErrorFetch);
      await store.refresh();
      await expect(store.startFilm(603)).rejects.toThrow();
      check(store);
    }
  });

  it('does not wedge refreshes when reconfigured mid-flight and forces a fresh read after mutation', async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let reads = 0;
    const store = new HearthJobsStore();
    const slowFirstFetch: typeof fetch = async () => {
      reads += 1;
      if (reads === 1) await firstGate;
      return Response.json(activeSnapshot());
    };
    const stop = store.observe();
    store.configure('/den/a/jobs', () => CONTEXT, slowFirstFetch);
    // Reconfigure while generation 1's refresh is still in flight.
    store.configure(null, null);
    store.configure('/den/a/jobs', () => CONTEXT, slowFirstFetch);
    await store.refresh();
    expect(store.availability).toBe('available');
    expect(store.canMutate).toBe(true);
    releaseFirst();
    await firstGate;

    // A mutation finishing while a background poll is in flight must trigger a post-mutation GET /jobs
    // and discard the older pre-mutation poll when it resolves later.
    let releasePoll!: () => void;
    const pollGate = new Promise<void>((resolve) => {
      releasePoll = resolve;
    });
    let primed = false;
    let mutated = false;
    let postMutationReads = 0;
    const racedFetch: typeof fetch = async (_input, init) => {
      if (!primed) {
        primed = true;
        return Response.json(activeSnapshot());
      }
      if (init?.method === 'POST') {
        mutated = true;
        return Response.json({
          commandId: JSON.parse(String(init.body)).commandId,
          denJobs: activeSnapshot().denJobs,
          cancelledReferenceIds: ['ref_1'],
        });
      }
      if (!mutated) {
        await pollGate;
        return Response.json(activeSnapshot());
      }
      postMutationReads += 1;
      return Response.json(
        activeSnapshot({
          records: { requests: [], references: [], jobs: [] },
          targets: [],
        }),
      );
    };
    const store2 = new HearthJobsStore();
    store2.configure('/den/b/jobs', () => CONTEXT, racedFetch);
    await store2.refresh();
    const bgPoll = store2.refresh();
    await store2.cancel(store2.items[0]!);
    expect(postMutationReads).toBe(1);
    expect(store2.items).toHaveLength(0);
    releasePoll();
    await bgPoll;
    expect(store2.items).toHaveLength(0);
    stop();
  });

  it('builds canonical film and episode target requests', () => {
    expect(filmTargetRequest(603)).toEqual({
      kind: 'film',
      content: { namespace: 'tmdb', type: 'movie', id: '603' },
      video: { content: { namespace: 'tmdb', type: 'movie', id: '603' }, id: 'movie' },
    });
    expect(episodeTargetRequest(42, 2, 5)).toEqual({
      kind: 'episode',
      content: { namespace: 'tmdb', type: 'tv', id: '42' },
      video: { content: { namespace: 'tmdb', type: 'tv', id: '42' }, id: 'episode:2:5' },
    });
  });

  it('does not re-fetch /jobs when a new observer attaches after a 404 unavailable answer', async () => {
    let calls = 0;
    const store = new HearthJobsStore();
    store.configure(
      '/den/cfg/jobs',
      () => CONTEXT,
      async () => {
        calls += 1;
        return new Response(null, { status: 404 });
      },
    );
    const stop1 = store.observe();
    await vi.waitFor(() => expect(store.availability).toBe('unavailable'));
    stop1();
    const stop2 = store.observe();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toBe(1);
    stop2();
  });
});
