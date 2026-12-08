<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import ProfileOwnerGate from '../src/components/ProfileOwnerGate.svelte';
  import ProfileSwitcher from '../src/components/ProfileSwitcher.svelte';
  import MobileProfileRow from '../src/components/MobileProfileRow.svelte';
  import NavigationBar from '../src/components/NavigationBar.svelte';
  import ProfileSettings from '../src/ProfileSettings.svelte';
  import ContentSection from '../src/settings/ContentSection.svelte';
  import KidTitleAccessDialog from '../src/components/KidTitleAccessDialog.svelte';
  import type { Title } from '../src/lib/library';
  import { HouseholdSession } from '../src/lib/householdSession.svelte';
  import type {
    LibraryModel,
    LibraryModelLease,
    LibraryModelSnapshot,
  } from '../src/lib/libraryModel.svelte';
  import { LibraryServiceError } from '../src/lib/libraryServiceClient';
  import type { ConnectionsView } from '../src/lib/libraryServiceProtocol';
  import { legacyProfileIdentity, profileId, profileSessionKey } from '../src/lib/profileIdentity';
  import { scopeRecentSearches } from '../src/lib/recentSearches';
  import { parseRoute } from '../src/lib/route';
  import {
    ProfileModeCoordinator,
    previewProfileDirectory,
    profilesCapability,
    type ProfilesCapability,
  } from '../src/lib/profileModeCoordinator.svelte';
  import { ProfileSession } from '../src/lib/profileSession.svelte';
  import type {
    VisitorActivityLock,
    VisitorProfileSession,
  } from '../src/lib/visitorProfileSession.svelte';
  import { setInterfaceLanguage } from '../src/lib/i18n.svelte';

  const params = new URLSearchParams(location.search);
  let ownerPin = params.get('pin') === 'none' ? null : '1234';
  const configured = ownerPin !== null;
  const connectionsMode = params.get('connections');
  const connectionFailures = Number(
    params.get('connectionFailures') ?? (connectionsMode === 'repeat' ? 1 : 0),
  );
  let pinChecks = 0;
  let createRequests = 0;
  let createAcknowledgements = 0;
  let createFailures = 0;
  let titleApprovalRequests = 0;
  let titleApprovalFailures = 0;
  let resumedCreate = false;
  let resumeAttempts = 0;
  let releaseHeldCreate: (() => void) | null = null;
  let releaseHeldTitleApproval: (() => void) | null = null;
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- Test-only durable receipt store; UI observes counters.
  const createReceipts = new Map<
    string,
    { profile: string; name: string; maximumAge: number; receipt: string }
  >();
  let releaseHeldPin: ((matches: boolean) => void) | null = null;
  let failNextPreferenceSave = false;
  const preferenceFailureStorage: Storage = {
    get length() {
      return localStorage.length;
    },
    clear: () => localStorage.clear(),
    getItem: (key) => localStorage.getItem(key),
    key: (index) => localStorage.key(index),
    removeItem: (key) => localStorage.removeItem(key),
    setItem(key, value) {
      if (failNextPreferenceSave && key.startsWith('den.profile.preferences.preview.v1:')) {
        failNextPreferenceSave = false;
        throw new Error('fixture profile preference write refused');
      }
      localStorage.setItem(key, value);
    },
  };
  const profileStorage = params.has('preferenceRetry') ? preferenceFailureStorage : localStorage;
  if (params.has('orphan'))
    localStorage.setItem(
      'den.profile.visitor.v1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:activity',
      JSON.stringify({ retained: true }),
    );
  let connectionSubscriptions = $state(1);
  let connectionRetries = 0;
  let connectionReleases = 0;
  let connectionsSnapshot = $state.raw<LibraryModelSnapshot<ConnectionsView>>(
    connectionsMode
      ? {
          connection: 'failed',
          ...(connectionsMode === 'stale'
            ? {
                value: {
                  kind: 'connections',
                  parentalPinConfigured: false,
                  parentalPinDelivery: 'synced',
                } as ConnectionsView,
              }
            : {}),
          error: {
            code: 'unavailable',
            message: 'fixture Connections selection failed',
            retryable: true,
          },
        }
      : {
          connection: 'ready',
          value: {
            kind: 'connections',
            parentalPinConfigured: configured,
            parentalPinDelivery: 'synced',
          } as ConnectionsView,
        },
  );
  const connectionsLease: LibraryModelLease<ConnectionsView> = {
    get snapshot() {
      return connectionsSnapshot;
    },
    rebind() {
      if (connectionsSnapshot.connection !== 'failed') return false;
      connectionSubscriptions++;
      const attempt = ++connectionRetries;
      connectionsSnapshot = { connection: 'connecting' };
      queueMicrotask(() => {
        connectionsSnapshot =
          attempt <= connectionFailures
            ? {
                connection: 'failed',
                error: {
                  code: 'unavailable',
                  message: `fixture Connections selection failed ${attempt}`,
                  retryable: true,
                },
              }
            : {
                connection: 'ready',
                value: {
                  kind: 'connections',
                  parentalPinConfigured: configured,
                  parentalPinDelivery: 'synced',
                } as ConnectionsView,
              };
      });
      return true;
    },
    release() {
      connectionReleases++;
    },
  };
  let lockAttempts = 0;
  const visitorLock: VisitorActivityLock | undefined =
    params.has('rejectLock') || params.has('slowLock')
      ? {
          available: () => true,
          async run<T>(_name: string, work: () => Promise<T> | T): Promise<T> {
            if (lockAttempts++ === 2) throw new Error('fixture lock refused');
            if (params.has('slowLock')) await new Promise((resolve) => setTimeout(resolve, 1000));
            return work();
          },
        }
      : undefined;
  const model = {
    settings: {
      connection: 'ready',
      value: {
        kind: 'settings',
        assistant: { read: true, write: true },
        preferences: {
          excludedGenres: [27],
          excludedLanguages: ['sv'],
          hideAnime: true,
          hideWatched: true,
          minReleaseYear: 1999,
          audioLanguage: 'sv',
          subtitleLanguage: 'fi',
          shownSubtitleLanguages: ['sv'],
          subtitlesPerLanguage: 1,
          autoSkipSegments: true,
          autoplayTrailers: false,
          ratingSources: [],
          shownWarnings: ['violence'],
          watchRegion: 'FI',
          services: [{ id: 8, country: 'FI' }],
          servicesConfigured: true,
          maturityCeiling: 'pg13',
        },
      },
    },
    connections: () => connectionsLease,
    ready: Promise.resolve(),
    verifyParentalPin: async (pin: string) => {
      pinChecks++;
      if (params.get('pinFailure') === 'once' && pinChecks === 1)
        throw new Error('fixture household PIN query unavailable');
      if (params.has('holdPin') && pinChecks === 1)
        return new Promise<boolean>((resolve) => (releaseHeldPin = resolve));
      return pin === ownerPin;
    },
    setParentalPin: async (_current: string | null, pin: string) => {
      ownerPin = pin;
      connectionsSnapshot = {
        connection: 'ready',
        value: {
          kind: 'connections',
          parentalPinConfigured: true,
          parentalPinDelivery: 'synced',
        } as ConnectionsView,
      };
      return { delivery: 'synced' };
    },
    createKidProfile: async (name: string, maximumAge: number, pin: string, operationId: string) =>
      fixtureCreateKid(name, maximumAge, pin, operationId),
    setKidTitleApproval: async (
      profile: string,
      title: { type: 'movie' | 'tv'; id: number },
      allow: boolean,
      pin: string,
    ) => {
      titleApprovalRequests++;
      if (pin !== '1234')
        throw new LibraryServiceError({
          code: 'unauthorized',
          message: 'fixture Owner PIN did not match',
          retryable: false,
        });
      if (params.get('titleApprovalFailure') === 'once' && titleApprovalFailures === 0) {
        titleApprovalFailures++;
        throw new LibraryServiceError({
          code: 'unavailable',
          message: 'fixture title approval write unavailable',
          retryable: true,
        });
      }
      if (params.has('holdTitleApproval') && titleApprovalRequests === 1)
        await new Promise<void>((resolve) => (releaseHeldTitleApproval = resolve));
      const key = `${title.type}:${title.id}`;
      liveDirectory = {
        ...liveDirectory,
        profiles: liveDirectory.profiles.map((choice) =>
          choice.id !== profile
            ? choice
            : {
                ...choice,
                approvals: allow
                  ? [
                      ...(choice.approvals ?? []).filter(
                        (entry) => `${entry.type}:${entry.id}` !== key,
                      ),
                      title,
                    ]
                  : (choice.approvals ?? []).filter((entry) => `${entry.type}:${entry.id}` !== key),
              },
        ),
      };
      profiles?.updateDirectory(liveDirectory);
    },
    acknowledgeKidProfile: async () => {
      createAcknowledgements++;
    },
    resumeKidProfileCreation: async () => {
      if (!params.has('resumeKid') || resumedCreate) return { phase: 'idle' as const };
      resumeAttempts++;
      if (params.has('resumeWithoutPublication') && resumeAttempts === 1)
        return {
          phase: 'created' as const,
          profile: '0000000000000000000000000000000a',
          name: 'Resumed Kid',
          maximumAge: 9,
          receipt: 'resumed-create',
        };
      resumedCreate = true;
      const result = await fixtureCreateKid('Resumed Kid', 9, '1234', 'resumed-create');
      return { phase: 'created' as const, ...result };
    },
    close: () => {},
  } as unknown as LibraryModel;
  const household = new HouseholdSession(
    { kind: 'legacy', libraryKey: 'fixture-household', configurationOnly: false },
    model,
    {
      query: async (request) =>
        request.kind === 'service.regions'
          ? { regions: [{ code: 'FI', name: 'Finland' }] }
          : request.kind === 'service.directory'
            ? { services: [], complete: true }
            : {},
      onStatus: () => () => {},
    },
  );
  const owner = new ProfileSession(
    legacyProfileIdentity('fixture-household', false),
    household,
    model,
    false,
    true,
  );
  let policy = $state<{ maximumAge: number | null; unknownRatings: 'allow' | 'block' }>({
    maximumAge: 12,
    unknownRatings: 'block',
  });
  let profiles = $state.raw<ProfileModeCoordinator | null>(null);
  let checked = $state(false);
  let capability = $state<ProfilesCapability | 'checking'>('checking');
  const previewDirectory = previewProfileDirectory();
  const fixtureDirectory = params.has('twoKids')
    ? {
        ...previewDirectory,
        profiles: [
          ...previewDirectory.profiles,
          {
            ...previewDirectory.profiles[1]!,
            id: profileId('00000000000000000000000000000003'),
            name: 'Kids Two',
          },
        ],
      }
    : previewDirectory;
  const realDirectory = {
    ...fixtureDirectory,
    profiles: fixtureDirectory.profiles.map((profile, index) => ({
      ...profile,
      libraryKey: `fixture-profile-${index + 1}`,
      keyVersion: 1,
    })),
  };
  let liveDirectory = realDirectory;
  const approvalTitle: Title = { type: 'movie', id: 550, title: 'Fight Club' };
  let titleApprovalRequest = $state<{
    kid: { id: string; name: string };
    title: Title;
    allow: boolean;
  } | null>(null);

  async function fixtureCreateKid(
    name: string,
    maximumAge: number,
    pin: string,
    operationId: string,
  ) {
    createRequests++;
    if (pin !== '1234')
      throw new LibraryServiceError({
        code: 'unauthorized',
        message: 'fixture Owner PIN did not match',
        retryable: false,
      });
    if (params.get('createFailure') === 'once' && createFailures++ === 0)
      throw new LibraryServiceError({
        code: 'unavailable',
        message: 'fixture profile creation unavailable',
        retryable: true,
      });
    if (params.has('holdCreate') && !createReceipts.has(operationId))
      await new Promise<void>((resolve) => (releaseHeldCreate = resolve));
    let result = createReceipts.get(operationId);
    if (!result) {
      const profile = (10 + createReceipts.size).toString(16).padStart(32, '0');
      result = { profile, name, maximumAge, receipt: operationId };
      createReceipts.set(operationId, result);
      liveDirectory = {
        ...liveDirectory,
        profiles: [
          ...liveDirectory.profiles,
          {
            id: profileId(profile),
            role: 'kid' as const,
            name,
            avatar: 'kid',
            policy: { maximumAge, unknownRatings: 'block' as const },
            libraryKey: `fixture-profile-${profile}`,
            keyVersion: 1,
          },
        ],
      };
      profiles?.updateDirectory(liveDirectory);
      if (params.get('createFailure') === 'lost-reply' && createFailures++ === 0)
        throw new LibraryServiceError({
          code: 'unavailable',
          message: 'fixture lost the first creation reply',
          retryable: true,
        });
    }
    return result;
  }

  const fixture = {
    snapshot() {
      return {
        enabled: profiles !== null,
        checked,
        capability,
        mode: profiles?.mode ?? 'owner',
        visitId: profiles?.mode === 'visitor' ? profiles.session!.identity.id : null,
        policyCeiling: profiles?.session?.policy?.settings.value?.preferences.maturityCeiling,
        effectivePreferences: profiles?.session?.policy?.settings.value?.preferences,
        contentPolicy: profiles?.session?.contentPolicy,
        preferencesIdentity: profiles?.session?.preferences?.identity,
        policyKeys: profiles?.session?.policy ? Object.keys(profiles.session.policy) : [],
        policyHasWriter: profiles?.session?.policy
          ? 'commands' in profiles.session.policy || 'track' in profiles.session.policy
          : false,
        householdExposesModel: profiles?.session ? 'model' in profiles.session.household : false,
        servicesExposeModel: profiles?.session ? 'model' in profiles.session.services : false,
        parentalControls: profiles
          ? {
              kind:
                profiles.parentalControls === null
                  ? 'failed'
                  : profiles.parentalControls === undefined
                    ? 'loading'
                    : 'ready',
              ...(typeof profiles.parentalControls === 'boolean'
                ? { configured: profiles.parentalControls }
                : {}),
              ...(profiles.parentalControls === null ? { error: connectionsSnapshot.error } : {}),
            }
          : null,
        connectionSubscriptions,
        connectionRetries,
        connectionReleases,
        pinChecks,
        createRequests,
        createAcknowledgements,
        titleApprovalRequests,
        titleApprovalFailures,
        titleApprovals:
          liveDirectory.profiles
            .find(({ role }) => role === 'kid')
            ?.approvals?.map(({ type, id }) => `${type}:${id}`) ?? [],
        activeProfileId:
          profiles?.session?.identity.kind === 'profile' ? profiles.session.identity.id : null,
        watchlist:
          (profiles?.session as VisitorProfileSession | undefined)?.profileActivity?.watchlist.map(
            ({ title }) => title,
          ) ?? [],
        continueWatching:
          (
            profiles?.session as VisitorProfileSession | undefined
          )?.profileActivity?.continueWatching.map(({ title, fraction }) => ({
            title: title.title,
            fraction,
          })) ?? [],
        watched:
          (profiles?.session as VisitorProfileSession | undefined)?.profileActivity?.history.map(
            ({ title }) => title.title,
          ) ?? [],
        keys: Object.keys(localStorage).sort(),
      };
    },
    setActivity(key: string, value: string) {
      return (profiles?.session as VisitorProfileSession).activity.set(key, value);
    },
    getActivity(key: string) {
      return (profiles?.session as VisitorProfileSession).activity.get(key);
    },
    async addVisitorActivity() {
      const activity = (profiles?.session as VisitorProfileSession).profileActivity!;
      await activity.setWatchlisted({ type: 'movie', id: 550, title: 'Fight Club' }, true);
      await activity.recordProgress({ type: 'tv', id: 1399, title: 'Game of Thrones' }, 0.4, 1200, {
        season: 2,
        episode: 3,
      });
      await activity.setWatched({ type: 'movie', id: 603, title: 'The Matrix' }, true);
    },
    async addVisitorWatchlist(id: number, title: string) {
      const activity = (profiles?.session as VisitorProfileSession | undefined)?.profileActivity;
      if (!activity) return 'inactive';
      try {
        await activity.setWatchlisted({ type: 'movie', id, title }, true);
        return 'saved';
      } catch (error) {
        return error instanceof Error ? error.message : 'failed';
      }
    },
    resolveHeldPin(matches: boolean) {
      const resolve = releaseHeldPin;
      releaseHeldPin = null;
      resolve?.(matches);
    },
    failNextPreferenceSave() {
      failNextPreferenceSave = true;
    },
    setLanguage(language: 'en' | 'es' | 'sv') {
      return setInterfaceLanguage(language);
    },
    resolveHeldCreate() {
      const resolve = releaseHeldCreate;
      releaseHeldCreate = null;
      resolve?.();
    },
    replaceTitleApprovalRequest() {
      const kid = profiles?.choices.find((choice) => choice.role === 'kid' && choice.id);
      if (!kid?.id) throw new Error('fixture has no Kid title approval target');
      titleApprovalRequest = {
        kid: { id: kid.id, name: kid.name },
        title: { type: 'tv', id: 1399, title: 'Game of Thrones' },
        allow: true,
      };
    },
    resolveHeldTitleApproval() {
      const resolve = releaseHeldTitleApproval;
      releaseHeldTitleApproval = null;
      resolve?.();
    },
    replaceWithSecondKid() {
      const secondKid = realDirectory.profiles.filter(({ role }) => role === 'kid')[1];
      if (!secondKid?.id) throw new Error('fixture has no second Kid');
      localStorage.setItem(
        'den.profile.active.v1',
        JSON.stringify({ version: 1, mode: 'persistent', profileId: secondKid.id }),
      );
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: 'den.profile.active.v1',
          storageArea: localStorage,
        }),
      );
      return secondKid.id;
    },
  };

  onMount(() => {
    let current = true;
    (window as typeof window & { denProfileModeFixture?: typeof fixture }).denProfileModeFixture =
      fixture;
    void profilesCapability(fetch, visitorLock).then((answer) => {
      if (!current) return;
      capability = answer;
      if (answer === 'enabled' || answer === 'preview')
        profiles = new ProfileModeCoordinator(
          owner,
          profileStorage,
          window,
          visitorLock,
          params.has('realProfiles')
            ? realDirectory
            : answer === 'preview'
              ? fixtureDirectory
              : null,
          params.has('realProfiles') ? () => ({ model, close: () => {} }) : null,
        );
      checked = true;
    });
    return () => {
      current = false;
      delete (window as typeof window & { denProfileModeFixture?: typeof fixture })
        .denProfileModeFixture;
    };
  });

  onDestroy(() => (profiles ? profiles.dispose() : owner.close()));

  $effect(() => {
    if (profiles && !profiles.session) profiles.establishUnprotectedOwner();
  });
  $effect(() => {
    const active = profiles?.session;
    if (active)
      scopeRecentSearches(active.administersHousehold, profileSessionKey(active.identity));
  });
</script>

<main>
  {#if !checked}
    <p role="status">Checking profiles…</p>
  {:else if capability === 'indeterminate'}
    <section aria-labelledby="profile-unavailable-title">
      <h1 id="profile-unavailable-title">Profiles couldn’t be opened</h1>
      <p>The Owner library remains hidden. Reload Den to try again.</p>
    </section>
  {:else if profiles?.session}
    {#if params.has('recentSearches')}
      {#key profileSessionKey(profiles.session.identity)}
        <NavigationBar route={parseRoute('/search')} />
      {/key}
    {/if}
    <ProfileSwitcher {profiles} hideOnMobile />
    <MobileProfileRow {profiles} />
    <p data-mode>
      {profiles.mode === 'owner'
        ? 'Owner active'
        : profiles.mode === 'kid'
          ? 'Kids active'
          : 'Visitor active'}
    </p>
    {#if profiles.mode === 'visitor'}
      <p>Visitor can’t manage household settings.</p>
      <button type="button" onclick={() => void fixture.addVisitorActivity()}>Add activity</button>
      <section aria-label="Visitor watchlist">
        {#each profiles.session.profileActivity?.watchlist ?? [] as title (title.id)}
          <span>{title.title}</span>
        {/each}
      </section>
      <section aria-label="Visitor Continue Watching">
        {#each profiles.session.profileActivity?.continueWatching ?? [] as entry (entry.title.id)}
          <span>{entry.title.title} {Math.round(entry.fraction * 100)}%</span>
        {/each}
      </section>
      <section aria-label="Visitor watched">
        {#each profiles.session.profileActivity?.history ?? [] as entry (entry.title.id)}
          <span>{entry.title.title}</span>
        {/each}
      </section>
    {/if}
    {#if params.has('settings') && profiles.mode !== 'owner'}
      {#key profiles.session.identity}
        <ProfileSettings
          session={profiles.session}
          profiles={params.has('locked') ? profiles : null}
        />
      {/key}
    {/if}
    <!-- A Kid's Settings once the Owner PIN has opened them: the preview directory takes no policy writes, so the
         editable Content limit rows are rendered here with a stand-in writer. -->
    {#if params.has('contentLimit') && profiles.mode === 'kid' && profiles.session.preferences?.value}
      <ContentSection
        prefs={profiles.session.preferences.value}
        content={profiles.session.content}
        pinConfigured={false}
        disabled={false}
        save={() => {}}
        savePin={async () => false}
        verifyPin={async () => false}
        personalOnly
        contentPolicy={policy}
        role="kid"
        onpolicy={async (next) => ((policy = next), true)}
      />
    {/if}
    {#if params.has('titleApproval') && profiles.mode === 'owner'}
      {@const kid = profiles.choices.find((choice) => choice.role === 'kid' && choice.id)}
      {#if kid?.id}
        {@const approved = (kid.approvals ?? []).some(
          ({ type, id }) => type === approvalTitle.type && id === approvalTitle.id,
        )}
        <button
          type="button"
          onclick={() =>
            (titleApprovalRequest = {
              kid: { id: kid.id!, name: kid.name },
              title: approvalTitle,
              allow: !approved,
            })}
        >
          {approved ? 'Remove Fight Club for Kids' : 'Allow Fight Club for Kids'}
        </button>
      {/if}
      <KidTitleAccessDialog
        request={titleApprovalRequest}
        onclose={() => (titleApprovalRequest = null)}
        onconfirm={async (pin) => {
          const request = titleApprovalRequest;
          if (!request) return { outcome: 'superseded' };
          return profiles!.setKidTitleApproval(
            request.kid.id,
            { type: request.title.type, id: request.title.id },
            request.allow,
            pin,
          );
        }}
      />
    {/if}
  {:else if profiles}
    <ProfileOwnerGate {profiles} />
  {:else}
    <p data-mode>Legacy Owner active</p>
  {/if}
</main>

<style>
  main {
    display: grid;
    gap: 16px;
    max-width: 480px;
    margin: 40px auto;
  }
</style>
