import { describe, expect, it, vi } from 'vitest';
import { downloadEpisode, downloadSeason, recheckEpisode } from './seasonDownloads.svelte';
import type { HearthJobsStore } from './hearthJobs.svelte';
import type { LibraryModel } from './libraryModel.svelte';

const episodes = [
  { number: 1, name: 'One', airDate: '2020-01-01' },
  { number: 2, name: 'Two', airDate: '2020-01-02' },
];
const title = { type: 'tv' as const, id: 7, title: 'Series' };
const source = {
  identity: 'one',
  label: 'One',
  filename: 'one.mkv',
  cached: false,
  badges: [],
  languages: [],
  probed: false,
};

describe('season downloads and episode airing recheck', () => {
  it('keeps refresh admission separate from an empty or nonempty source verdict', async () => {
    const library = {
      downloadSources: vi
        .fn()
        .mockResolvedValueOnce({
          result: { kind: 'download.sources', sources: [source], fresh: 'limited' },
          version: {},
        })
        .mockResolvedValueOnce({
          result: { kind: 'download.sources', sources: [], fresh: 'rebuilt' },
          version: {},
        }),
    } as unknown as LibraryModel;
    await expect(recheckEpisode(library, 'tt1', 1, episodes[0]!, title)).resolves.toBe('limited');
    await expect(recheckEpisode(library, 'tt1', 1, episodes[0]!, title)).resolves.toBe(0);
  });

  it('submits one durable Hearth episode intent and reports its projected state', async () => {
    const startEpisode = vi.fn(
      async (_id: number, _season: number, _ep: number, _signal?: AbortSignal) => null,
    );
    let current: { state: string } | undefined;
    const jobs = {
      findForTitle: vi.fn(() => current),
      startEpisode: vi.fn(async (id: number, season: number, ep: number, signal?: AbortSignal) => {
        await startEpisode(id, season, ep, signal);
        current = { state: 'wanted' };
        return null;
      }),
    } as unknown as HearthJobsStore;

    await expect(downloadEpisode(jobs, 7, 1, 2)).resolves.toBe('wanted');
    expect(startEpisode).toHaveBeenCalledWith(7, 1, 2, undefined);
  });

  it('submits one durable Hearth season intent without looping over episodes client-side', async () => {
    const startSeason = vi.fn(async () => null);
    const jobs = { startSeason } as unknown as HearthJobsStore;
    const controller = new AbortController();

    await downloadSeason(jobs, 7, 2, controller.signal);
    expect(startSeason).toHaveBeenCalledTimes(1);
    expect(startSeason).toHaveBeenCalledWith(7, 2, controller.signal);
  });
});
