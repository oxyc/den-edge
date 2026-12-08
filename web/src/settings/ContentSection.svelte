<!-- Settings › Content, as on the TV: what's hidden from browsing, which services get shelves, the region, the
     year floor, which warnings and ratings show, the player's subtitle list, and legacy parental controls. Each of the
     TV's pushed screens opens in place here. -->
<script lang="ts">
  import { i18n } from '../lib/i18n.svelte';
  import { onDestroy, tick } from 'svelte';
  import Button from '../components/Button.svelte';
  import PinInput from '../components/PinInput.svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import CheckGrid from './CheckGrid.svelte';
  import { rows } from './rows.svelte';
  import Confirm from './Confirm.svelte';
  import Segmented from './Segmented.svelte';
  import Select from './Select.svelte';
  import SettingRow from './SettingRow.svelte';
  import SettingsSection from './SettingsSection.svelte';
  import Switch from './Switch.svelte';
  import {
    genreEntries,
    LANGUAGES,
    MIN_YEARS,
    MOVIE_GENRES,
    RATING_SOURCES,
    SUBTITLES_PER_LANGUAGE,
    TV_GENRES,
    WARNING_GROUPS,
  } from './catalogs';
  import { GUEST_PICKS } from '../lib/servicePicks';
  import {
    beginServiceDirectoryLoad,
    completeServiceDirectoryLoad,
    contentCountries,
    contentServicesResult,
    failServiceDirectoryLoad,
    matches,
    type Country,
    type Service,
    type ServiceDirectoryLoad,
  } from './services';
  import type { ContentServiceClientPort } from '../lib/contentServiceClient';
  import {
    effectiveServicePicks,
    preferenceChange as change,
    toggled,
    type PreferenceChanges,
    type SettingsPreferences,
  } from './preferences';

  let {
    prefs,
    content,
    pinConfigured,
    disabled,
    save,
    savePin,
    verifyPin,
    personalOnly = false,
    contentPolicy = null,
    role = 'owner',
    onpolicy,
    ownerPin = false,
    pinRemovable = true,
    showProfileLifecycleNotice = false,
  }: {
    prefs: SettingsPreferences;
    /** Worker-owned provider metadata boundary. */
    content: ContentServiceClientPort;
    /** The parental PIN, when one is set. */
    pinConfigured: boolean;
    disabled: boolean;
    save: (changes: PreferenceChanges) => void;
    savePin: (
      current: string | null,
      pin: string | null,
      operationId: string,
    ) => Promise<'saved' | 'incorrect' | 'changed' | 'pending' | 'failed'>;
    verifyPin: (pin: string) => Promise<boolean>;
    personalOnly?: boolean;
    contentPolicy?: {
      readonly maximumAge: number | null;
      readonly unknownRatings: 'allow' | 'block';
    } | null;
    role?: 'owner' | 'kid' | 'visitor';
    /** Present when this Settings may change the profile's own policy (a Kid's, opened with the Owner PIN). */
    onpolicy?: (policy: {
      maximumAge: number | null;
      unknownRatings: 'allow' | 'block';
    }) => Promise<boolean>;
    /** Profile households use Owner-PIN copy and no legacy maturity ceiling, independently of removal eligibility. */
    ownerPin?: boolean;
    /** False while a Kid/Visitor is live or profile topology is unresolved; true for a resolved Owner-only home. */
    pinRemovable?: boolean;
    /** Profile-aware Owner settings disclose the broader lifecycle's browser-primary boundary. */
    showProfileLifecycleNotice?: boolean;
  } = $props();

  const languages = LANGUAGES.map((l) => ({ value: l.code, label: l.name }));
  const regionNames = (() => {
    try {
      return new Intl.DisplayNames(['en'], { type: 'region' });
    } catch {
      return null;
    }
  })();
  /** What Automatic follows: the browser's region, as the TV follows the device's. */
  const deviceRegion = (() => {
    try {
      return new Intl.Locale(navigator.language).region ?? 'US';
    } catch {
      return 'US';
    }
  })();
  const region = $derived(prefs.watchRegion ?? deviceRegion);

  let countries = $state<Country[] | null>(null);
  let countriesFailed = $state(false);
  let countriesRetry = $state(0);
  $effect(() => {
    void countriesRetry;
    countriesFailed = false;
    let gone = false;
    contentCountries(content)
      .then((found) => {
        if (!gone) {
          countries = found;
          countriesFailed = false;
        }
      })
      .catch(() => {
        if (!gone) countriesFailed = true;
      });
    return () => {
      gone = true;
    };
  });
  const countryName = (code: string) =>
    countries?.find((c) => c.code === code)?.name ?? regionNames?.of(code) ?? code;

  // Hidden genres: a genre in both lists shares its id, so hiding it in one hides it in the other.
  const hiddenGenreNames = $derived(
    [
      ...new Set([
        ...[...MOVIE_GENRES, ...TV_GENRES]
          .filter(([id]) => prefs.excludedGenres.includes(id))
          .map(([, name]) => name),
        ...(prefs.hideAnime ? ['Anime'] : []),
      ]),
    ].sort(),
  );
  const genreOptions = (genres: ReadonlyMap<number, string>) =>
    genreEntries(genres).map((e) => ({
      value: e.kind === 'anime' ? ('anime' as const) : e.id,
      label: e.name,
    }));
  function toggleGenre(value: number | 'anime', on: boolean) {
    if (value === 'anime') save(change.hideAnime(on));
    else save(change.excludedGenres(toggled(prefs.excludedGenres, value, on)));
  }

  // My services: one country at a time, as the TV's country screens.
  const servicesOpen = $derived(rows.open.has('my-services'));
  let servicesCountry = $state<string | null>(null);
  const shownCountry = $derived(servicesCountry ?? region);
  let serviceFilter = $state('');
  const directories = new SvelteMap<string, ServiceDirectoryLoad>();
  const directoryKey = (code: string, language = i18n.language) => `${language}:${code}`;
  let serviceRequest = 0;
  function loadServices(code: string, retry = false, language = i18n.language) {
    const key = directoryKey(code, language);
    const current = directories.get(key);
    if (!retry && (current?.status === 'loading' || current?.status === 'ready')) return;
    if (current?.status === 'loading') return;
    const request = ++serviceRequest;
    directories.set(key, beginServiceDirectoryLoad(current, request));
    void contentServicesResult(content, code, retry, language).then(
      (found) => {
        const latest = directories.get(key);
        if (latest) directories.set(key, completeServiceDirectoryLoad(latest, request, found));
      },
      () => {
        const latest = directories.get(key);
        if (latest) directories.set(key, failServiceDirectoryLoad(latest, request));
      },
    );
  }
  $effect(() => {
    const code = shownCountry;
    const language = i18n.language;
    if (!servicesOpen) return;
    const current = directories.get(directoryKey(code, language));
    if (!current) loadServices(code, false, language);
  });
  const directoryLoad = $derived(directories.get(directoryKey(shownCountry)));
  const directory = $derived(directoryLoad?.services ?? []);
  const effectiveServices = $derived(effectiveServicePicks(prefs, GUEST_PICKS));
  const picksByCountry = $derived(
    effectiveServices.reduce(
      (counts, pick) => counts.set(pick.country, (counts.get(pick.country) ?? 0) + 1),
      new Map<string, number>(),
    ),
  );
  const countryGroups = $derived.by(() => {
    const picked = [...picksByCountry]
      .filter(([code]) => code !== region)
      .sort((a, b) => b[1] - a[1]);
    const taken = new Set([region, ...picked.map(([code]) => code)]);
    const count = (code: string) => picksByCountry.get(code) ?? 0;
    return [
      {
        label: 'Your region',
        options: [
          {
            value: region,
            label: i18n.format('content.yourRegion', '{country} (your region){picked}', {
              country: countryName(region),
              picked: count(region) ? ` — ${count(region)} ${i18n.phrase('picked')}` : '',
            }),
          },
        ],
      },
      ...(picked.length
        ? [
            {
              label: 'Countries with picks',
              options: picked.map(([code, n]) => ({
                value: code,
                label: i18n.format('content.regionPicked', '{country} — {count} picked', {
                  country: countryName(code),
                  count: n,
                }),
              })),
            },
          ]
        : []),
      {
        label: 'All countries',
        options: (countries ?? [])
          .filter((c) => !taken.has(c.code))
          .map((c) => ({ value: c.code, label: c.name })),
      },
    ];
  });
  const serviceOptions = $derived(
    directory
      .filter((s) => s.name.toLowerCase().includes(serviceFilter.trim().toLowerCase()))
      .map((s) => ({
        value: s.id,
        label: s.name,
        note:
          s.movies && !s.series
            ? '(movies only)'
            : s.series && !s.movies
              ? '(series only)'
              : undefined,
      })),
  );
  const isPicked = (service: Service, country: string) =>
    effectiveServices.some((p) => p.country === country && matches(service, p.id));
  /** The picks named, where their country's services have loaded; a service from another country says which. */
  const pickNames = $derived(
    effectiveServices
      .flatMap((pick) => {
        const found = directories.get(directoryKey(pick.country))?.services ?? [];
        const service = found.find((s) => matches(s, pick.id));
        if (!service) return [];
        return [pick.country === region ? service.name : `${service.name} (${pick.country})`];
      })
      .sort(),
  );
  function toggleService(id: number, on: boolean) {
    const service = directory.find((s) => s.id === id);
    if (!service) return;
    const country = shownCountry;
    // The first edit materializes the guest defaults. From then on an empty array is an intentional choice,
    // rather than a signal to silently restore those defaults.
    const rest = effectiveServices.filter(
      (p) => !(p.country === country && matches(service, p.id)),
    );
    save(change.services(on ? [...rest, { id: service.id, country }] : rest));
  }

  // The Owner PIN remains after the one-library maturity ceiling retires: it protects leaving a Kid profile and
  // opening Kid Settings. In a legacy library the same editor still protects its old maturity ceiling.
  let unlocked = $state(false);
  let pinEntry = $state('');
  let pinWrong = $state(false);
  let pinBusy = $state(false);
  let pinProblem = $state<string | null>(null);
  let currentPin = $state<string | null>(null);
  let pinGeneration = 0;
  onDestroy(() => {
    pinGeneration += 1;
  });
  let retryPin = $state<{
    current: string | null;
    pin: string | null;
    operationId: string;
  } | null>(null);
  let newPin = $state('');
  let unlockForm = $state<HTMLFormElement>();
  let newPinForm = $state<HTMLFormElement>();
  const canChangeLimit = $derived(!pinConfigured || unlocked);
  const limitLabel = $derived(
    prefs.maturityCeiling === 'pg13' ? 'PG-13' : prefs.maturityCeiling === 'r' ? 'R' : 'None',
  );
  async function unlock() {
    if (pinBusy || !/^\d{4}$/.test(pinEntry)) return;
    const generation = ++pinGeneration;
    const attempted = pinEntry;
    pinBusy = true;
    pinProblem = null;
    try {
      pinWrong = !(pinConfigured && (await verifyPin(attempted)));
      if (generation !== pinGeneration) return;
      if (!pinWrong) {
        currentPin = attempted;
        unlocked = true;
      }
    } catch (error) {
      if (generation !== pinGeneration) return;
      console.warn('den: the Owner PIN could not be checked', error);
      pinProblem = 'Owner PIN couldn’t be checked. Try again.';
    } finally {
      if (generation === pinGeneration) pinBusy = false;
    }
    if (generation !== pinGeneration) return;
    pinEntry = '';
    await tick();
    if (pinWrong || pinProblem)
      requestAnimationFrame(() =>
        unlockForm?.querySelector<HTMLInputElement>('input')?.focus({ preventScroll: true }),
      );
  }
  async function setPin(pin: string | null = newPin) {
    if (pinBusy || (pin !== null && !/^\d{4}$/.test(pin))) return;
    const current = pinConfigured ? currentPin : null;
    if (pinConfigured && current === null) {
      unlocked = false;
      pinProblem = 'Enter your current Owner PIN and try again.';
      await tick();
      unlockForm?.querySelector<HTMLInputElement>('input')?.focus({ preventScroll: true });
      return;
    }
    const retry = retryPin;
    const operationId =
      retry && retry.current === current && retry.pin === pin
        ? retry.operationId
        : crypto.randomUUID();
    const generation = ++pinGeneration;
    pinBusy = true;
    pinProblem = null;
    const result = await savePin(current, pin, operationId);
    if (generation !== pinGeneration) return;
    pinBusy = false;
    if (result === 'saved') {
      newPin = '';
      currentPin = null;
      retryPin = null;
      // PINs stay only for the one authority operation. A later change must authenticate again instead of keeping
      // a four-digit household secret in a long-lived Settings component.
      unlocked = false;
      return;
    }
    if (result === 'failed' || result === 'pending') {
      // An ambiguous lost reply reuses its operation id. A known queued result needs a fresh command on Retry so
      // the authority can refresh and prove durable readback instead of replaying the earlier queued result.
      retryPin = result === 'failed' ? { current, pin, operationId } : null;
      pinProblem =
        result === 'pending'
          ? 'Saved on this device. Reconnect, then try again to confirm every device has it.'
          : 'Couldn’t save that. Check your connection and try again.';
      await tick();
      if (generation !== pinGeneration) return;
      requestAnimationFrame(() =>
        generation === pinGeneration
          ? newPinForm?.querySelector<HTMLInputElement>('input')?.focus({ preventScroll: true })
          : undefined,
      );
      return;
    }
    retryPin = null;
    currentPin = null;
    unlocked = false;
    pinWrong = result === 'incorrect';
    pinProblem =
      result === 'incorrect'
        ? 'Wrong PIN.'
        : 'The Owner PIN or profile state changed. Enter the current PIN and try again.';
    await tick();
    if (generation !== pinGeneration) return;
    requestAnimationFrame(() =>
      generation === pinGeneration
        ? unlockForm?.querySelector<HTMLInputElement>('input')?.focus({ preventScroll: true })
        : undefined,
    );
  }

  const count = (n: number, none: string) => (n ? String(n) : none);
</script>

<SettingsSection
  id="content"
  title="Content"
  footer="Hidden genres, languages, and titles are removed from Home, Browse, and Search. Watched titles you hide stay under Watchlist → Watched."
>
  {#if showProfileLifecycleNotice}
    <SettingRow
      id="profile-lifecycle"
      label={i18n.phrase(
        __DEN_TV__
          ? 'Rename, delete, and Adult profile creation are not available on this TV. They will be managed in Den on the web.'
          : 'Rename, delete, and Adult profile creation are not available yet. They will be managed here in Den on the web.',
      )}
    />
  {/if}
  <SettingRow id="hidden-genres" label="Hidden genres" value={count(hiddenGenreNames.length, '')}>
    <p class="summary">
      <span>
        {hiddenGenreNames.length
          ? `${hiddenGenreNames.length} hidden · ${hiddenGenreNames.join(', ')}`
          : 'None hidden'}
      </span>
      {#if hiddenGenreNames.length}
        <button
          type="button"
          class="link-button"
          {disabled}
          onclick={() => save({ ...change.excludedGenres([]), ...change.hideAnime(false) })}
        >
          Show all
        </button>
      {/if}
    </p>
    <CheckGrid
      legend="Movies"
      options={genreOptions(MOVIE_GENRES)}
      checked={(v) => (v === 'anime' ? prefs.hideAnime : prefs.excludedGenres.includes(v))}
      hide
      {disabled}
      onchange={toggleGenre}
    />
    <CheckGrid
      legend="TV"
      options={genreOptions(TV_GENRES)}
      checked={(v) => (v === 'anime' ? prefs.hideAnime : prefs.excludedGenres.includes(v))}
      hide
      {disabled}
      onchange={toggleGenre}
    />
    <p class="foot">
      Select a genre to hide every title in it. A genre in both lists, like Comedy or Anime, hides
      in both. To hide by original language (e.g. Hindi), use Hidden languages instead.
    </p>
  </SettingRow>

  <SettingRow
    id="hidden-languages"
    label="Hidden languages"
    value={count(prefs.excludedLanguages.length, '')}
  >
    <CheckGrid
      legend="Languages"
      options={languages}
      checked={(code) => prefs.excludedLanguages.includes(code)}
      hide
      {disabled}
      onchange={(code, on) =>
        save(change.excludedLanguages(toggled(prefs.excludedLanguages, code, on)))}
    />
    <p class="foot">
      Select a language to hide every title in it. Hidden titles are filtered out of Home, Movies,
      Series, and Explore.
    </p>
  </SettingRow>

  <!-- Services and region are this profile's own (profiles-v1 §6), so every profile edits them here. -->
  <SettingRow id="my-services" label="My services" value={count(effectiveServices.length, '')}>
    <p class="summary">
      <span>
        {effectiveServices.length
          ? `${effectiveServices.length} service${effectiveServices.length === 1 ? '' : 's'}${pickNames.length ? ` · ${pickNames.join(', ')}` : ''}`
          : 'None selected'}
      </span>
    </p>
    <div class="form">
      <Select
        label="Country"
        value={shownCountry}
        groups={countryGroups}
        boxed
        onchange={(code) => {
          servicesCountry = code;
          serviceFilter = '';
        }}
      />
      <input
        id="service-filter"
        class="field"
        type="search"
        placeholder="Filter {countryName(shownCountry)}’s services"
        aria-label="Filter services"
        bind:value={serviceFilter}
      />
    </div>
    {#if countriesFailed}
      <p class="status bad">
        Couldn’t refresh the country list. Check your TMDB key in Settings.
        <button type="button" class="link-button" onclick={() => (countriesRetry += 1)}>
          Try again
        </button>
      </p>
    {/if}
    {#if directoryLoad?.status === 'failed' || directoryLoad?.status === 'partial'}
      <p class="status bad">
        {directoryLoad.status === 'partial'
          ? `Some of ${countryName(shownCountry)}’s services couldn’t be loaded.`
          : `Couldn’t load ${countryName(shownCountry)}’s services.`}
        <button type="button" class="link-button" onclick={() => loadServices(shownCountry, true)}>
          Try again
        </button>
      </p>
    {/if}
    {#if !directoryLoad || (directoryLoad.status === 'loading' && !directory.length)}
      <p class="status">Loading services…</p>
    {:else if directory.length}
      <CheckGrid
        legend="{countryName(shownCountry)} · most prominent first"
        options={serviceOptions}
        checked={(id) => {
          const service = directory.find((s) => s.id === id);
          return !!service && isPicked(service, shownCountry);
        }}
        wide
        {disabled}
        onchange={toggleService}
      />
    {:else if directoryLoad.status === 'ready'}
      <p class="status">No services listed for {countryName(shownCountry)}</p>
    {/if}
    <p class="foot">
      Services are licensed per country, so pick them by country. Each becomes a brand tile on Home,
      opening that country’s catalogue. Every pick shares the one shelf, and a tile says which
      country it is for when you have picked the same service twice. The “where to watch” badges on
      individual titles still follow your own region.
    </p>
    <p class="foot">Streaming availability by JustWatch.</p>
  </SettingRow>

  <SettingRow id="region" label="Region">
    {#snippet control()}
      <Select
        labelledby="region-label"
        value={prefs.watchRegion ?? ''}
        options={[
          {
            value: '',
            label: i18n.format('content.automaticRegion', 'Automatic ({country})', {
              country: countryName(deviceRegion),
            }),
          },
          ...(countries ?? []).map((c) => ({ value: c.code, label: c.name })),
          ...(prefs.watchRegion && !countries?.some((c) => c.code === prefs.watchRegion)
            ? [{ value: prefs.watchRegion, label: countryName(prefs.watchRegion) }]
            : []),
        ]}
        {disabled}
        onchange={(code) => save(change.watchRegion(code || undefined))}
      />
    {/snippet}
  </SettingRow>

  <SettingRow id="minimum-year" label="Minimum year">
    {#snippet control()}
      <Select
        labelledby="minimum-year-label"
        value={String(prefs.minReleaseYear ?? '')}
        options={MIN_YEARS.map((o) => ({ value: String(o.year ?? ''), label: o.label }))}
        {disabled}
        onchange={(year) => save(change.minReleaseYear(year ? Number(year) : undefined))}
      />
    {/snippet}
  </SettingRow>

  <SettingRow
    id="content-warnings"
    label="Content warnings"
    value={count(prefs.shownWarnings.length, 'All')}
  >
    <p class="summary">
      <span>
        {prefs.shownWarnings.length
          ? `${prefs.shownWarnings.length} shown · ${[...prefs.shownWarnings].sort().join(', ')}`
          : 'All confirmed warnings show'}
      </span>
      {#if prefs.shownWarnings.length}
        <button
          type="button"
          class="link-button"
          {disabled}
          onclick={() => save(change.shownWarnings([]))}
        >
          Show all
        </button>
      {/if}
    </p>
    <div class="warning-groups">
      {#each WARNING_GROUPS as group (group.name)}
        <CheckGrid
          legend={group.name}
          options={group.categories.map((c) => ({ value: c, label: c }))}
          checked={(c) => prefs.shownWarnings.includes(c)}
          stacked
          {disabled}
          onchange={(c, on) => save(change.shownWarnings(toggled(prefs.shownWarnings, c, on)))}
        />
      {/each}
    </div>
    <p class="foot">
      Which warnings show on detail pages. Leave everything off to show every confirmed warning;
      pick some to see only those.
    </p>
  </SettingRow>

  <SettingRow
    id="visible-subtitle-languages"
    label="Visible subtitle languages"
    value={count(prefs.shownSubtitleLanguages.length, 'All')}
  >
    <CheckGrid
      legend="Languages"
      options={languages}
      checked={(code) => prefs.shownSubtitleLanguages.includes(code)}
      {disabled}
      onchange={(code, on) =>
        save(change.shownSubtitleLanguages(toggled(prefs.shownSubtitleLanguages, code, on)))}
    />
    <p class="foot">
      Show only the selected subtitle languages in the player. Select none to show every language a
      title offers.
    </p>
  </SettingRow>

  <SettingRow id="subtitles-per-language" label="Subtitles per language">
    {#snippet control()}
      <Segmented
        name="subtitles-per-language"
        labelledby="subtitles-per-language-label"
        options={SUBTITLES_PER_LANGUAGE.map((o) => ({ value: o.count, label: o.label }))}
        value={prefs.subtitlesPerLanguage}
        {disabled}
        onchange={(n) => save(change.subtitlesPerLanguage(n))}
      />
    {/snippet}
  </SettingRow>

  <SettingRow id="hide-watched" label="Hide watched">
    {#snippet control()}
      <Switch
        labelledby="hide-watched-label"
        checked={prefs.hideWatched}
        {disabled}
        onchange={(on) => save(change.hideWatched(on))}
      />
    {/snippet}
  </SettingRow>

  <SettingRow
    id="ratings-shown"
    label="Ratings shown"
    value="{prefs.ratingSources.length} of {RATING_SOURCES.length}"
  >
    <CheckGrid
      legend="Sources"
      options={RATING_SOURCES.map((s) => ({ value: s.id, label: s.name }))}
      checked={(id) => (prefs.ratingSources as readonly string[]).includes(id)}
      stacked
      {disabled}
      onchange={(id, on) => save(change.ratingSources(toggled(prefs.ratingSources, id, on)))}
    />
    <p class="foot">
      Choose which ratings show on detail pages. Cards identify TMDB and Atlas IMDb scores.
    </p>
  </SettingRow>

  {#if personalOnly && onpolicy && contentPolicy}
    {@const policy = contentPolicy}
    <SettingRow id="profile-age-limit" label="Age limit">
      {#snippet control()}
        <Select
          labelledby="profile-age-limit-label"
          value={String(policy.maximumAge ?? '')}
          options={[
            { value: '', label: 'No age limit' },
            ...[
              ...new Set([
                0,
                3,
                6,
                8,
                10,
                12,
                13,
                15,
                16,
                18,
                ...(policy.maximumAge === null ? [] : [policy.maximumAge]),
              ]),
            ]
              .sort((a, b) => a - b)
              .map((age) => ({
                value: String(age),
                label: i18n.format('content.upToAge', 'Up to age {age}', { age }),
              })),
          ]}
          {disabled}
          onchange={(age) =>
            void onpolicy({
              maximumAge: age === '' ? null : Number(age),
              unknownRatings: policy.unknownRatings,
            })}
        />
      {/snippet}
    </SettingRow>

    <SettingRow id="profile-hide-unrated" label="Hide unrated titles">
      {#snippet control()}
        <Switch
          labelledby="profile-hide-unrated-label"
          checked={policy.unknownRatings === 'block'}
          {disabled}
          onchange={(hide) =>
            void onpolicy({
              maximumAge: policy.maximumAge,
              unknownRatings: hide ? 'block' : 'allow',
            })}
        />
      {/snippet}
    </SettingRow>
  {:else if personalOnly}
    <SettingRow
      id="profile-policy"
      label="Content limit"
      value={contentPolicy?.maximumAge === null
        ? 'No age limit'
        : contentPolicy?.maximumAge !== undefined
          ? `Up to age ${contentPolicy.maximumAge}`
          : 'Managed by Owner'}
    >
      <p class="foot">
        {role === 'kid'
          ? 'Only Owner can change this profile’s age limit and unrated-title policy.'
          : 'Visitor follows the content policy chosen by Owner.'}
      </p>
    </SettingRow>
  {:else}
    <SettingRow
      id={ownerPin ? 'owner-pin' : 'parental-controls'}
      label={ownerPin ? 'Owner PIN' : 'Parental controls'}
      value={ownerPin ? (pinConfigured ? 'Set' : 'Not set') : limitLabel}
    >
      {#if !ownerPin}
        <h3 id="maturity-ceiling">Maturity ceiling</h3>
        <Segmented
          name="maturity-ceiling"
          labelledby="maturity-ceiling"
          options={[
            { value: 'none', label: 'None' },
            { value: 'pg13', label: 'PG-13' },
            { value: 'r', label: 'R' },
          ]}
          value={prefs.maturityCeiling ?? 'none'}
          disabled={disabled || !canChangeLimit}
          onchange={(v) => save(change.maturityCeiling(v === 'pg13' || v === 'r' ? v : undefined))}
        />
      {/if}
      {#if pinConfigured && !unlocked}
        <form
          bind:this={unlockForm}
          class="form"
          onsubmit={(event) => {
            event.preventDefault();
            unlock();
          }}
        >
          <PinInput
            id="parental-pin"
            label={ownerPin ? 'Owner PIN' : 'Parental PIN'}
            bind:value={pinEntry}
            invalid={pinWrong}
            onvalue={() => {
              pinWrong = false;
              pinProblem = null;
            }}
            oncomplete={() => void unlock()}
          />
          <Button
            type="submit"
            variant="primary"
            label={pinBusy ? 'Checking…' : ownerPin ? 'Continue' : 'Unlock'}
            busy={pinBusy}
            disabled={pinBusy || pinEntry.length < 4}
          />
        </form>
        {#if pinProblem}
          <p class="status bad" role="alert">{i18n.phrase(pinProblem)}</p>
        {:else if pinWrong}
          <p class="status bad" role="alert">{i18n.phrase('Wrong PIN.')}</p>
        {/if}
        <p class="foot">
          {ownerPin
            ? 'Enter your current Owner PIN to change it.'
            : 'A PIN protects the maturity ceiling. Enter it to change the ceiling.'}
        </p>
      {:else}
        <h3>{pinConfigured ? 'Change PIN' : 'PIN'}</h3>
        <form
          bind:this={newPinForm}
          class="form"
          onsubmit={(event) => {
            event.preventDefault();
            void setPin();
          }}
        >
          <PinInput
            id="new-parental-pin"
            label={pinConfigured
              ? ownerPin
                ? 'New Owner PIN'
                : 'New parental PIN'
              : ownerPin
                ? 'Set an Owner PIN'
                : 'Set a parental PIN'}
            bind:value={newPin}
            autocomplete="new-password"
            oncomplete={() => void setPin()}
          />
          <Button
            type="submit"
            variant="primary"
            label={pinBusy
              ? 'Saving…'
              : retryPin
                ? 'Try again'
                : pinConfigured
                  ? 'Change PIN'
                  : 'Set PIN'}
            busy={pinBusy}
            disabled={disabled || pinBusy || !/^\d{4}$/.test(newPin)}
          />
          {#if pinConfigured && pinRemovable}
            <Confirm
              label="Remove PIN"
              question={ownerPin ? 'Remove the Owner PIN?' : 'Remove the parental PIN?'}
              detail={ownerPin
                ? 'This household will no longer require a PIN to open Owner settings.'
                : 'Anyone could then change the maturity ceiling, on every device.'}
              confirmLabel="Remove"
              disabled={disabled || pinBusy}
              onconfirm={() => void setPin(null)}
            />
          {/if}
        </form>
        {#if pinProblem}<p class="status bad" role="alert">{i18n.phrase(pinProblem)}</p>{/if}
        <p class="foot">
          {ownerPin
            ? 'The Owner PIN protects leaving a Kid profile and opens Kid Settings.'
            : 'A PIN protects the maturity ceiling. It reaches your Apple TVs through your library, and a looser ceiling set here waits on each Apple TV until someone enters the PIN there.'}
        </p>
      {/if}
    </SettingRow>
  {/if}
</SettingsSection>

<style>
  /* Ten short groups as columns of lists, the way the TV lists each group under its heading. */
  .warning-groups {
    margin-top: 8px;
    columns: 200px;
    column-gap: 24px;
  }
</style>
