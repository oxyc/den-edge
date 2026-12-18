<script lang="ts">
  import { i18n } from '../lib/i18n.svelte';
  import type { SourceTier } from '../lib/sourceAvailability';

  /** A source's availability tier: a three-bar signal and its word, as one labelled image. */
  let { tier }: { tier: SourceTier } = $props();
  const WORDS: Record<SourceTier, string> = {
    instant: 'Instant',
    strong: 'Strong',
    fair: 'Fair',
    weak: 'Weak',
    unavailable: 'Unavailable',
  };
  const BARS: Record<SourceTier, number> = {
    instant: 3,
    strong: 3,
    fair: 2,
    weak: 1,
    unavailable: 0,
  };
  const word = $derived(i18n.phrase(WORDS[tier]));
</script>

<span
  class="tier"
  class:instant={tier === 'instant'}
  class:unavailable={tier === 'unavailable'}
  role="img"
  aria-label={i18n.format('sources.availability', 'Availability: {tier}', { tier: word })}
  data-tier={tier}
  data-bars={BARS[tier]}
>
  <svg viewBox="0 0 12 10" width="12" height="10" aria-hidden="true">
    {#each [1, 2, 3] as bar (bar)}
      <rect
        x={(bar - 1) * 4.5}
        y={10 - bar * 3.33}
        width="3"
        height={bar * 3.33}
        rx="0.75"
        class:on={bar <= BARS[tier]}
      />
    {/each}
  </svg>
  <span aria-hidden="true">{word}</span>
</span>

<style>
  .tier {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    color: var(--muted);
    font-size: 13px;
    white-space: nowrap;
  }

  .tier.instant {
    color: var(--accent);
  }

  .tier.unavailable {
    opacity: 0.7;
  }

  rect {
    fill: currentcolor;
    opacity: 0.25;
  }

  rect.on {
    opacity: 1;
  }
</style>
