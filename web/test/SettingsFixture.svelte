<script lang="ts">
  import { onDestroy } from 'svelte';
  // The Settings page on a library that already holds what a TV would have written into it: the household's keys,
  // the TV's hide rules, an addon, and two devices. Everything is in memory, so the page has something to show
  // without a paired TV or a den-edge behind it, and a save lands where the page reads it back from.
  import Settings from '../src/Settings.svelte';
  import LibraryStatus from '../src/components/LibraryStatus.svelte';
  import { browserClock } from '../src/lib/clock';
  import type { LibraryLog } from '../src/lib/log';
  import {
    rowName,
    type ConfigValue,
    type DocumentRow,
    type Row,
    type SettingsRow,
    type Stamp,
  } from '../src/lib/wire';
  import { fixtureLog } from './fixtureLog';
  import { fixtureLibraryService } from './libraryService';
  import { createWorkerServiceSession } from '../src/lib/libraryServiceFactory';
  import { LibraryModel } from '../src/lib/libraryModel.svelte';
  import { links } from '../src/lib/links.svelte';
  import type { JoinLibrary } from '../src/lib/browserHousehold';
  import profileFixture from '../src/vendor/den-core/profiles-v1.json';
  import { validateStoredProfileDirectory } from '../src/lib/profileDirectory';
  import type { ProfilePreferences } from '../src/lib/profilePreferences.svelte';
  import type { ProfilePolicy } from '../src/lib/profilePolicy';
  import { setInterfaceLanguage } from '../src/lib/i18n.svelte';
  import '../src/app.css';

  const at = [1, 0, 'test'] as unknown as Stamp;
  const fixtureClock = browserClock();
  const fixtureLibraryId = '50724b489a92805f23be6bba897393c7';
  const fixtureMemberToken = 'a17b6bb5b7e47d81e1fc40e34fe289274301987448de937c7ad2f566094fdf50';
  const fixtureQuery = new URLSearchParams(location.search);
  (
    globalThis as typeof globalThis & { fixtureInterfaceLanguage?: typeof setInterfaceLanguage }
  ).fixtureInterfaceLanguage = setInterfaceLanguage;
  const profileResetFixture =
    fixtureQuery.has('profiles') ||
    fixtureQuery.has('profiles-owner-only') ||
    fixtureQuery.has('wire5-missing') ||
    fixtureQuery.has('profile-reset-pending');
  const joinPresentationFixture = fixtureQuery.has('join-presentation');
  const profileTrackerAuthorityFixture = fixtureQuery.has('profile-tracker-authority');
  const importAuthorityReplacementFixture = fixtureQuery.has('hold-import-reply');
  const playbackAuthorityFixture = fixtureQuery.has('playback-authority-replacement');
  const profileDirectory = (() => {
    if (!profileResetFixture || fixtureQuery.has('wire5-missing')) return null;
    const stored = structuredClone(profileFixture.migrationBase);
    if (fixtureQuery.has('profiles-owner-only'))
      for (const profile of Object.values(stored.profiles))
        if (profile.role !== 'owner') profile.deleted.value = true;
    return validateStoredProfileDirectory(stored);
  })();
  const replacesAuthority =
    fixtureQuery.has('authority-replacement') ||
    fixtureQuery.has('recovery-authority-replacement') ||
    fixtureQuery.has('assistant-authority-replacement') ||
    fixtureQuery.has('pin-authority-replacement') ||
    playbackAuthorityFixture ||
    joinPresentationFixture;
  let releaseRecoveryWrite = () => {};
  const recoveryWriteGate = fixtureQuery.has('recovery-authority-replacement')
    ? new Promise<void>((resolve) => (releaseRecoveryWrite = resolve))
    : undefined;
  let recoveryWriteHeld = false;
  let releasePinReply = () => {};
  const pinReplyGate = fixtureQuery.has('hold-pin-reply')
    ? new Promise<void>((resolve) => (releasePinReply = resolve))
    : undefined;
  const row = (name: string, values: Record<string, ConfigValue>): SettingsRow => ({
    kind: 'set',
    schema: 2,
    name,
    values: Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { value, at }])),
  });

  // Device ids are the stamp device ids each device lists itself under, newest `seen` first on the page.
  let stored: Row[] = [
    row('keys', { tmdb: { string: 'K1' }, parentalPIN: { string: '1234' } }),
    row('prefs', {
      'den.excludedGenreIDs': { ints: [27] },
      'den.hideAnime': { bool: true },
      'den.myServicePicks': { strings: ['8@FI'] },
      'den.maturityCeiling': { string: 'pg13' },
    }),
    row('plugins', {
      [new URLSearchParams(location.search).has('legacy-addon')
        ? 'https://den.example/scout/OLD/manifest.json'
        : 'https://addon.example/manifest.json']: { bool: true },
    }),
    // An assistant allowed to change the library: den-spec's assistant-v1 vectors' `grant` key.
    row('assistant-grants', {
      d7047d7faa4c6f77e1919c132bb6bd9f: {
        string: JSON.stringify({
          cap: 100,
          client: 'Claude',
          createdAt: 1_789_000_000_000,
          expiresAt: 4_102_444_800_000,
          ops: ['rate', 'seen', 'watchlist_add', 'watchlist_remove'],
          pk: 'jftOjtUEDF6Jm8aGfb7qQZsWQBTKy8ED5zIpdrgtmk0',
          revokedAt: null,
          v: 1,
        }),
      },
    }),
    row('devices', {
      [`${fixtureClock.device}.name`]: { string: 'Test Browser' },
      [`${fixtureClock.device}.kind`]: { string: 'browser' },
      [`${fixtureClock.device}.seen`]: { int: 10000 },
      'aaaa000000000001.name': { string: 'Living Room TV' },
      'aaaa000000000001.kind': { string: 'tv' },
      'aaaa000000000001.seen': { int: 5000 },
      'bbbb000000000002.name': { string: 'Mac' },
      'bbbb000000000002.kind': { string: 'browser' },
      'bbbb000000000002.seen': { int: 9000 },
    }),
  ];
  let rowsVersion = 0;

  const put = (next: Row) => {
    stored = [...stored.filter((held) => rowName(held) !== rowName(next)), next];
    rowsVersion++;
  };
  // What the library holds now, for a spec to read back what a press wrote.
  (globalThis as { fixtureRows?: () => Row[] }).fixtureRows = () => stored;
  const log = {
    readOnly: false,
    wireMinimum:
      fixtureQuery.has('wire5-missing') || fixtureQuery.has('profile-reset-pending') ? 5 : 4,
    get profileTopologyPresent() {
      const query = new URLSearchParams(location.search);
      return query.has('profiles') || query.has('profiles-owner-only');
    },
    currentGeneration: undefined,
    logHead: 0,
    get rowsVersion() {
      return rowsVersion;
    },
    pendingActions: 0,
    libraryId: fixtureLibraryId,
    memberProof: fixtureMemberToken,
    settings: (name: string) =>
      stored.find((held): held is SettingsRow => held.kind === 'set' && held.name === name),
    refresh: async () => false,
    readToHead: async () => true,
    rows: () => stored,
    ...fixtureLog(() => stored, historyDocuments),
    seqOf: () => 0,
    documents: historyDocuments,
    newestStamp: () => at,
    currentSummary: () => ({ stamp: at, reconsiderAt: Infinity, at: Date.now() }),
    kept: async () => undefined,
    keep: async () => {},
    relayMembership: async () => ({
      libraryId: fixtureLibraryId,
      memberToken: fixtureMemberToken,
    }),
    title: () => undefined,
    episode: () => undefined,
    write: async (next: Row) => {
      put(next);
      return next;
    },
    writeAt: async (next: SettingsRow) => {
      if (
        recoveryWriteGate &&
        next.name === 'recovery' &&
        Object.values(next.values).some(({ value }) => {
          if (!value || !('string' in value)) return false;
          try {
            return (JSON.parse(value.string) as { state?: unknown }).state === 'live';
          } catch {
            return false;
          }
        })
      ) {
        recoveryWriteHeld = true;
        await recoveryWriteGate;
      }
      put(next);
      return true;
    },
    writeRows: async (rows: Row[]) => {
      for (const next of rows) put(next);
      return true;
    },
    profileDirectory: () => profileDirectory,
    close() {},
  } as unknown as LibraryLog;

  // One film seen twice and one on the watchlist, for the history export.
  function historyDocuments(): { seq: number; document: DocumentRow }[] {
    return [
      {
        seq: 1,
        document: {
          format: 4,
          kind: 'title',
          title: { type: 'movie', id: 550 },
          status: { value: 'watched', at: [1_789_000_000_000, 0, 'a1b2c3d4e5f60718'] },
          resume: { value: 1, at: [1_789_000_000_000, 0, 'a1b2c3d4e5f60718'], viewing: 1 },
          reaction: { value: 'love', at: [1_789_000_000_000, 0, 'a1b2c3d4e5f60718'] },
          watch: { plays: { '0': 1_760_000_000_000, '1': 1_789_000_000_000 }, cleared: null },
        },
      },
      {
        seq: 2,
        document: {
          format: 4,
          kind: 'title',
          title: { type: 'movie', id: 603 },
          status: { value: 'watchlist', at: [1_789_000_000_000, 0, 'a1b2c3d4e5f60718'] },
        },
      },
    ];
  }

  const fixtureLibraryKey = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
  let releaseImportReply = () => {};
  const historyImportReplyGate = fixtureQuery.has('hold-import-reply')
    ? new Promise<void>((resolve) => (releaseImportReply = resolve))
    : undefined;
  const library = fixtureLibraryService({
    log,
    device: fixtureClock.device,
    libraryKey: fixtureLibraryKey,
    loseHistoryImportReplyOnce: fixtureQuery.has('lose-import-reply'),
    historyImportReplyGate,
    loseRecoveryConfirmReplyOnce: fixtureQuery.has('recovery-authority-replacement'),
    loseParentalPinReplyOnce: fixtureQuery.has('lose-pin-reply'),
    parentalPinReplyGate: pinReplyGate,
  });
  (globalThis as { fixtureHistoryImports?: typeof library.historyImports }).fixtureHistoryImports =
    library.historyImports;
  const primaryModel = library.model;
  const { session } = library;
  const ownerPinControls = {
    replace(pin: string) {
      const keys = stored.find(
        (held): held is SettingsRow => held.kind === 'set' && held.name === 'keys',
      )!;
      put({
        ...keys,
        values: {
          ...keys.values,
          parentalPIN: { value: { string: pin }, at: [2, 0, 'replacement-device'] as Stamp },
        },
      });
    },
    value() {
      const keys = stored.find(
        (held): held is SettingsRow => held.kind === 'set' && held.name === 'keys',
      );
      const value = keys?.values.parentalPIN?.value;
      return value && 'string' in value ? value.string : null;
    },
    verify(pin: string) {
      return primaryModel.verifyParentalPin(pin);
    },
  };
  (
    globalThis as typeof globalThis & { fixtureOwnerPin?: typeof ownerPinControls }
  ).fixtureOwnerPin = ownerPinControls;
  if (fixtureQuery.has('assistant-grants-fail-once')) library.failNextAssistantGrants();
  const replacementLibrary = replacesAuthority
    ? fixtureLibraryService({
        log,
        device: fixtureClock.device,
        libraryKey: fixtureLibraryKey,
      })
    : undefined;
  const profileLibrary = playbackAuthorityFixture
    ? fixtureLibraryService({ log, device: fixtureClock.device, libraryKey: fixtureLibraryKey })
    : undefined;
  const replacementProfileLibrary = playbackAuthorityFixture
    ? fixtureLibraryService({ log, device: fixtureClock.device, libraryKey: fixtureLibraryKey })
    : undefined;
  let model = $state.raw<LibraryModel>(primaryModel);
  let activeActivityModel = $state.raw<LibraryModel>(profileLibrary?.model ?? primaryModel);
  const preferenceCommands = { primary: [] as string[], replacement: [] as string[] };
  let preferencePatchStarted = false;
  let releasePreferencePatch = () => {};
  const heldPreferencePatch = new Promise<void>((resolve) => (releasePreferencePatch = resolve));
  const presentationLanguages: string[] = [];
  const profilePreferences = (
    name: keyof typeof preferenceCommands,
    owner: LibraryModel,
    interfaceLanguage: 'en' | 'sv',
  ) =>
    ({
      get value() {
        const value = owner.settings.value?.preferences;
        return value ? { ...structuredClone(value), interfaceLanguage } : undefined;
      },
      policy: {
        get settings() {
          return owner.settings;
        },
      } satisfies ProfilePolicy,
      async patch(changes) {
        if (playbackAuthorityFixture && name === 'primary') {
          preferencePatchStarted = true;
          await heldPreferencePatch;
        }
        preferenceCommands[name].push(
          changes.interfaceLanguage
            ? `language:${changes.interfaceLanguage}`
            : (changes.playbackSourcePolicy ?? 'other'),
        );
      },
      close() {},
    }) satisfies ProfilePreferences;
  const primaryPreferences = profilePreferences(
    'primary',
    profileLibrary?.model ?? primaryModel,
    'en',
  );
  const replacementPreferences = replacementProfileLibrary
    ? profilePreferences('replacement', replacementProfileLibrary.model, 'sv')
    : null;
  let activePreferences = $state.raw<ProfilePreferences | null>(
    playbackAuthorityFixture ? primaryPreferences : null,
  );
  let settingsMounted = $state(true);
  const recoveryAuthorityControls = {
    replace() {
      if (replacementLibrary) model = replacementLibrary.model;
    },
    release() {
      releaseRecoveryWrite();
    },
    held() {
      return recoveryWriteHeld;
    },
    tasks() {
      return {
        primary: [...library.recoveryTasks],
        replacement: [...(replacementLibrary?.recoveryTasks ?? [])],
      };
    },
    async reread() {
      await replacementLibrary?.publish([{ kind: 'recovery' }]);
    },
  };
  (
    globalThis as typeof globalThis & {
      fixtureRecoveryAuthority?: typeof recoveryAuthorityControls;
    }
  ).fixtureRecoveryAuthority = recoveryAuthorityControls;
  let heldConnections: ReturnType<typeof library.holdNextSelection> | undefined;
  let heldSimkl: ReturnType<typeof library.holdNextSelection> | undefined;
  let heldReplacementConnections: ReturnType<typeof library.holdNextSelection> | undefined;
  let heldReplacementSimkl: ReturnType<typeof library.holdNextSelection> | undefined;
  let heldAuthorityPublication: Promise<void> | undefined;
  let heldAssistantGrants: ReturnType<typeof library.holdNextAssistantGrants> | undefined;
  const authorityReplacementControls = {
    failConnections() {
      library.failSelection('connections');
    },
    async holdOldSelections() {
      heldConnections = library.holdNextSelection('connections');
      heldSimkl = library.holdNextSelection('simkl');
      heldAuthorityPublication = library.publish([{ kind: 'connections' }, { kind: 'simkl' }]);
      await Promise.all([heldConnections.started, heldSimkl.started]);
    },
    replace() {
      if (!replacementLibrary) return;
      put(
        row('keys', {
          tmdb: { string: 'K1' },
          parentalPIN: { string: '5678' },
          simkl: { string: 'replacement-simkl-token' },
        }),
      );
      put(
        row('plugins', {
          'https://replacement.example/manifest.json': { bool: true },
        }),
      );
      put(
        row('devices', {
          [`${fixtureClock.device}.name`]: { string: 'Test Browser' },
          [`${fixtureClock.device}.kind`]: { string: 'browser' },
          [`${fixtureClock.device}.seen`]: { int: 20000 },
          'cccc000000000003.name': { string: 'Kitchen TV' },
          'cccc000000000003.kind': { string: 'tv' },
          'cccc000000000003.seen': { int: 15000 },
        }),
      );
      if (fixtureQuery.has('assistant-authority-replacement'))
        put(
          row('assistant-grants', {
            d7047d7faa4c6f77e1919c132bb6bd9f: {
              string: JSON.stringify({
                cap: 100,
                client: 'Replacement assistant',
                createdAt: 1_790_000_000_000,
                expiresAt: 4_102_444_800_000,
                ops: ['rate'],
                pk: 'jftOjtUEDF6Jm8aGfb7qQZsWQBTKy8ED5zIpdrgtmk0',
                revokedAt: null,
                v: 1,
              }),
            },
          }),
        );
      model = replacementLibrary.model;
    },
    async replacePlaybackHeld() {
      if (!replacementLibrary || !replacementProfileLibrary || !replacementPreferences) return;
      heldReplacementConnections = replacementLibrary.holdNextSelection('connections');
      heldReplacementSimkl = replacementProfileLibrary.holdNextSelection('simkl');
      activePreferences = replacementPreferences;
      activeActivityModel = replacementProfileLibrary.model;
      model = replacementLibrary.model;
      await Promise.all([heldReplacementConnections.started, heldReplacementSimkl.started]);
    },
    releasePlaybackReplacement() {
      heldReplacementConnections?.release();
      heldReplacementSimkl?.release();
    },
    preferenceCommands() {
      return structuredClone(preferenceCommands);
    },
    preferencePatchStarted() {
      return preferencePatchStarted;
    },
    releasePreferencePatch() {
      releasePreferencePatch();
    },
    presentationLanguages() {
      return [...presentationLanguages];
    },
    failPreferenceSettings() {
      profileLibrary?.failSelection('settings');
    },
    async setPresentationLanguage(language: 'en' | 'sv') {
      await setInterfaceLanguage(language);
    },
    releasePinReply() {
      releasePinReply();
    },
    pinOperationIds() {
      return [...library.parentalPinOperationIds];
    },
    async releaseOldSelections() {
      heldConnections?.release();
      heldSimkl?.release();
      await heldAuthorityPublication;
    },
    subscriptions() {
      return {
        primary: library.activeSelections(),
        replacement: replacementLibrary?.activeSelections() ?? {},
      };
    },
    commands() {
      return {
        primary: [...library.commandKinds],
        replacement: [...(replacementLibrary?.commandKinds ?? [])],
      };
    },
    unmount() {
      settingsMounted = false;
    },
  };
  (
    globalThis as typeof globalThis & {
      fixtureSettingsAuthority?: typeof authorityReplacementControls;
    }
  ).fixtureSettingsAuthority = authorityReplacementControls;

  const assistantRecoveryControls = {
    attempts: () => ({
      primary: library.assistantGrantQueries.attempts,
      replacement: replacementLibrary?.assistantGrantQueries.attempts ?? 0,
    }),
    failNext() {
      library.failNextAssistantGrants();
    },
    holdNext() {
      heldAssistantGrants = library.holdNextAssistantGrants();
    },
    async held() {
      await heldAssistantGrants?.started;
    },
    release() {
      heldAssistantGrants?.release();
    },
    replace() {
      authorityReplacementControls.replace();
    },
  };
  (
    globalThis as typeof globalThis & {
      fixtureAssistantRecovery?: typeof assistantRecoveryControls;
    }
  ).fixtureAssistantRecovery = assistantRecoveryControls;

  type JoinGate = { promise: Promise<void>; release: () => void };
  const gate = (): JoinGate => {
    let release = () => {};
    const promise = new Promise<void>((resolve) => (release = resolve));
    return { promise, release };
  };
  const joinCalls: Array<{
    key: string;
    link: NonNullable<NonNullable<Parameters<JoinLibrary>[1]>['link']>;
    before: JoinGate;
    after: JoinGate;
    stage: 'before' | 'after' | 'done' | 'abandoned';
  }> = [];
  const heldJoin: JoinLibrary = async (key, options = {}) => {
    if (!options.link || !options.presentation) return 'failed';
    const call: (typeof joinCalls)[number] = {
      key,
      link: options.link,
      before: gate(),
      after: gate(),
      stage: 'before',
    };
    joinCalls.push(call);
    await call.before.promise;
    if (!options.presentation.isCurrent()) {
      call.stage = 'abandoned';
      return 'failed';
    }
    call.stage = 'after';
    await call.after.promise;
    // This is RoutedLibrary's post-commit rule: reconcile only the exact captured credentials even if the initiating
    // presentation has since gone. Connections owns selection, notices and navigation and will fence all of those.
    links.reconcileCommitted(call.link, key);
    call.stage = 'done';
    return 'joined';
  };
  const joinPresentationControls = {
    calls: () =>
      joinCalls.map(({ key, link, stage }) => ({
        key,
        link: structuredClone(link),
        stage,
      })),
    release(index: number, boundary: 'before' | 'after') {
      joinCalls[index]?.[boundary].release();
    },
    replace() {
      authorityReplacementControls.replace();
    },
    unmount() {
      authorityReplacementControls.unmount();
    },
    installReplacement(inboxKey: string) {
      links.add(inboxKey, {
        name: 'Replacement',
        libraryKey: 'replacement-library',
        linkKey: 'replacement-key',
      });
      links.makeCurrent(inboxKey);
    },
    links: () => structuredClone(links.list),
    current: () => links.current?.inboxKey ?? null,
  };
  (
    globalThis as typeof globalThis & {
      fixtureJoinPresentation?: typeof joinPresentationControls;
    }
  ).fixtureJoinPresentation = joinPresentationControls;
  // A second activity identity over the same fixture authority exercises Settings' import handoff: it has its own
  // retained import scope while the old model's in-flight semantic reply remains real. Keep the complete Settings
  // activity contract, including the tracker selector that the authority bundle acquires atomically; omitting it
  // would make the test double throw during replacement instead of exercising a ready production-model handoff.
  const replacementActivityModel = {
    get overview() {
      return primaryModel.overview;
    },
    simkl: primaryModel.simkl.bind(primaryModel),
    importHistory: primaryModel.importHistory.bind(primaryModel),
    exportHistory: primaryModel.exportHistory.bind(primaryModel),
  } as unknown as LibraryModel;
  let releaseTrackerCommand = () => {};
  const heldTrackerCommand = new Promise<void>((resolve) => (releaseTrackerCommand = resolve));
  const trackerCommands = { owner: [] as string[], replacement: [] as string[] };
  let trackerDisconnectFailures = 0;
  const trackerSubscriptions = { owner: 0, replacement: 0 };
  const trackerViews = $state({
    owner: { connected: true, heldRemovals: [] as { type: 'movie' | 'tv'; id: number }[] },
    replacement: { connected: true, heldRemovals: [{ type: 'movie' as const, id: 550 }] },
  });
  const trackerSelectionFailed = $state({ owner: false, replacement: false });
  const trackerRebinds = { owner: 0, replacement: 0 };
  const trackerModelFailed = $state({ owner: false, replacement: false });
  const trackerRetries = { owner: 0, replacement: 0 };
  const trackerActivityModel = (name: keyof typeof trackerCommands) =>
    ({
      get connection() {
        return trackerModelFailed[name] ? ('failed' as const) : ('ready' as const);
      },
      async retry() {
        trackerRetries[name]++;
        trackerModelFailed[name] = false;
        trackerSelectionFailed[name] = false;
      },
      get overview() {
        return primaryModel.overview;
      },
      importHistory: primaryModel.importHistory.bind(primaryModel),
      exportHistory: primaryModel.exportHistory.bind(primaryModel),
      simkl() {
        trackerSubscriptions[name]++;
        let released = false;
        return {
          get snapshot() {
            return trackerModelFailed[name] || trackerSelectionFailed[name]
              ? {
                  connection: 'failed' as const,
                  value: { kind: 'simkl' as const, ...trackerViews[name] },
                  error: {
                    code: 'unavailable' as const,
                    message: 'fixture Owner activity selection failed',
                    retryable: true,
                  },
                }
              : {
                  connection: 'ready' as const,
                  value: { kind: 'simkl' as const, ...trackerViews[name] },
                };
          },
          rebind() {
            if (!trackerSelectionFailed[name]) return false;
            trackerRebinds[name]++;
            trackerSelectionFailed[name] = false;
            return true;
          },
          release() {
            if (released) return;
            released = true;
            trackerSubscriptions[name]--;
          },
        };
      },
      async connectSimkl() {
        trackerCommands[name].push('connect');
      },
      async disconnectSimkl() {
        trackerCommands[name].push('disconnect');
        if (
          name === 'owner' &&
          fixtureQuery.has('tracker-disconnect-fail-once') &&
          trackerDisconnectFailures++ === 0
        )
          throw new Error('fixture SIMKL disconnect refused');
        if (name === 'owner' && !fixtureQuery.has('tracker-disconnect-fail-once'))
          await heldTrackerCommand;
        trackerViews[name].connected = false;
        trackerViews[name].heldRemovals = [];
      },
      async approveSimklRemovals() {
        trackerCommands[name].push('approve');
      },
    }) as unknown as LibraryModel;
  const ownerTrackerModel = trackerActivityModel('owner');
  const replacementTrackerModel = trackerActivityModel('replacement');
  let activityModel = $state.raw<LibraryModel>(
    profileTrackerAuthorityFixture ? ownerTrackerModel : primaryModel,
  );
  (
    globalThis as {
      fixtureImportScope?: {
        replace(): void;
        restore(): void;
        release(): void;
      };
    }
  ).fixtureImportScope = {
    replace: () => (activityModel = replacementActivityModel),
    restore: () => (activityModel = primaryModel),
    release: () => releaseImportReply(),
  };
  const trackerAuthorityControls = {
    replace: () => (activityModel = replacementTrackerModel),
    fail() {
      trackerModelFailed.replacement = true;
    },
    release: () => releaseTrackerCommand(),
    commands: () => structuredClone(trackerCommands),
    subscriptions: () => structuredClone(trackerSubscriptions),
    rebinds: () => structuredClone(trackerRebinds),
    retries: () => structuredClone(trackerRetries),
    views: () => structuredClone($state.snapshot(trackerViews)),
    householdCommands: () => [...library.commandKinds],
  };
  (
    globalThis as typeof globalThis & {
      fixtureTrackerAuthority?: typeof trackerAuthorityControls;
    }
  ).fixtureTrackerAuthority = trackerAuthorityControls;
  const contentServices = createWorkerServiceSession();
  const contentModel = new LibraryModel(contentServices.library, {
    libraryKey: fixtureLibraryKey,
    mode: 'local',
  });
  const content = contentServices.content;
  let contentReady = $state(false);
  void contentModel.ready
    .then(() => contentModel.setApiKey('tmdb', 'K1', 'settings-fixture-key'))
    .then(() => (contentReady = true));
  onDestroy(() => contentServices.close());
  session.publishLibraryMetadata(
    [
      { type: 'movie', id: 550, title: 'Fight Club', year: 1999, imdbId: 'tt0137523' },
      { type: 'movie', id: 603, title: 'The Matrix', year: 1999, imdbId: 'tt0133093' },
    ],
    [],
  );
  // `?switched`: this browser just moved the library to v4, as the real session says after `switchLibraryToV4`.
  if (new URLSearchParams(location.search).has('switched')) session.toast = 'Library updated to v4';
  const linked = {
    inboxKey: 'deadbeefcafe1234',
    name: 'Living Room TV',
    libraryKey: fixtureLibraryKey,
    linkKey: 'fixture',
  };
  const link = joinPresentationFixture ? null : linked;
  const profileResetPins: string[] = [];
  let compoundResetPending = $state(fixtureQuery.has('profile-reset-pending'));
  let profileResetWaited = false;
  (
    globalThis as typeof globalThis & { fixtureProfileResetPins?: () => string[] }
  ).fixtureProfileResetPins = () => [...profileResetPins];
</script>

<main style="padding:var(--bar-space) var(--gutter)">
  <LibraryStatus toast={session.toast} alert={session.alert} />
  {#if contentReady && settingsMounted}<Settings
      {link}
      {model}
      activityModel={playbackAuthorityFixture
        ? activeActivityModel
        : profileTrackerAuthorityFixture || importAuthorityReplacementFixture
          ? activityModel
          : model}
      preferences={activePreferences}
      {content}
      scout={fixtureQuery.has('hearth-plugins')
        ? { install: 'http://den.invalid/den/cfg', base: '/den/cfg', read: '/den/cfg/read' }
        : null}
      activityContext={fixtureQuery.has('hearth-plugins')
        ? {
            interfaceLocale: 'en',
            profileId: 'owner',
            contentPolicy: { maximumAge: null, unknownRatings: 'allow', revision: 'r1' },
            kidApprovals: [],
          }
        : null}
      local={joinPresentationFixture}
      oninterfacelanguage={playbackAuthorityFixture
        ? (language) => {
            presentationLanguages.push(language);
            void setInterfaceLanguage(language);
          }
        : undefined}
      onjoin={joinPresentationFixture ? heldJoin : undefined}
      onresetkey={async () => null}
      oncompoundreset={profileResetFixture
        ? async (pin) => {
            profileResetPins.push(pin);
            const wait =
              fixtureQuery.has('profile-reset-waiting') &&
              pin === '1234' &&
              !compoundResetPending &&
              !profileResetWaited;
            if (wait) profileResetWaited = true;
            const outcome = wait
              ? 'blocked'
              : compoundResetPending || pin === '1234'
                ? 'complete'
                : 'unauthorized';
            if (wait) compoundResetPending = true;
            if (outcome === 'complete') compoundResetPending = false;
            return outcome;
          }
        : undefined}
      {compoundResetPending}
    />{/if}
</main>
