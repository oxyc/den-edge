<!-- Neutral Hearth job status: state headline and coarse byte progress only (no provider telemetry). -->
<script lang="ts">
  import type { HearthDownloadItem } from '../lib/hearthJobs';
  import { jobFacts, jobHeadline, jobTrouble } from '../lib/downloadStatus';

  let { download }: { download: HearthDownloadItem } = $props();

  const lines = $derived(jobFacts(download));
</script>

<div class="download-status">
  <p class="headline" class:trouble={jobTrouble(download)} role="status">
    {jobHeadline(download)}
  </p>
  {#if lines.length}<p>{lines.join(' · ')}</p>{/if}
</div>

<style>
  .download-status p {
    margin: 2px 0 0;
    color: var(--muted);
    font-size: 13px;
    line-height: 1.4;
    overflow-wrap: anywhere;
  }

  .download-status .headline {
    color: var(--fg);
  }

  .download-status .headline.trouble {
    color: #ffc177;
  }
</style>
