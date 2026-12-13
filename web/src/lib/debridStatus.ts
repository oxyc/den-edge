// The household's source service (the account behind Hearth's direct streams) as Hearth reports it. The wire shape
// Den reads is in the adapter below and nowhere else, so a change to Hearth's contract is a change to one function.

import { relayFetch } from './relayFetch';
import type { Addon } from './scout';

export type DebridState = 'ok' | 'slow' | 'down';

/** The source service's state, with the display name Hearth gives it (`providerName`) when it sends one. */
export interface DebridReport {
  state: DebridState;
  providerName?: string;
}

/**
 * Hearth's `/health` → the debrid state:
 * `{…, "debrid": {"provider", "providerName", "state": "ok"|"slow"|"down", "since", "reason"}}`.
 * Hearth leaves `debrid` out until it has asked the source service anything, so an answer without it, or with a state
 * Den doesn't know, is null: nothing is said about it. A Hearth older than `providerName` gives the state alone.
 */
export function debridReportOf(health: unknown): DebridReport | null {
  type Health = { debrid?: { state?: unknown; providerName?: unknown } } | null;
  const debrid = (health as Health)?.debrid;
  const state = debrid?.state;
  if (state !== 'ok' && state !== 'slow' && state !== 'down') return null;
  const name = debrid?.providerName;
  return typeof name === 'string' && name.trim() ? { state, providerName: name.trim() } : { state };
}

/**
 * One read of the debrid state for the playback addon just discovered; null when it can't be said. Only Hearth's
 * combined addon (`/den/<config>`) is asked, at `/den/health`, its aggregate report. A legacy Scout install, or a shared
 * addon's `~<gid>` base, is never asked.
 */
export async function readDebridState(
  addon: Addon,
  fetchImpl: typeof fetch = relayFetch,
): Promise<DebridReport | null> {
  if (!/^\/den\/(?!~)/.test(addon.base)) return null;
  try {
    const res = await fetchImpl('/den/health', {
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
    });
    return res.ok ? debridReportOf(await res.json()) : null;
  } catch {
    return null;
  }
}

/**
 * What the page toast says of a state, or null for one that needs nothing said. It names the provider by the display
 * name Hearth sent (`providerName`), and the role when Hearth sent none: Den keeps no table of provider names.
 */
export function debridNotice(
  state: DebridState | null,
  providerName?: string | null,
): string | null {
  const who = providerName || 'Your source service';
  if (state === 'down') return `${who} isn’t responding right now — playback may fail.`;
  if (state === 'slow') return `${who} is slow right now — streams may take longer to start.`;
  return null;
}
