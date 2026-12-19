import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startPlayback, supportedPlaybackActions, type PlaybackWant } from './playback';

const want: PlaybackWant = {
  contentRef: 'content_opaque',
  selection: { mode: 'explicit', sourceOptionId: 'source_opaque' },
  delivery: 'remote',
  continuityId: 'continuity_previous',
  release: { label: 'Home server', filename: 'film.mkv', size: 123 },
  interfaceLocale: 'sv-SE',
  player: 'hls.js',
};

const answer = {
  v: 1,
  availability: 'ready',
  allowedActions: ['close', 'renew', 'replace', 'select_tracks'],
  sessionId: 'session_opaque',
  continuityId: 'continuity_previous',
  receiptId: 'receipt_opaque',
  selection: { mode: 'explicit', sourceOptionId: 'source_opaque' },
  delivery: { kind: 'remote', url: '/den/media/master.m3u8' },
  castOrigin: 'https://cast.example/player',
  tracks: {
    audio: [{ handle: 'audio_opaque', language: 'en', label: 'English' }],
    subtitles: [
      {
        handle: 'subtitle_opaque',
        language: 'sv',
        label: 'Svenska',
        delivery: {
          kind: 'sidecar',
          format: 'vtt',
          url: `/den/_sidecar/${'a'.repeat(43)}/0.vtt`,
        },
      },
    ],
    selection: {
      audio: { active: 'audio_opaque', requested: 'automatic', fallback: false },
      subtitle: { active: null, requested: 'off', fallback: false },
    },
  },
};

beforeEach(() => {
  const stored = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    clear: () => stored.clear(),
    getItem: (name: string) => stored.get(name) ?? null,
    removeItem: (name: string) => stored.delete(name),
    setItem: (name: string, value: string) => stored.set(name, value),
  });
  vi.stubGlobal('location', {
    href: 'https://den.example/title',
    reload: vi.fn(),
  });
  vi.spyOn(globalThis.crypto, 'randomUUID').mockReturnValue('00000000-0000-4000-8000-000000000001');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('neutral Hearth playback', () => {
  it('keeps Tizen 3 on its explicit post-start renew/track/close subset', () => {
    expect(
      supportedPlaybackActions(['close', 'renew', 'replace', 'retry', 'select_tracks'], true),
    ).toEqual(['close', 'renew', 'select_tracks']);
  });

  it('starts with opaque source/session controls and projects only neutral tracks', async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify(answer), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );

    const result = await startPlayback('/den/config/playback', want, fetchImpl);
    expect(result).toMatchObject({
      playlist: 'https://den.example/den/media/master.m3u8',
      castOrigin: 'https://cast.example',
      release: { label: 'Home server', filename: 'film.mkv' },
      audioTracks: [{ language: 'en', name: 'English' }],
      subtitles: [
        {
          value: 'subtitle_opaque',
          language: 'sv',
          name: 'Svenska',
          delivery: 'sidecar',
        },
      ],
      neutral: {
        sessionId: 'session_opaque',
        continuityId: 'continuity_previous',
        selectedAudio: 'audio_opaque',
        selectedSubtitle: 'off',
      },
    });
    const [input, init] = fetchImpl.mock.calls[0]!;
    expect(String(input)).toBe('/den/config/playback/sessions');
    const headers = new Headers(init?.headers);
    expect(headers.get('x-den-playback-sessions')).toBe('1');
    expect(headers.get('x-den-client')).toBe('web');
    expect(headers.get('x-den-client-version')).toBe('411');
    expect(headers.get('x-den-interface-locale')).toBe('sv-SE');
    expect(JSON.parse(String(init?.body))).toEqual({
      contentRef: 'content_opaque',
      selection: { mode: 'explicit', sourceOptionId: 'source_opaque' },
      delivery: 'remote',
      continuityId: 'continuity_previous',
      player: 'hls.js',
      requestId: '00000000-0000-4000-8000-000000000001',
      v: 1,
    });
  });

  it('selects tracks and closes only through advertised actions and opaque handles', async () => {
    const renewedAnswer = {
      ...answer,
      delivery: { kind: 'remote', url: '/den/media/renewed.m3u8' },
      tracks: {
        ...answer.tracks,
        subtitles: [
          {
            ...answer.tracks.subtitles[0],
            delivery: {
              ...answer.tracks.subtitles[0]!.delivery,
              url: `/den/_sidecar/${'b'.repeat(43)}/0.vtt`,
            },
          },
        ],
      },
    };
    const fetchImpl = vi.fn<typeof fetch>(async (input) =>
      Response.json(String(input).endsWith('/renew') ? renewedAnswer : answer),
    );
    const result = await startPlayback('/den/config/playback', want, fetchImpl);
    if ('failure' in result || !result.neutral) throw new Error('expected neutral session');

    await result.neutral.selectTracks('audio_opaque', 'subtitle_opaque');
    const renewed = await result.neutral.renew();
    result.neutral.close();
    await Promise.resolve();

    expect(String(fetchImpl.mock.calls[1]![0])).toContain('/sessions/session_opaque/tracks');
    expect(fetchImpl.mock.calls[1]![1]?.method).toBe('PUT');
    expect(JSON.parse(String(fetchImpl.mock.calls[1]![1]?.body))).toMatchObject({
      audio: 'audio_opaque',
      subtitle: 'subtitle_opaque',
    });
    expect(String(fetchImpl.mock.calls[2]![0])).toContain('/sessions/session_opaque/renew');
    expect(renewed).toMatchObject({
      playlist: 'https://den.example/den/media/renewed.m3u8',
      subtitles: [
        {
          value: 'subtitle_opaque',
          url: `https://den.example/den/_sidecar/${'b'.repeat(43)}/0.vtt`,
        },
      ],
      neutral: {
        sessionId: 'session_opaque',
        continuityId: 'continuity_previous',
        audioHandles: ['audio_opaque'],
        subtitleHandles: ['subtitle_opaque'],
      },
    });
    expect(String(fetchImpl.mock.calls[3]![0])).toContain('/sessions/session_opaque/close');
    expect(JSON.parse(String(fetchImpl.mock.calls[3]![1]?.body))).toMatchObject({
      requestId: expect.any(String),
      v: 1,
    });
  });

  it('replaces an existing session only when the caller carries its advertised session handle', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(answer));
    await startPlayback(
      '/den/config/playback',
      { ...want, replaceSessionId: 'session_opaque' },
      fetchImpl,
    );
    expect(String(fetchImpl.mock.calls[0]![0])).toBe(
      '/den/config/playback/sessions/session_opaque/replace',
    );
    expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body))).toEqual({
      selection: { mode: 'explicit', sourceOptionId: 'source_opaque' },
      delivery: 'remote',
      player: 'hls.js',
      requestId: '00000000-0000-4000-8000-000000000001',
      v: 1,
    });
  });

  it('keeps an unchanged session when an explicit replacement did not commit', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        ...answer,
        selection: { mode: 'explicit', sourceOptionId: 'source_still_playing' },
      }),
    );
    await expect(
      startPlayback(
        '/den/config/playback',
        { ...want, replaceSessionId: 'session_opaque' },
        fetchImpl,
      ),
    ).resolves.toMatchObject({
      failure: 'sourceUnavailable',
      code: 'replacement_unavailable',
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it('uses an advertised session retry instead of inventing another source/session selection', async () => {
    let calls = 0;
    const fetchImpl = vi.fn<typeof fetch>(async (_input, _init) =>
      ++calls === 1
        ? Response.json({
            v: 1,
            availability: 'unavailable',
            allowedActions: ['close', 'retry'],
            sessionId: 'session_opaque',
            continuityId: 'continuity_previous',
            selection: { mode: 'explicit', sourceOptionId: 'source_opaque' },
            failure: {
              code: 'temporarily_unavailable',
              scope: 'source',
              displayText: 'Trying the selected source again.',
            },
          })
        : Response.json(answer),
    );
    await expect(startPlayback('/den/config/playback', want, fetchImpl)).resolves.toMatchObject({
      neutral: { sessionId: 'session_opaque' },
    });
    expect(String(fetchImpl.mock.calls[1]![0])).toBe(
      '/den/config/playback/sessions/session_opaque/retry',
    );
  });

  it('renders Hearth failure copy without provider-specific failure unions', async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            v: 1,
            availability: 'unavailable',
            failure: {
              code: 'temporarily_unavailable',
              scope: 'service',
              displayText: 'Playback is resting for a moment.',
            },
          }),
          { status: 503, headers: { 'retry-after': '2' } },
        ),
    );
    await expect(startPlayback('/den/config/playback', want, fetchImpl)).resolves.toMatchObject({
      failure: 'temporarilyUnavailable',
      code: 'temporarily_unavailable',
      displayText: 'Playback is resting for a moment.',
      retryMs: 2_000,
    });
  });

  it('carries an external action without guessing which provider owns it', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        ...answer,
        delivery: undefined,
        externalAction: { url: 'https://watch.example/title' },
        tracks: {
          audio: [],
          subtitles: [],
          selection: {
            audio: { active: null, requested: 'automatic', fallback: false },
            subtitle: { active: null, requested: 'off', fallback: false },
          },
        },
      }),
    );
    await expect(startPlayback('/den/config/playback', want, fetchImpl)).resolves.toMatchObject({
      external: true,
      externalAction: 'https://watch.example/title',
      playlist: 'https://watch.example/title',
      neutral: { sessionId: 'session_opaque' },
    });
  });

  it('reloads stale Web once and then exposes Update Required', async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify({ action: 'reload', displayText: 'Update Required' }), {
          status: 426,
        }),
    );
    await startPlayback('/den/config/playback', want, fetchImpl);
    expect(globalThis.location.reload).toHaveBeenCalledOnce();
    await expect(startPlayback('/den/config/playback', want, fetchImpl)).resolves.toMatchObject({
      failure: 'protocol',
      code: 'update_required',
      displayText: 'Update Required',
    });
    expect(globalThis.location.reload).toHaveBeenCalledOnce();
  });

  it('forwards audio, subtitleLanguages (including empty) and originalLanguage and sends neutral heartbeats', async () => {
    let heartbeats = 0;
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith('/heartbeat')) {
        heartbeats += 1;
        if (heartbeats === 1)
          return new Response(JSON.stringify({ alive: true, v: 1 }), { status: 200 });
        if (heartbeats === 2)
          return new Response(JSON.stringify({ error: 'session_expired', v: 1 }), { status: 410 });
        if (heartbeats === 3)
          return new Response(JSON.stringify({ error: 'not_found', v: 1 }), { status: 404 });
        return new Response('Not Found', { status: 404 });
      }
      return Response.json(answer);
    });
    const session = await startPlayback(
      '/den/config/playback',
      {
        ...want,
        audio: ['en', 'sv'],
        subtitleLanguages: ['sv', 'en'],
        originalLanguage: 'en',
      },
      fetchImpl,
    );
    if ('failure' in session || !session.neutral?.heartbeat) {
      throw new Error('expected neutral session with heartbeat');
    }
    expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body))).toMatchObject({
      audio: ['en', 'sv'],
      subtitleLanguages: ['sv', 'en'],
      originalLanguage: 'en',
    });
    await expect(session.neutral.heartbeat()).resolves.toBe('alive');
    await expect(session.neutral.heartbeat()).resolves.toBe('expired');
    await expect(session.neutral.heartbeat()).resolves.toBe('expired');
    await expect(session.neutral.heartbeat()).resolves.toBe('error');
    expect(String(fetchImpl.mock.calls[1]![0])).toBe(
      '/den/config/playback/sessions/session_opaque/heartbeat',
    );
    expect(JSON.parse(String(fetchImpl.mock.calls[1]![1]?.body))).toEqual({ v: 1 });

    // Explicit empty subtitleLanguages is preserved so incompatible surfaces can disable external subs.
    await startPlayback('/den/config/playback', { ...want, subtitleLanguages: [] }, fetchImpl);
    expect(JSON.parse(String(fetchImpl.mock.calls[5]![1]?.body))).toMatchObject({
      subtitleLanguages: [],
    });
  });

  it('forwards positive startAt on start, replace, renew, and track changes and omits zero/invalid values', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(answer));
    const started = await startPlayback(
      '/den/config/playback',
      { ...want, startAt: 417.5 },
      fetchImpl,
    );
    if ('failure' in started || !started.neutral) throw new Error('expected neutral session');
    expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body))).toMatchObject({
      startAt: 417.5,
    });

    await started.neutral.renew(620);
    expect(JSON.parse(String(fetchImpl.mock.calls[1]![1]?.body))).toMatchObject({ startAt: 620 });

    await started.neutral.selectTracks('audio_opaque', 'subtitle_opaque', 740);
    expect(JSON.parse(String(fetchImpl.mock.calls[2]![1]?.body))).toMatchObject({ startAt: 740 });

    await startPlayback(
      '/den/config/playback',
      { ...want, replaceSessionId: 'session_opaque', startAt: 500 },
      fetchImpl,
    );
    expect(JSON.parse(String(fetchImpl.mock.calls[3]![1]?.body))).toMatchObject({ startAt: 500 });

    await startPlayback('/den/config/playback', { ...want, startAt: 0 }, fetchImpl);
    expect(JSON.parse(String(fetchImpl.mock.calls[4]![1]?.body))).not.toHaveProperty('startAt');

    await started.neutral.renew(-5);
    expect(JSON.parse(String(fetchImpl.mock.calls[5]![1]?.body))).not.toHaveProperty('startAt');

    await started.neutral.renew(Number.NaN);
    expect(JSON.parse(String(fetchImpl.mock.calls[6]![1]?.body))).not.toHaveProperty('startAt');

    await started.neutral.selectTracks('audio_opaque', 'subtitle_opaque', Number.POSITIVE_INFINITY);
    expect(JSON.parse(String(fetchImpl.mock.calls[7]![1]?.body))).not.toHaveProperty('startAt');
  });

  it('forwards playable, maxBitrate, and deliveryMode and projects delivery mode/canConvert/segmentFormat', async () => {
    const convertedAnswer = {
      ...answer,
      delivery: {
        kind: 'remote',
        url: '/den/media/master.m3u8',
        mode: 'converted',
        canConvert: true,
        segmentFormat: 'fmp4',
      },
    };
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(convertedAnswer));
    const playable = {
      h264: 42,
      h264High10: 0,
      hevcMain: 0,
      hevcMain10: 0,
      hevcHighTier: 0,
      hdr: false,
      av1: 0,
      av1Main10: 0,
      av1Hdr: false,
      vp9: false,
      vp9Profile2: false,
      eac3: false,
      aacMultichannel: false,
      aac71: false,
      flac: false,
      dolbyVision: { p5: false, p8: false },
    };

    const result = await startPlayback(
      '/den/config/playback',
      {
        ...want,
        playable,
        maxBitrate: 8_000_000,
        deliveryMode: 'converted',
      },
      fetchImpl,
    );
    expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body))).toMatchObject({
      playable,
      maxBitrate: 8_000_000,
      deliveryMode: 'converted',
    });
    expect(result).toMatchObject({
      neutral: {
        deliveryMode: 'converted',
        canConvert: true,
        segmentFormat: 'fmp4',
      },
    });

    // If a replace asking for direct returns the unchanged converted session, report replacement_unavailable.
    await expect(
      startPlayback(
        '/den/config/playback',
        { ...want, replaceSessionId: 'session_opaque', deliveryMode: 'direct' },
        fetchImpl,
      ),
    ).resolves.toMatchObject({
      failure: 'sourceUnavailable',
      code: 'replacement_unavailable',
    });
  });

  it('prefers the resolved release metadata returned by Hearth over the client want placeholder', async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            ...answer,
            release: {
              filename: 'Tracker.S03E01.1080p.WEB-DL.mkv',
              label: '1080p WEB-DL',
              size: 2_400_000_000,
            },
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        ),
    );

    const result = await startPlayback('/den/config/playback', want, fetchImpl);
    expect(result).toMatchObject({
      release: {
        filename: 'Tracker.S03E01.1080p.WEB-DL.mkv',
        label: '1080p WEB-DL',
        size: 2_400_000_000,
      },
    });
  });
});
