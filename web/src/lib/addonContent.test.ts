import { describe, expect, it, vi } from 'vitest';
import {
  AddonReadClient,
  addonContentHref,
  contentIdentityKey,
  validAddonIdentity,
  videoIdentityKey,
} from './addonContent';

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
      'x-den-client-version': '411',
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
