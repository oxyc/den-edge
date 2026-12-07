<script lang="ts">
  // Hearth durable-jobs fixture (`hearth-jobs-v1`): exercises real `DownloadsPage`, `SeasonDownload`,
  // `Detail`, `TitleSources`, and `HearthJobsStore` against a test-intercepted `/den/cfg/jobs` server.
  import Detail from '../src/components/Detail.svelte';
  import DownloadsPage from '../src/components/DownloadsPage.svelte';
  import SeasonDownload from '../src/components/SeasonDownload.svelte';
  import '../src/app.css';
  import { HearthJobsStore } from '../src/lib/hearthJobs.svelte';
  import { testLog } from '../src/lib/downloadTestLog';
  import { fixtureLibraryService } from './libraryService';
  import { fixtureContentServiceContext } from './contentService';

  const params = new URLSearchParams(location.search);
  const requestedPage = params.get('page');
  const page =
    requestedPage === 'downloads' || requestedPage === 'season' ? requestedPage : 'title';
  const noop = () => {};
  const content = fixtureContentServiceContext();
  const source = (filename: string, url: string, label: string) => ({
    filename,
    url,
    label,
    cached: false,
    seeders: 10,
    badges: ['1080p'],
    languages: [],
    probed: true,
    identity: filename.toLowerCase(),
    attributes: { resolution: '1080p', cached: false, seeders: 10 },
  });

  const jobs = new HearthJobsStore();
  jobs.configure('/den/cfg/jobs', () => ({
    interfaceLocale: 'en-US',
    profileId: 'owner',
    contentPolicy: { maximumAge: null, unknownRatings: 'allow', revision: 'p1' },
    kidApprovals: [],
  }));

  (
    window as unknown as {
      downloadsFixture: {
        refresh: () => Promise<unknown>;
      };
    }
  ).downloadsFixture = {
    refresh: () => jobs.refresh(),
  };

  const library = fixtureLibraryService({
    log: testLog().log,
    effects: {
      resolve: async () => ({
        sources: [
          source('first.mkv', '/scout/p/first', 'First release'),
          source('second.mkv', '/scout/p/second', 'Second release'),
        ],
      }),
    },
  });
</script>

<main style="padding:100px 20px">
  {#if page === 'downloads'}
    <DownloadsPage {jobs} />
  {:else if page === 'season'}
    <SeasonDownload
      title={{ type: 'tv', id: 70742, title: 'Rebecka Martinsson' }}
      season={2}
      {jobs}
    />
    <DownloadsPage {jobs} />
  {:else}
    <Detail
      {content}
      ref={{ type: 'movie', id: 42 }}
      scout={{ install: 'http://den.invalid/cfg', base: '/den/cfg', jobs: '/den/cfg/jobs' }}
      routes={{ den: [{ url: 'http://den.invalid' }] }}
      row={undefined}
      episodes={new Map()}
      busy={false}
      failure={null}
      notice={null}
      model={library.model}
      {jobs}
      onwatchlist={noop}
      onseen={noop}
      onreact={noop}
      onplay={noop}
      tvs={[{ id: 'aaaa000000000001', name: 'Living room', play: 'A'.repeat(43) }]}
      onepisode={noop}
    />
  {/if}
</main>
