<!-- Settings › About, as on the TV: the Terms of Use and the credits the data's terms ask for — Den's own
     sources first, then each addon's, as its manifest names them (den-spec attribution-v1). -->
<script lang="ts">
  import { i18n } from '../lib/i18n.svelte';
  import SettingRow from './SettingRow.svelte';
  import SettingsSection from './SettingsSection.svelte';
  import { linkParts, type Credit } from './credits';
  import tmdbLogo from '../assets/tmdb-logo.svg';

  let {
    credits,
  }: {
    /** What the installed addons credit, in their order. */
    credits: readonly Credit[];
  } = $props();

  /** `TermsView`, word for word. */
  const TERMS: readonly (readonly [string, string])[] = [
    [
      'Den is a neutral media player.',
      'Den plays your own media servers (Jellyfin / Plex) and discovers titles via TMDB. It ships no content and no sources of its own.',
    ],
    [
      'Addons are user-added.',
      'Den implements a neutral addon protocol. It bundles, presets, and recommends no addons. Any addon is one you add yourself by entering its URL.',
    ],
    [
      'Den does not review or endorse addons.',
      'Addons are third-party services Den neither operates nor vets. Den simply plays a stream URL that a user-added addon returns.',
    ],
    [
      'Addon developers and users are responsible for content.',
      'Addons must not facilitate access to content you are not authorized to access. You are responsible for ensuring your use complies with applicable law and the rights of content owners.',
    ],
  ];

  /** What this server keeps about a visitor, as its code and SECURITY.md's threat model describe it. */
  const PRIVACY: readonly (readonly [string, string])[] = [
    [
      'Your library is encrypted before it arrives.',
      'What you watch, rate and save, your backups and your messages are sealed on your own devices. This server stores them without being able to read them; it sees only their size and when they change.',
    ],
    [
      'Pairing and sharing keep small records.',
      'Pairing codes, recovery codes and guest invites are kept so devices can join a library and guests can use it. Your library key stays in your browser or device.',
    ],
    [
      'Title data is kept per title, not per person.',
      'Ratings (OMDb), content warnings (DoesTheDogDie.com) and title details (TMDB) are fetched by this server and kept by title, so no record says who looked something up. Content warnings are kept for at most 30 days.',
    ],
    [
      'Logs are brief and short-lived.',
      'Each request leaves one log line, held in memory and lost when the server restarts; a playback report names what was played. Error reports from the app carry no personal details and are only logged.',
    ],
    [
      'No ads or analytics.',
      'Den has no advertising or analytics trackers. Posters load from TMDB and some trailers from YouTube, whose servers see your address when they do.',
    ],
  ];

  /**
   * The sources Den calls itself. Ratings and content warnings are credited whatever the keys say, since den-edge
   * serves the ones it keeps to the app's users: OMDb's under the licence its data carries, doesthedogdie's in the
   * wording its API terms require (§6), and SkipDB's skip segments under its ODbL 1.0 attribution.
   */
  const own: Credit[] = [
    {
      text: 'Ratings by OMDb, licensed CC BY-NC 4.0.',
      link: 'OMDb',
      url: 'https://www.omdbapi.com',
    },
    {
      text: 'Content warnings: Powered by DoesTheDogDie.com',
      link: 'Powered by DoesTheDogDie.com',
      url: 'https://www.doesthedogdie.com',
    },
    {
      text: 'Skip segments from SkipDB (ODbL 1.0)',
      link: 'SkipDB (ODbL 1.0)',
      url: 'https://skipdb.tv/license',
    },
  ];
</script>

<SettingsSection id="about" title="About">
  <SettingRow id="terms" label="Terms of Use">
    {#each TERMS as [heading, body] (heading)}
      <h3>{i18n.phrase(heading)}</h3>
      <p class="term">{i18n.phrase(body)}</p>
    {/each}
  </SettingRow>
  <SettingRow id="privacy" label="Privacy">
    {#each PRIVACY as [heading, body] (heading)}
      <h3>{i18n.phrase(heading)}</h3>
      <p class="term">{i18n.phrase(body)}</p>
    {/each}
  </SettingRow>
  <SettingRow id="report" label="Report a problem">
    <p class="term">
      {i18n.phrase('Report abuse, wrong data or anything else that is not right on')}
      <a href="https://github.com/oxyc/den-edge/issues" target="_blank" rel="noreferrer noopener">
        GitHub
      </a>. {i18n.phrase('Report a security issue privately through')}
      <a
        href="https://github.com/oxyc/den-edge/security/advisories/new"
        target="_blank"
        rel="noreferrer noopener"
      >
        {i18n.phrase('a security advisory')}
      </a>.
    </p>
  </SettingRow>
</SettingsSection>

<!-- TMDB's terms require its credit and logo wherever its data is shown; every other source's statement is as its
     addon words it, shown as text. -->
<div class="credits">
  <a
    class="tmdb"
    href="https://www.themoviedb.org"
    target="_blank"
    rel="noreferrer noopener"
    aria-label="The Movie Database (TMDB)"
  >
    <img src={tmdbLogo} alt="" width="170" height="14" />
  </a>
  <p>
    This product uses TMDB and the TMDB APIs but is not endorsed, certified, or otherwise approved
    by TMDB. <a href="https://www.themoviedb.org" target="_blank" rel="noreferrer noopener">
      themoviedb.org
    </a>
  </p>
  {#each [...own, ...credits] as credit (credit.text)}
    {@const parts = linkParts(credit)}
    <p>
      {#if parts}{parts.before}<a href={credit.url} target="_blank" rel="noreferrer noopener">
          {parts.link}
        </a>{parts.after}{:else}{credit.text}{/if}
    </p>
  {/each}
</div>

<style>
  h3 {
    margin: 16px 0 4px;
    font-size: 15px;
  }

  .term {
    margin: 0;
    color: var(--muted);
    font-size: 14px;
  }

  .credits {
    margin: -24px 16px 40px;
    color: var(--muted);
    font-size: 13px;
  }

  .credits p {
    margin: 0 0 10px;
  }

  /* TMDB's logo, as its terms ask for beside the credit, at the height the TV app draws it relative to its text. */
  .tmdb {
    display: inline-block;
    margin: 6px 0 10px;
  }

  .tmdb img {
    display: block;
    block-size: 14px;
    inline-size: auto;
  }
</style>
