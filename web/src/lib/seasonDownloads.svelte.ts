import type { Episode } from './detail';
import type { HearthJobsStore } from './hearthJobs.svelte';
import type { LibraryModel } from './libraryModel.svelte';
import type { DownloadTitleDescriptor } from './libraryServiceProtocol';

export interface SeasonTitle {
  type: 'movie' | 'tv';
  id: number;
  title: string;
  posterPath?: string;
  originalLanguage?: string;
}

export type EpisodeDownloadResult = 'queued' | 'ready' | 'wanted' | 'uncertain';
export type EpisodeSourceRecheckResult = number | 'limited';

const airTime = (episode: Episode): number | undefined => {
  const at = episode.airDate ? Date.parse(`${episode.airDate}T00:00:00Z`) : NaN;
  return Number.isFinite(at) ? at : undefined;
};

const descriptor = (
  imdb: string,
  season: number,
  episode: Episode,
  title: SeasonTitle,
): DownloadTitleDescriptor => {
  const airDate = airTime(episode);
  return {
    target: { type: 'tv', id: title.id, season, episode: episode.number },
    name: title.title,
    imdbId: imdb,
    ...(title.posterPath ? { posterPath: title.posterPath } : {}),
    ...(episode.stillPath ? { stillPath: episode.stillPath } : {}),
    ...(title.originalLanguage ? { originalLanguage: title.originalLanguage } : {}),
    ...(airDate !== undefined ? { airDate } : {}),
  };
};

/**
 * Ask for an episode's sources again past every cache (scout's `?fresh=1`): how many there are now, or null when
 * nothing could be asked or the sources didn't all answer — no verdict either way.
 */
export async function recheckEpisode(
  model: LibraryModel,
  imdb: string,
  season: number,
  episode: Episode,
  title: SeasonTitle,
): Promise<EpisodeSourceRecheckResult | null> {
  const { result } = await model.downloadSources(
    descriptor(imdb, season, episode, title),
    true,
    true,
  );
  if (result.kind !== 'download.sources' || !result.sources) return null;
  if (result.fresh === 'limited') return 'limited';
  if (result.sources.length === 0 && result.answer?.kind === 'unknown') return null;
  return result.sources.length;
}

/** Submit one durable episode download intent to Hearth; Hearth selects and executes releases. */
export async function downloadEpisode(
  jobs: HearthJobsStore,
  tmdbId: number,
  season: number,
  episode: number,
  signal?: AbortSignal,
): Promise<EpisodeDownloadResult> {
  const existing = jobs.findForTitle('tv', tmdbId, season, episode);
  if (existing) {
    if (existing.state === 'completed') return 'ready';
    if (existing.state === 'wanted') return 'wanted';
    if (existing.state === 'queued' || existing.state === 'active') return 'queued';
  }
  try {
    await jobs.startEpisode(tmdbId, season, episode, signal);
    const next = jobs.findForTitle('tv', tmdbId, season, episode);
    if (next?.state === 'completed') return 'ready';
    if (next?.state === 'wanted') return 'wanted';
    return 'queued';
  } catch {
    return 'uncertain';
  }
}

/** Submit one durable season download intent to Hearth; Hearth expands all episodes atomically. */
export async function downloadSeason(
  jobs: HearthJobsStore,
  tmdbId: number,
  season: number,
  signal?: AbortSignal,
): Promise<void> {
  await jobs.startSeason(tmdbId, season, signal);
}
