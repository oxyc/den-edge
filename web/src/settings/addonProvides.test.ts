import { describe, expect, it } from 'vitest';
import type { ReadAddon } from '../lib/addonContent';
import { addonProvides } from './addonProvides';

const addon = (overrides: Partial<ReadAddon>): ReadAddon => ({
  authority: '0123456789abcdef0123456789abcdef',
  manifestId: 'org.example.addon',
  manifestVersion: '1.0.0',
  name: 'Example',
  catalogs: [],
  resources: [],
  ...overrides,
});

describe('addonProvides', () => {
  it('names each usable resource with its types, then counts catalogs', () => {
    expect(
      addonProvides(
        addon({
          resources: [
            {
              name: 'stream',
              types: ['movie', 'series'],
              idPrefixes: ['tt'],
              support: 'executable',
            },
            { name: 'subtitles', types: [], idPrefixes: [], support: 'tested' },
            { name: 'catalog', types: ['movie'], idPrefixes: [], support: 'executable' },
          ],
          catalogs: [
            { type: 'movie', id: 'top', name: 'Top', extras: [] },
            { type: 'series', id: 'new', name: 'New', extras: [] },
          ],
        }),
      ),
    ).toBe('Streams for movies, series · Subtitles · 2 catalogs');
  });

  it('shows an addon’s own resource and type names as it declares them', () => {
    expect(
      addonProvides(
        addon({
          resources: [
            { name: 'addon_catalog', types: ['anime'], idPrefixes: [], support: 'recognized' },
          ],
          catalogs: [{ type: 'anime', id: 'a', name: 'A', extras: [] }],
        }),
      ),
    ).toBe('1 catalog');
    expect(
      addonProvides(
        addon({
          resources: [{ name: 'meta', types: ['anime'], idPrefixes: [], support: 'executable' }],
        }),
      ),
    ).toBe('Details for anime');
  });

  it('leaves out what Hearth only recognises and says when nothing is left', () => {
    expect(
      addonProvides(
        addon({
          resources: [{ name: 'stream', types: ['movie'], idPrefixes: [], support: 'declared' }],
        }),
      ),
    ).toBe('Nothing Den can use yet');
  });
});
