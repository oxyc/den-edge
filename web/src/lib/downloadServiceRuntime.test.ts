import { describe, expect, it } from 'vitest';
import { SourceLookupRuntime, type DownloadContent } from './downloadServiceRuntime';
import { testLog } from './downloadTestLog';
import type { SettingsRow } from './wire';

const content = {
  identifiers: async () => ({ kind: 'missing' as const }),
  season: async () => ({ kind: 'missing' as const }),
} satisfies DownloadContent;

describe('SourceLookupRuntime', () => {
  it('resolves Scout sources read-only without posting /wanted or running any download scheduler', async () => {
    const install = 'http://192.168.1.5:8080/sealed/manifest.json';
    const plugins: SettingsRow = {
      kind: 'set',
      schema: 2,
      name: 'plugins',
      values: { [install]: { value: { bool: true }, at: [1, 0, 'aaaaaaaaaaaaaaaa'] } },
    };
    const asked: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      asked.push(url);
      if (url === '/routes') return Response.json({});
      if (url.endsWith('/manifest.json')) return Response.json({ id: 'com.den.scout' });
      if (url.includes('/stream/')) return Response.json({ streams: [] });
      return new Response(null, { status: 404 });
    };
    const runtime = new SourceLookupRuntime(testLog([plugins]).log, content, fetchImpl);

    await expect(
      runtime.sourcesForTitle({
        mediaType: 'movie',
        mediaId: 7,
        imdbId: 'tt0000007',
        title: 'Seven',
      }),
    ).resolves.toMatchObject({ sources: [] });
    // Asked in source-presentation-v1 terms: readiness and actions come only from its `denSource`.
    const list = asked.find((url) => url.startsWith('/scout/sealed/stream/movie/tt0000007.json?'));
    expect(
      new URL(list!, 'https://den.invalid').searchParams.get('denSourcePresentationClient'),
    ).toBe('1');
    expect(asked.some((url) => url.endsWith('/wanted'))).toBe(false);
  });

  it('reports not-configured when no Scout or Den addon is installed', async () => {
    const fetchImpl: typeof fetch = async () => Response.json({});
    const runtime = new SourceLookupRuntime(testLog().log, content, fetchImpl);

    await expect(
      runtime.sourcesForTitle({
        mediaType: 'movie',
        mediaId: 7,
        imdbId: 'tt0000007',
        title: 'Seven',
      }),
    ).resolves.toMatchObject({ sources: null, failure: 'not-configured' });
  });
});
