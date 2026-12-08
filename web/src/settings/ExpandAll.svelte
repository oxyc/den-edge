<!-- Opens every row that opens, in one section or on the whole page, and closes them again: a quiet word beside the
     heading, named for what it does next. Absent where nothing opens. -->
<script lang="ts">
  import { rows } from './rows.svelte';
  import { i18n } from '../lib/i18n.svelte';

  let { section, label }: { section?: string; label: string } = $props();

  const allOpen = $derived(rows.allOpen(section));
  const action = $derived(allOpen ? 'Collapse all' : 'Expand all');
</script>

{#if !__DEN_TV__ && rows.any(section)}
  <button
    type="button"
    class="expand-all"
    aria-label={i18n.format(
      allOpen ? 'settings.collapseAllIn' : 'settings.expandAllIn',
      allOpen ? 'Collapse all in {value}' : 'Expand all in {value}',
      { value: label },
    )}
    onclick={() => rows.setAll(!allOpen, section)}
  >
    {i18n.phrase(action)}
  </button>
{/if}

<style>
  .expand-all {
    flex-shrink: 0;
    padding: 4px 6px;
    border: 0;
    border-radius: 6px;
    background: none;
    color: var(--muted);
    font: inherit;
    font-size: 13px;
    font-weight: 500;
    white-space: nowrap;
    cursor: pointer;
  }

  .expand-all:hover {
    color: var(--fg);
  }

  .expand-all:focus-visible {
    outline: var(--ring-width) solid var(--focus-ring);
  }
</style>
