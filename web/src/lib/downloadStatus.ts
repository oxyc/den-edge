import { i18n } from './i18n.svelte';
import type { HearthDownloadItem } from './hearthJobs';

export type DownloadBadgePhase = 'queued' | 'downloading' | 'trouble' | 'ready';

/** Neutral download headline in the interface language — no provider or debrid telemetry. */
export function jobHeadline(download: HearthDownloadItem): string {
  switch (download.state) {
    case 'completed':
      return i18n.phrase('Ready to play');
    case 'failed':
      return i18n.phrase('Download failed');
    case 'active':
      return download.fraction === undefined
        ? i18n.phrase('Downloading')
        : i18n.format('download.progress', 'Downloading {percent}%', {
            percent: Math.floor(download.fraction * 100),
          });
    case 'wanted':
      return i18n.phrase('Waiting for a release');
    case 'cancelled':
      return i18n.phrase('Cancelled');
    case 'queued':
    default:
      return i18n.phrase('Queued');
  }
}

export function jobPhase(download: HearthDownloadItem): DownloadBadgePhase {
  switch (download.state) {
    case 'completed':
      return 'ready';
    case 'failed':
      return 'trouble';
    case 'active':
      return 'downloading';
    default:
      return 'queued';
  }
}

export function jobTrouble(download: HearthDownloadItem): boolean {
  return download.state === 'failed';
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

/** Provider-neutral coarse byte progress lines for one Hearth job. */
export function jobFacts(download: HearthDownloadItem): string[] {
  const values: string[] = [];
  if (download.videoTitle) values.push(download.videoTitle);
  const progress = download.progress;
  if (progress && download.state === 'active') {
    if (progress.totalBytes && progress.totalBytes > 0) {
      values.push(`${formatBytes(progress.completedBytes)} / ${formatBytes(progress.totalBytes)}`);
    } else if (progress.completedBytes > 0) {
      values.push(formatBytes(progress.completedBytes));
    }
  }
  return values;
}
