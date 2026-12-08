<!-- Household durable downloads owned by Hearth (hearth-jobs-v1). Clients only observe Hearth state and
     submit explicitly advertised Retry / Cancel commands; closing Den never interrupts execution. -->
<script lang="ts">
  import DownloadStatus from './DownloadStatus.svelte';
  import DownloadPosterCard from './DownloadPosterCard.svelte';
  import { addonContentHref } from '../lib/addonContent';
  import {
    HearthJobsConflictError,
    HearthJobsCutoverInProgressError,
    HearthJobsUpdateRequiredError,
    type HearthDownloadItem,
  } from '../lib/hearthJobs';
  import type { HearthJobsStore } from '../lib/hearthJobs.svelte';
  import { jobHeadline, jobPhase } from '../lib/downloadStatus';
  import type { Title } from '../lib/library';
  import { titleHref } from '../lib/route';
  import { i18n } from '../lib/i18n.svelte';

  let { jobs, active = true }: { jobs?: HearthJobsStore; active?: boolean } = $props();

  $effect(() => {
    if (!active || !jobs) return;
    return jobs.observe();
  });

  const titleOf = (download: HearthDownloadItem): Title => ({
    type: download.tmdbTitle?.type ?? (download.target.kind === 'film' ? 'movie' : 'tv'),
    id: download.tmdbTitle?.id ?? 0,
    title: download.name,
    ...(download.poster?.startsWith('/')
      ? { posterPath: download.poster }
      : download.poster
        ? { posterUrl: download.poster }
        : {}),
  });

  const hrefOf = (download: HearthDownloadItem): string | undefined => {
    if (download.tmdbTitle) {
      return titleHref({
        type: download.tmdbTitle.type,
        id: download.tmdbTitle.id,
        title: download.name,
        ...(download.season !== undefined ? { season: download.season } : {}),
      });
    }
    if (download.content) {
      return addonContentHref(download.content, download.descriptor?.video);
    }
    return undefined;
  };

  const inProgress = $derived(jobs?.inProgress ?? []);
  const completed = $derived(jobs?.completed ?? []);
  const list = $derived(jobs?.items ?? []);
  const groups = $derived(
    [
      {
        title: 'In progress',
        items: inProgress.map((download) => ({ download, title: titleOf(download) })),
      },
      {
        title: 'Recently downloaded',
        items: completed.map((download) => ({ download, title: titleOf(download) })),
      },
    ].filter((group) => group.items.length > 0),
  );

  let busy = $state<string | null>(null);
  let message = $state('');

  async function retryJob(download: HearthDownloadItem) {
    if (!jobs || !download.canRetry || !jobs.canMutate) return;
    busy = download.key;
    message = '';
    try {
      await jobs.retry(download);
    } catch (error) {
      if (error instanceof HearthJobsUpdateRequiredError) {
        message = 'Reload Den to manage downloads.';
      } else if (error instanceof HearthJobsCutoverInProgressError) {
        message = 'Downloads are temporarily read-only while the server upgrades.';
      } else if (error instanceof HearthJobsConflictError) {
        message = 'Download status changed. Refreshed.';
      } else {
        message = 'Couldn’t retry that download. Try again.';
      }
    } finally {
      busy = null;
    }
  }

  async function cancelJob(download: HearthDownloadItem, wholeRequest = false) {
    if (!jobs || !download.canCancel || !jobs.canMutate) return;
    busy = download.key;
    message = '';
    try {
      await jobs.cancel(download, wholeRequest);
    } catch (error) {
      if (error instanceof HearthJobsUpdateRequiredError) {
        message = 'Reload Den to manage downloads.';
      } else if (error instanceof HearthJobsCutoverInProgressError) {
        message = 'Downloads are temporarily read-only while the server upgrades.';
      } else if (error instanceof HearthJobsConflictError) {
        message = 'Download status changed. Refreshed.';
      } else {
        message = wholeRequest
          ? 'Couldn’t cancel that season download. Try again.'
          : 'Couldn’t cancel that download. Try again.';
      }
    } finally {
      busy = null;
    }
  }
</script>

<h1>{i18n.phrase('Downloads')}</h1>
<p class="note">{i18n.phrase('Downloads keep going on your server — you can close Den.')}</p>
{#if message}<p class="note" role="status">{i18n.phrase(message)}</p>{/if}

{#if jobs?.updateRequired}
  <div class="selection-failure" role="alert">
    <p>
      {i18n.phrase(
        __DEN_TV__
          ? 'Update Den to manage downloads on this device.'
          : 'Reload Den to manage downloads.',
      )}
    </p>
    {#if !__DEN_TV__}
      <button
        type="button"
        class="control"
        data-tv-focus-key="downloads-reload"
        onclick={() => location.reload()}
      >
        {i18n.phrase('Reload')}
      </button>
    {/if}
  </div>
{:else if jobs?.cutoverInProgress}
  <div class="selection-failure" role="status">
    <p>{i18n.phrase('Downloads are temporarily read-only while the server finishes upgrading.')}</p>
  </div>
{:else if !jobs || jobs.availability === 'unavailable'}
  <p class="note">
    {i18n.phrase('Downloads aren’t available on this server yet.')}
  </p>
{:else if jobs.error}
  <div class="selection-failure" role="alert">
    <p>{i18n.phrase(jobs.error)}</p>
    <button
      type="button"
      class="control"
      data-tv-focus-key="downloads-refresh-retry"
      disabled={jobs.loading}
      onclick={() => void jobs.refresh()}
    >
      {i18n.phrase('Try again')}
    </button>
  </div>
{:else if jobs.availability === 'idle' && !list.length}
  <p class="note" role="status">{i18n.phrase('Opening downloads…')}</p>
{:else if !list.length}
  <p class="note">
    {i18n.phrase('No downloads yet. Start a download from any title to see it here.')}
  </p>
{/if}

{#if list.length}
  {#each groups as group (group.title)}
    <section>
      <h2>{i18n.phrase(group.title)}</h2>
      <ul class="grid" data-spatial-grid>
        {#each group.items as row (row.download.key)}
          {@const { download, title } = row}
          <li data-download={download.jobId} data-reference={download.referenceId}>
            <DownloadPosterCard
              {download}
              {title}
              badge={download.fraction !== undefined && download.state === 'active'
                ? `${Math.floor(download.fraction * 100)}%`
                : undefined}
              progress={download.fraction}
              downloadBadge={{ state: jobPhase(download), label: jobHeadline(download) }}
              href={hrefOf(download)}
              menu={false}
              {active}
            />
            <DownloadStatus {download} />
            {#if jobs?.canMutate && (download.canRetry || download.canCancel)}
              <div class="actions">
                {#if download.canRetry}
                  <button
                    type="button"
                    class="control"
                    disabled={busy === download.key}
                    onclick={() => void retryJob(download)}
                  >
                    {i18n.phrase('Retry')}
                  </button>
                {/if}
                {#if download.canCancel}
                  <button
                    type="button"
                    class="control"
                    disabled={busy === download.key}
                    onclick={() => void cancelJob(download, false)}
                  >
                    {i18n.phrase(
                      download.requestKind === 'season' ? 'Cancel episode' : 'Cancel download',
                    )}
                  </button>
                  {#if download.requestKind === 'season'}
                    <button
                      type="button"
                      class="control"
                      disabled={busy === download.key}
                      onclick={() => void cancelJob(download, true)}
                    >
                      {i18n.phrase('Cancel season')}
                    </button>
                  {/if}
                {/if}
              </div>
            {/if}
          </li>
        {/each}
      </ul>
    </section>
  {/each}
{/if}

<style>
  h1 {
    margin: 0 0 8px;
    font-size: 28px;
  }

  .note {
    margin: 0 0 24px;
    color: var(--muted);
  }

  .selection-failure {
    margin: 0 0 24px;
    color: var(--muted);
  }

  .selection-failure p {
    margin: 0 0 8px;
  }

  section + section {
    margin-top: 32px;
  }

  h2 {
    margin: 0 0 14px;
    font-size: 18px;
    font-weight: 600;
  }

  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
    gap: 24px 18px;
    list-style: none;
    margin: 0;
    padding: 0;
  }

  li {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 4px;
  }

  .control {
    align-self: flex-start;
    min-height: 36px;
    padding: 6px 12px;
    border: 1px solid var(--line);
    border-radius: 10px;
    background: #ffffff0c;
    color: var(--fg);
    font-size: 13px;
    cursor: pointer;
  }

  .control:disabled {
    color: var(--muted);
    cursor: default;
  }

  .control:focus-visible {
    outline: var(--ring-width) solid var(--focus-ring);
    outline-offset: 3px;
  }
</style>
