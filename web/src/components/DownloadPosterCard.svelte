<script lang="ts">
  import type { HearthDownloadItem } from '../lib/hearthJobs';
  import type { Title } from '../lib/library';
  import PosterCard from './PosterCard.svelte';

  let {
    download,
    title,
    caption,
    progress,
    badge,
    downloadBadge,
    stillPath: recoveredStill,
    href,
    menu = true,
    active: _active = true,
    onscreen,
  }: {
    download: HearthDownloadItem;
    title: Title;
    caption?: string;
    progress?: number;
    badge?: string;
    downloadBadge?: { state: 'queued' | 'downloading' | 'trouble' | 'ready'; label: string };
    stillPath?: string;
    href?: string;
    menu?: boolean;
    active?: boolean;
    /** `PosterCard`'s, from a windowing row. */
    onscreen?: boolean;
  } = $props();

  const stillPath = $derived(download.still ?? recoveredStill);
  const coordinate = $derived(
    download.season === undefined || download.episode === undefined
      ? undefined
      : `S${download.season} E${download.episode}`,
  );
</script>

<PosterCard
  {title}
  {stillPath}
  landscape
  artCaption={coordinate}
  {badge}
  {downloadBadge}
  {caption}
  {progress}
  {href}
  {menu}
  checkAvailability={false}
  {onscreen}
/>
