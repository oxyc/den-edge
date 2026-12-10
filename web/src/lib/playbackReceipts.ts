// Managed-playback completion receipts: opaque receipts den-edge holds for a playback that finished after its page was
// gone, drained once a library opens and applied through the ordinary progress path. Every member's library drains them,
// so this module carries nothing of the assistant's own loops (`assistant.ts`) and loads without them. It also holds the
// relay queue transport both drains share.

import { exclusive } from './exclusive';
import Status from '../components/PlaybackReceiptStatus.svelte';

export { Status };
import { clientFailureErrorClass, reportClientFailure } from './diagnosticsReport';
import { relayFetch } from './relayFetch';

/** One waiting request, as den-edge hands it out. */
export interface QueuedRequest {
  seq: number;
  sealed: string;
}

/** A drop-box public key, as `assistant_dropbox` names it. */
export interface DropboxKey {
  kid: string;
  public: string;
}

type PlaybackReceiptAuthority = {
  ensurePlaybackReceipts(signal?: AbortSignal): Promise<DropboxKey | null>;
};
const preparedReceiptAuthorities = new WeakSet<PlaybackReceiptAuthority>();
const receiptPreparations = new WeakMap<PlaybackReceiptAuthority, Promise<boolean>>();

/** Lazily establish managed-playback completion recovery without adding assistant crypto to app startup. */
export function prepare(
  authority: PlaybackReceiptAuthority,
  signal: AbortSignal,
): Promise<boolean> {
  if (preparedReceiptAuthorities.has(authority)) return Promise.resolve(true);
  const pending = receiptPreparations.get(authority);
  if (pending) return pending;
  const preparation = authority
    .ensurePlaybackReceipts(signal)
    .then((dropbox) => {
      if (!dropbox) return false;
      preparedReceiptAuthorities.add(authority);
      return true;
    })
    .finally(() => receiptPreparations.delete(authority));
  receiptPreparations.set(authority, preparation);
  return preparation;
}

/** The visible result of one bounded managed-playback receipt attempt. */
export type PlaybackReceiptDrainOutcome =
  | { outcome: 'empty' }
  | { outcome: 'completed'; applied: number }
  | { outcome: 'failed'; stage: 'drain' | 'apply' | 'ack' }
  | { outcome: 'retired' };

/** A held drain's wait, in seconds (den-edge holds at most 25). */
export const WAIT_S = 25;
/** A drain may take its wait and then some: den-edge answers within `WAIT_S`, and the network adds to it. */
const DRAIN_MS = (WAIT_S + 15) * 1000;

/**
 * A queue other than the library's: a TV's lane of the TV queue (§16), described by the TV-only code that drains it
 * (`householdPlays.laneQueue`) so none of it ships to a browser.
 */
export interface OtherQueue {
  /** Its query parameters, without `wait`. */
  query: string;
  /** The drain's JSON body. */
  body: string;
  /** Appended to the drain's lock name. */
  key: string;
}

/** Every waiting request, oldest first; null when den-edge refused or could not be reached. */
export async function drainQueue(
  wait: number,
  signal: AbortSignal,
  fetchImpl: typeof fetch = relayFetch,
  queue?: OtherQueue,
  endpoint = 'assistant',
): Promise<QueuedRequest[] | null> {
  const query = [queue?.query, wait > 0 ? `wait=${wait}` : ''].filter(Boolean).join('&');
  try {
    const res = await fetchImpl(`/${endpoint}/drain${query ? `?${query}` : ''}`, {
      method: 'POST',
      cache: 'no-store',
      ...(queue ? { headers: { 'content-type': 'application/json' }, body: queue.body } : {}),
      signal: AbortSignal.any([signal, AbortSignal.timeout(DRAIN_MS)]),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { messages?: unknown };
    if (!Array.isArray(body.messages)) return null;
    return body.messages.flatMap((m: { seq?: unknown; sealed?: unknown }) =>
      Number.isSafeInteger(m?.seq) && typeof m?.sealed === 'string'
        ? [{ seq: m.seq as number, sealed: m.sealed }]
        : [],
    );
  } catch {
    return null;
  }
}

export async function ackQueue(
  upTo: number,
  fetchImpl: typeof fetch = relayFetch,
  queue?: OtherQueue,
  endpoint = 'assistant',
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    const res = await fetchImpl(`/${endpoint}/ack${queue ? `?${queue.query}` : ''}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ upTo }),
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(15_000)])
        : AbortSignal.timeout(15_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** Drain opaque Hearth completion receipts once after the library's foreground sync. */
export function one(
  loop: {
    id: string;
    run: (messages: QueuedRequest[]) => Promise<{ ack: number | null; applied?: number }>;
    valid?: () => boolean;
    fetch?: typeof fetch;
  },
  signal: AbortSignal,
): Promise<PlaybackReceiptDrainOutcome> {
  return exclusive(`den.playback-receipts.drain.${loop.id}`, async () => {
    const fetchImpl = loop.fetch ?? relayFetch;
    const messages = await drainQueue(0, signal, fetchImpl, undefined, 'playback/receipts');
    if (signal.aborted) return { outcome: 'retired' };
    if (messages === null) {
      reportClientFailure({
        operation: 'receipt',
        kind: 'transport',
        outcome: 'terminal',
        route: 'receipt_drain',
      });
      return { outcome: 'failed', stage: 'drain' };
    }
    if (!messages.length) return { outcome: 'empty' };
    let result: { ack: number | null; applied?: number };
    try {
      result = await loop.run(messages);
    } catch (error) {
      if (!signal.aborted)
        reportClientFailure({
          operation: 'receipt',
          kind: 'other',
          outcome: 'terminal',
          route: 'receipt_apply',
          errorClass: clientFailureErrorClass(error),
        });
      return signal.aborted ? { outcome: 'retired' } : { outcome: 'failed', stage: 'apply' };
    }
    if (signal.aborted || (loop.valid && !loop.valid())) return { outcome: 'retired' };
    if (result.ack === null) return { outcome: 'failed', stage: 'apply' };
    const ack = result.ack;
    const acknowledged = await ackQueue(ack, fetchImpl, undefined, 'playback/receipts', signal);
    if (signal.aborted || (loop.valid && !loop.valid())) return { outcome: 'retired' };
    if (!acknowledged) {
      if (!signal.aborted)
        reportClientFailure({
          operation: 'receipt',
          kind: 'http',
          outcome: 'terminal',
          route: 'receipt_ack',
        });
      return { outcome: 'failed', stage: 'ack' };
    }
    if (messages.some(({ seq }) => seq > ack)) return { outcome: 'failed', stage: 'apply' };
    return { outcome: 'completed', applied: result.applied ?? 0 };
  });
}

/** Drain one receipt batch only while the same foreground library/profile authority still owns every await. */
export async function current<Connection>(
  loop: {
    id: string;
    key: () => Promise<DropboxKey | null>;
    lend: () => Promise<Connection>;
    run: (
      messages: QueuedRequest[],
      connection: Connection,
    ) => Promise<{ ack: number | null; applied?: number }>;
    valid: () => boolean;
    fetch?: typeof fetch;
  },
  signal: AbortSignal,
): Promise<PlaybackReceiptDrainOutcome> {
  return one(
    {
      id: loop.id,
      run: async (messages) => {
        if (signal.aborted || !loop.valid()) return { ack: null };
        const dropbox = await loop.key();
        if (!dropbox || signal.aborted || !loop.valid()) return { ack: null };
        const connection = await loop.lend();
        if (signal.aborted || !loop.valid()) return { ack: null };
        return loop.run(messages, connection);
      },
      valid: () => !signal.aborted && loop.valid(),
      ...(loop.fetch ? { fetch: loop.fetch } : {}),
    },
    signal,
  );
}

/** Map one authority-fenced drain into the only presentation transition its caller needs to retain. */
export async function recover<Connection, Status>(
  work: {
    libraryId: string;
    model: {
      ensurePlaybackReceipts: () => Promise<DropboxKey | null>;
      applyPlaybackReceipts: (
        messages: QueuedRequest[],
        connection: Connection,
      ) => Promise<{ ack: number | null; applied?: number }>;
    };
    household: { ensurePlaybackReceipts: () => Promise<DropboxKey | null> } | null;
    lend: () => Promise<Connection>;
    fetchImpl?: typeof fetch;
  },
  valid: () => boolean,
  signal: AbortSignal,
  recovering: boolean,
  publish: (state: 'failed' | 'recovered' | null, expected?: Status) => Status | null,
): Promise<void> {
  try {
    const result = await current(
      {
        id: work.libraryId,
        key: () => (work.household ?? work.model).ensurePlaybackReceipts(),
        lend: work.lend,
        run: (messages, connection) => work.model.applyPlaybackReceipts(messages, connection),
        valid,
        ...(work.fetchImpl ? { fetch: work.fetchImpl } : {}),
      },
      signal,
    );
    if (result.outcome === 'retired') return;
    if (result.outcome === 'failed') publish('failed');
    else if (!recovering) publish(null);
    else {
      const recovered = publish('recovered');
      if (recovered) setTimeout(() => publish(null, recovered), 5_000);
    }
  } catch (error) {
    if (!signal.aborted) {
      console.warn('asst/receipts', error);
      publish('failed');
    }
  }
}
