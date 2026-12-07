<!-- Settings › Connections › Activity sharing (`activity-events-v1`).
     Off by default. Exposes independent `player` and `library` toggles only for installed addons whose
     current manifest declares the matching resource. Owner manages their own profile and persistent Kid
     profiles; Visitor never accesses this section or produces activity. -->
<script lang="ts">
  import { i18n } from '../lib/i18n.svelte';
  import {
    ActivityUpdateRequiredError,
    HearthActivityClient,
    consentFor,
    declaredActivityScopes,
    type ActivityScope,
    type AddonActivityConsent,
    type AddonActivityService,
  } from '../lib/addonActivity';
  import { AddonReadClient, type ProjectionContext, type ReadAddon } from '../lib/addonContent';
  import type { Addon } from '../lib/scout';
  import SettingRow from './SettingRow.svelte';
  import Switch from './Switch.svelte';

  export interface ManageableActivityProfile {
    readonly id: string;
    readonly name: string;
  }

  let {
    activity,
    scout,
    context,
    profiles,
    disabled = false,
  }: {
    activity: AddonActivityService;
    scout: Addon;
    context: ProjectionContext;
    profiles: readonly ManageableActivityProfile[];
    disabled?: boolean;
  } = $props();

  let revision = $state(0);
  let loading = $state(false);
  let busy = $state<Record<string, boolean>>({});
  let error = $state<string | null>(null);

  $effect(() => activity.subscribe(() => (revision += 1)));

  $effect(() => {
    const base = scout.activity;
    const readBase = scout.read;
    const targets = profiles;
    const currentContext = context;
    if (!base || !targets.length) return;
    const client = new HearthActivityClient(base, () => currentContext);
    const controller = new AbortController();
    loading = true;
    error = null;
    const tasks: Promise<unknown>[] = [];
    if (readBase) {
      const readClient = new AddonReadClient(readBase, currentContext);
      tasks.push(
        readClient
          .addons(controller.signal)
          .then((addons) => {
            if (!controller.signal.aborted) activity.setAddons(addons);
          })
          .catch(() => {}),
      );
    }
    for (const profile of targets) {
      tasks.push(activity.refreshSettings(profile.id, controller.signal, client));
    }
    void Promise.allSettled(tasks).finally(() => {
      if (!controller.signal.aborted) loading = false;
    });
    return () => controller.abort();
  });

  const addons = $derived.by((): ReadAddon[] => {
    void revision;
    return activity.addons.filter((addon) => {
      const scopes = declaredActivityScopes(addon);
      return scopes.player || scopes.library;
    });
  });

  const updateRequired = $derived.by(() => {
    void revision;
    return activity.updateRequired;
  });

  function isEnabled(profileId: string, addon: string, scope: ActivityScope): boolean {
    void revision;
    const list: AddonActivityConsent[] = activity.consentsFor(profileId);
    const match = list.find((item) => item.addon === addon);
    return match ? consentFor(match, scope).enabled : false;
  }

  const enabledCount = $derived.by(() => {
    void revision;
    let count = 0;
    for (const profile of profiles) {
      for (const addon of addons) {
        const scopes = declaredActivityScopes(addon);
        if (scopes.player && isEnabled(profile.id, addon.authority, 'player')) count += 1;
        if (scopes.library && isEnabled(profile.id, addon.authority, 'library')) count += 1;
      }
    }
    return count;
  });

  async function toggle(profileId: string, addon: string, scope: ActivityScope, enabled: boolean) {
    const key = `${profileId}|${addon}|${scope}`;
    if (busy[key] || disabled || updateRequired) return;
    const base = scout.activity;
    if (!base) return;
    busy = { ...busy, [key]: true };
    error = null;
    try {
      const client = new HearthActivityClient(base, () => context);
      await activity.setConsent(profileId, addon, scope, enabled, undefined, client);
    } catch (cause) {
      if (cause instanceof ActivityUpdateRequiredError) {
        error = i18n.phrase('Update Den to change activity sharing.');
      } else {
        error = i18n.phrase('Couldn’t save activity sharing.');
      }
    } finally {
      const next = { ...busy };
      delete next[key];
      busy = next;
    }
  }
</script>

<SettingRow
  id="addon-activity"
  label={i18n.phrase('Activity sharing')}
  detail={i18n.phrase('Send playback and library activity to opted-in plugins')}
  value={enabledCount ? `${enabledCount} on` : i18n.phrase('Off')}
>
  {#if updateRequired}
    <p class="status bad" role="alert">
      {i18n.phrase('Update Den to use activity sharing.')}
    </p>
  {:else if error}
    <p class="status bad" role="alert">{error}</p>
  {/if}

  {#if loading && !addons.length}
    <p class="status">{i18n.phrase('Loading plugins…')}</p>
  {:else if !addons.length}
    <p class="status">{i18n.phrase('No installed plugins support activity sharing.')}</p>
  {:else}
    {#each profiles as profile (profile.id)}
      {#if profiles.length > 1}
        <h3>{profile.name}</h3>
      {/if}
      <ul class="list">
        {#each addons as addon (addon.authority)}
          {@const scopes = declaredActivityScopes(addon)}
          {#if scopes.player}
            {@const key = `${profile.id}|${addon.authority}|player`}
            {@const labelId = `activity-player-${profile.id}-${addon.authority}`}
            <li class="line">
              <span class="label" id={labelId}>
                {addon.name}
                <small>{i18n.phrase('Playback activity')}</small>
              </span>
              <Switch
                labelledby={labelId}
                checked={isEnabled(profile.id, addon.authority, 'player')}
                disabled={disabled || updateRequired || !!busy[key]}
                onchange={(on) => void toggle(profile.id, addon.authority, 'player', on)}
              />
            </li>
          {/if}
          {#if scopes.library}
            {@const key = `${profile.id}|${addon.authority}|library`}
            {@const labelId = `activity-library-${profile.id}-${addon.authority}`}
            <li class="line">
              <span class="label" id={labelId}>
                {addon.name}
                <small>{i18n.phrase('Library activity')}</small>
              </span>
              <Switch
                labelledby={labelId}
                checked={isEnabled(profile.id, addon.authority, 'library')}
                disabled={disabled || updateRequired || !!busy[key]}
                onchange={(on) => void toggle(profile.id, addon.authority, 'library', on)}
              />
            </li>
          {/if}
        {/each}
      </ul>
    {/each}
    <p class="foot">
      {i18n.phrase('Turning sharing on starts from now and doesn’t backfill earlier history.')}
    </p>
  {/if}
</SettingRow>

<style>
  h3 {
    margin: 0.75rem 0 0.35rem;
    color: var(--ink-muted);
    font-size: 0.78rem;
    font-weight: 600;
    letter-spacing: 0.04em;
    text-transform: uppercase;
  }

  .list {
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .line {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    padding: 0.55rem 0;
    border-bottom: 1px solid var(--border);
  }

  .line:last-child {
    border-bottom: none;
  }

  .label {
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
    font-size: 0.92rem;
  }

  .label small {
    color: var(--ink-muted);
    font-size: 0.8rem;
  }

  .status {
    margin: 0.35rem 0;
    color: var(--ink-muted);
    font-size: 0.85rem;
  }

  .status.bad {
    color: var(--bad, #f87171);
  }

  .foot {
    margin: 0.65rem 0 0;
    color: var(--ink-muted);
    font-size: 0.8rem;
  }
</style>
