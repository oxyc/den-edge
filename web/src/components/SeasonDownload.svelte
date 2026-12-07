<script lang="ts">
  import { i18n } from '../lib/i18n.svelte';
  import DetailIcon from './DetailIcon.svelte';
  import ActionMenu from './ActionMenu.svelte';
  import {
    HearthJobsCutoverInProgressError,
    HearthJobsUpdateRequiredError,
  } from '../lib/hearthJobs';
  import type { HearthJobsStore } from '../lib/hearthJobs.svelte';
  import { downloadSeason, type SeasonTitle } from '../lib/seasonDownloads.svelte';
  import type { MenuItem } from '../lib/titleActions';

  let {
    title,
    season,
    disabled = false,
    compact = false,
    choices = [],
    jobs,
    allowed = async () => true,
  }: {
    title: SeasonTitle;
    season: number;
    disabled?: boolean;
    /** Beside the season tabs: the icon alone, since the tab it sits next to already says which season. */
    compact?: boolean;
    /** TV detail actions ask which season explicitly instead of inheriting the focused episode tab. */
    choices?: { number: number; name: string }[];
    jobs: HearthJobsStore;
    /** The active profile's policy check, asked again where the download starts. */
    allowed?: () => Promise<boolean>;
  } = $props();

  let submittingSeason = $state<number>();
  let status = $state('');
  let observer: AbortController | undefined;

  $effect(() => {
    void `${title.id}:${season}`;
    return () => observer?.abort();
  });

  async function start(target = season) {
    if (!jobs.canMutate) return;
    if (!(await allowed())) {
      status = 'This title isn’t available on this profile.';
      return;
    }
    observer?.abort();
    observer = new AbortController();
    submittingSeason = target;
    status = '';
    try {
      await downloadSeason(jobs, title.id, target, observer.signal);
      if (observer.signal.aborted) return;
      const items = jobs.itemsForSeason(title.id, target);
      if (items.length > 0) {
        const ready = items.filter((item) => item.state === 'completed').length;
        const waiting = items.filter((item) => item.state === 'wanted').length;
        const queued = items.length - ready - waiting;
        const parts = [];
        if (queued > 0) parts.push(`${queued} queued`);
        if (ready > 0) parts.push(`${ready} already ready`);
        if (waiting > 0) parts.push(`${waiting} waiting for a release`);
        status = parts.join(' · ') || `Season ${target} queued.`;
      } else {
        status = `Season ${target} queued.`;
      }
    } catch (error) {
      if (observer.signal.aborted) return;
      if (error instanceof HearthJobsUpdateRequiredError) {
        status = 'Reload Den to start downloads.';
      } else if (error instanceof HearthJobsCutoverInProgressError) {
        status = 'Downloads are temporarily read-only while the server upgrades.';
      } else {
        status = `Couldn’t start season ${target} download. Try again.`;
      }
    } finally {
      submittingSeason = undefined;
    }
  }

  const label = $derived(choices.length ? 'Download a season' : `Download season ${season}`);
  const running = $derived(
    submittingSeason !== undefined ? `Starting season ${submittingSeason}…` : '',
  );
  const pickerItems = $derived<MenuItem[]>(
    choices.map(({ number, name }) => ({
      kind: 'item',
      label: name,
      disabled: disabled || submittingSeason !== undefined || !jobs.canMutate,
      onselect: () => void start(number),
    })),
  );
</script>

<div class="download" class:compact class:picker={choices.length > 0}>
  {#if choices.length}
    <ActionMenu
      items={pickerItems}
      label={running || label}
      heading="Download"
      triggerClass="den-button den-button-secondary den-button-large season-download-trigger"
      glyph={downloadLabel}
    />
  {:else}
    <button
      disabled={disabled || submittingSeason !== undefined || !jobs.canMutate}
      aria-label={compact && !running ? label : undefined}
      title={running ? undefined : label}
      onclick={() => void start()}
    >
      <DetailIcon name="download" />{#if running}{running}{:else if !compact}Download season {season}{/if}
    </button>
  {/if}
  {#if status}<p role="status">{i18n.phrase(status)}</p>{/if}
</div>

{#snippet downloadLabel()}
  <DetailIcon name="download" /><span>{running || 'Download'}</span>
{/snippet}

<style>
  .download {
    margin: 20px 0;
  }

  button {
    display: flex;
    align-items: center;
    gap: 10px;
    min-height: 44px;
    padding: 8px 16px;
    border: 1px solid var(--line);
    border-radius: 12px;
    color: var(--fg);
    background: #ffffff0c;
    cursor: pointer;
  }

  button:disabled {
    color: var(--muted);
    cursor: default;
  }

  button:focus-visible {
    outline: var(--ring-width) solid var(--focus-ring);
    outline-offset: 3px;
  }

  p {
    font-size: 13px;
    color: var(--muted);
  }

  .compact {
    display: flex;
    align-items: center;
    gap: 10px;
    margin: 0;
  }

  .picker {
    display: flex;
    flex: none;
    align-items: center;
    gap: 10px;
    margin: 0;
  }

  .download :global(.season-download-trigger) {
    display: inline-flex;
    flex-direction: row;
    align-items: center;
    gap: 10px;
    width: auto;
    min-width: max-content;
    padding: 0 22px;
    border: 1px solid rgb(255 255 255 / 0.14);
    background: rgb(255 255 255 / 0.08);
    font-weight: 600;
    white-space: nowrap;
  }

  .compact button {
    padding: 8px;
    border: 0;
    background: none;
    color: var(--muted);
  }

  :global(.season-download-trigger[aria-expanded='true']) {
    border-color: var(--fg);
  }

  .compact button:focus-visible {
    color: var(--fg);
  }

  .compact button:hover:not(:disabled) {
    color: var(--fg);
  }
</style>
