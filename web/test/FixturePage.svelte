<script lang="ts">
  import type { Route } from '../src/lib/route';
  import { navigate } from '../src/lib/navigation';
  import { nameTab } from '../src/lib/tabName.svelte';
  let { route, active }: { route: Route; active: boolean } = $props();
  // Title 13 fails to render the first time it is drawn, as a page with a bug would.
  const failing = (window as unknown as { failedOnce?: boolean }).failedOnce !== true;
  function fail(): string {
    (window as unknown as { failedOnce?: boolean }).failedOnce = true;
    throw new Error('title 13 failed');
  }
  // A title names itself as Detail does, once it has "loaded".
  let loaded = $state(false);
  setTimeout(() => (loaded = true), 30);
  nameTab(() => (active && loaded && route.page === 'title' ? `Title ${route.id}` : null));
  let query = $state('');
  let count = $state(6);
</script>

<section
  style="padding-top:80px"
  data-page={route.page}
  data-route-id={route.page === 'title' || route.page === 'person' ? route.id : undefined}
  data-route-play={route.page === 'title' && route.play ? 'true' : undefined}
>
  <h1>{route.page === 'title' && route.id === 13 && failing ? fail() : route.page}</h1>
  <input aria-label="Search" bind:value={query} />
  <button onclick={() => (count += 6)}>Load more</button>
  <div class="rail" style="display:flex;width:100%;overflow-x:auto;height:120px;">
    {#each Array(count) as _, i (i)}<div style="flex:0 0 200px">{i}</div>{/each}
  </div>
  <p data-count>{count}</p>
  <div style="height:900px"></div>
  <a href="/tv/1399">Details</a>
  <button onclick={() => navigate('/person/287')}>Person</button>
  <div style="height:1500px"></div>
</section>
