// Assistant writes (den-spec wire/assistant-v1.md): an assistant connected through den-mcp seals requests to change
// the library into den-edge's queue; this browser, while a member's library is open here, drains them, has the
// library service open and check each one with den-core, applies the accepted ones through the same path a tap
// takes, and acknowledges them. den-edge holds only the drop-box public key and opaque requests. An LG or Samsung TV
// also drains its own lane of the TV queue (§16), whose plays it starts rather than applies.

import { exclusive } from './exclusive';
import { listConnections } from './oauth';
import { relayFetch } from './relayFetch';
import {
  ackQueue,
  drainQueue,
  WAIT_S,
  type DropboxKey,
  type OtherQueue,
  type QueuedRequest,
} from './playbackReceipts';

export type { DropboxKey, OtherQueue, QueuedRequest };

/**
 * §5 *Renewal*: the grants whose connection den-edge still lists, handed to the library service to renew (it renews
 * at most once a day). A grant whose connection is gone is left to expire.
 */
export async function renew(
  renew: (grants: string[]) => Promise<unknown>,
  fetchImpl: typeof fetch = relayFetch,
): Promise<void> {
  const listed = await listConnections(fetchImpl);
  if (!listed.ok) return;
  const grants = listed.value.flatMap((c) => (c.grant && c.kind === 'member' ? [c.grant] : []));
  if (grants.length) await renew(grants);
}

/** What the library service made of a drain. */
export interface ApplyOutcome {
  /** Per request, in the order handled: applied (with what it did), or refused with den-core's reason. */
  results: ApplyResult[];
  /** The highest `seq` to acknowledge, or null when nothing handled may be acknowledged yet. */
  ack: number | null;
  /** The drop-box key den-edge should hold for this library, or null when it has none. */
  dropbox: DropboxKey | null;
}

export type ApplyResult =
  | {
      seq: number;
      outcome: 'accepted';
      op: string;
      title: { type: 'movie' | 'tv'; id: number };
      /** A play's episode (§16), when it names one. */
      season?: number;
      episode?: number;
      /** A play's request id, under which this TV seals its play results (play-results-v1 §1). */
      id?: string;
      detail: string;
    }
  | { seq: number; outcome: 'rejected'; reason: string };

/** Between drains when den-edge answered at once with nothing, or could not be reached. */
const IDLE_MS = 15_000;
const BACKOFF_MS = 60_000;
/** A library-service delivery is local, but must still retire if its Worker or port stops answering. */

async function putDropbox(
  key: DropboxKey,
  signal: AbortSignal,
  fetchImpl: typeof fetch = relayFetch,
): Promise<boolean> {
  try {
    const res = await fetchImpl('/assistant/dropbox', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pk: key.public }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** How often the publisher asks the library service whether a projection is due (§15: it debounces and heartbeats). */
const PUBLISH_TICK_MS = 30_000;

/**
 * §15 *Publishing*: while the library is open, ask the library service every 30 s to send each read grant's
 * projection that is due. One tab of this browser publishes a library at a time (a Web Lock), another taking over
 * when it closes; another device publishing too only replaces it with the same lists.
 */
export function publish(
  loop: {
    id: string;
    run: (signal: AbortSignal) => Promise<unknown>;
    wait?: (ms: number, signal: AbortSignal) => Promise<void>;
  },
  signal: AbortSignal,
): Promise<void> {
  const sleep = loop.wait ?? pause;
  return exclusive(`den.assistant.publish.${loop.id}`, async () => {
    while (!signal.aborted) {
      try {
        await loop.run(signal);
      } catch (error) {
        if (!signal.aborted) console.warn('asst/publish', error);
      }
      if (!signal.aborted) await sleep(PUBLISH_TICK_MS, signal);
    }
  });
}

export interface DrainLoop {
  id: string;
  /** Drain this queue instead of the library's: a TV's lane (§16). */
  queue?: OtherQueue;
  /** Opens, checks and applies a drain's requests in the library service. */
  run: (messages: QueuedRequest[], signal: AbortSignal) => Promise<ApplyOutcome>;
  /** Told of each applied request, for the page's quiet toast. */
  done: (result: Extract<ApplyResult, { outcome: 'accepted' }>) => void;
  fetch?: typeof fetch;
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
}

const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });

/**
 * Drain the library's assistant queue while `signal` stands: at once, then held (`?wait=`). One tab of this browser
 * drains a library at a time (a Web Lock); another takes over when it closes. Another device draining at once is
 * safe — the applied row refuses a request applied already — so the lock only saves the work twice.
 */
export function drain(loop: DrainLoop, signal: AbortSignal): Promise<void> {
  return exclusive(`den.assistant.drain.${loop.id}${loop.queue?.key ?? ''}`, () =>
    drainLoop(loop, signal),
  );
}

async function drainLoop(loop: DrainLoop, signal: AbortSignal): Promise<void> {
  const sleep = loop.wait ?? pause;
  const fetchImpl = loop.fetch ?? relayFetch;
  /** The drop-box key last given to den-edge in this session; it is given again when the library's changes. */
  let put: string | null = null;
  let wait = 0;
  while (!signal.aborted) {
    const started = Date.now();
    const messages = await drainQueue(wait, signal, fetchImpl, loop.queue);
    if (signal.aborted) return;
    if (messages === null) {
      await sleep(BACKOFF_MS, signal);
      continue;
    }
    let outcome: ApplyOutcome;
    try {
      outcome = await loop.run(messages, AbortSignal.any([signal, AbortSignal.timeout(30_000)]));
    } catch (error) {
      if (signal.aborted) return;
      console.warn('asst/apply', error);
      await sleep(BACKOFF_MS, signal);
      continue;
    }
    // The service may have completed as this authority retired. Its durable receipt makes redelivery safe; this
    // obsolete page must not announce an effect, publish a drop-box key or acknowledge the queue.
    if (signal.aborted) return;
    // The library queue's drain gives den-edge the drop-box key; a lane's leaves that to it.
    if (
      !loop.queue &&
      outcome.dropbox &&
      outcome.dropbox.public !== put &&
      (await putDropbox(outcome.dropbox, signal, fetchImpl))
    )
      put = outcome.dropbox.public;
    if (signal.aborted) return;
    for (const result of outcome.results) {
      if (result.outcome === 'accepted') loop.done(result);
      // The reason, never the request: it is the household's, and a refusal is no error of this page's.
      else console.info('asst/refused', result.reason);
    }
    if (outcome.ack !== null)
      await ackQueue(outcome.ack, fetchImpl, loop.queue, 'assistant', signal);
    if (signal.aborted) return;
    // An empty answer may come early (den-edge was busy, or the hold was refused), and requests left unacknowledged
    // come straight back: never drain again at once.
    const last = messages.at(-1)?.seq;
    const left = last !== undefined && (outcome.ack === null || outcome.ack < last);
    if (left || (!messages.length && Date.now() - started < 1_000)) await sleep(IDLE_MS, signal);
    wait = WAIT_S;
  }
}
