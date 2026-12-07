import { SvelteMap } from 'svelte/reactivity';
import { parseAiring, type Airing, type AiringSeries } from './airing';
import type { ContentServiceClientPort } from './contentServiceClient';
import { CONTENT_SERVICE_WIRE_LIMITS } from './contentServiceProtocol';

const AIRING_STORAGE_KEY = 'den.airing.v1';
const AIRING_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const AIRING_MAX = 256;

type StoragePort = Pick<Storage, 'getItem' | 'setItem'>;

function defaultStorage(): StoragePort | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

/**
 * The page's release dates for the series its viewer follows, as the content worker last answered them (`atlas.airing`).
 * Home asks for every followed series and a title page for its own; both read the same answers, so an episode card,
 * the billboard and Continue Watching never disagree about a date.
 *
 * Answers are kept in `localStorage` so a page refresh starts with the last known release dates synchronously instead
 * of waiting for atlas discovery and `POST /airing` before caught-up series appear in Continue Watching.
 */
export class AiringStore {
  readonly #airings = new SvelteMap<number, Airing>();
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- Persistence timestamps are never read in reactive UI.
  readonly #savedAt = new Map<number, number>();
  readonly #storage: StoragePort | undefined;
  constructor(
    private readonly content: ContentServiceClientPort,
    storage: StoragePort | undefined = defaultStorage(),
    private readonly now: () => number = Date.now,
  ) {
    this.#storage = storage;
    this.#hydrate();
  }

  #hydrate(): void {
    if (!this.#storage) return;
    try {
      const raw = this.#storage.getItem(AIRING_STORAGE_KEY);
      if (!raw) return;
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      const cutoff = this.now() - AIRING_TTL_MS;
      for (const [idKey, value] of Object.entries(parsed)) {
        const tmdb = Number(idKey);
        if (!Number.isSafeInteger(tmdb) || tmdb <= 0) continue;
        if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
        const entry = value as Record<string, unknown>;
        if (typeof entry.at !== 'number' || !Number.isFinite(entry.at) || entry.at < cutoff)
          continue;
        const airing = parseAiring(entry.airing);
        if (!airing) continue;
        this.#airings.set(tmdb, airing);
        this.#savedAt.set(tmdb, entry.at);
      }
    } catch {
      // Malformed or inaccessible storage never blocks startup.
    }
  }

  #persist(): void {
    if (!this.#storage) return;
    try {
      const cutoff = this.now() - AIRING_TTL_MS;
      const kept = [...this.#savedAt.entries()]
        .filter(([tmdb, at]) => at >= cutoff && this.#airings.has(tmdb))
        .sort((a, b) => b[1] - a[1])
        .slice(0, AIRING_MAX);
      const out: Record<string, { airing: Airing; at: number }> = {};
      for (const [tmdb, at] of kept) {
        const airing = this.#airings.get(tmdb);
        if (airing) out[String(tmdb)] = { airing, at };
      }
      this.#storage.setItem(AIRING_STORAGE_KEY, JSON.stringify(out));
    } catch {
      // Quota or private-mode failures are harmless; in-memory state stays authoritative.
    }
  }

  get(series: number): Airing | undefined {
    return this.#airings.get(series);
  }

  get all(): ReadonlyMap<number, Airing> {
    return this.#airings;
  }

  /**
   * Ask for `series`' dates. The worker asks atlas only for those it does not hold fresh, in one request; a failure
   * changes nothing. Asked a request's worth at a time: one past the wire's title limit (atlas's `POST /airing` takes
   * the same 512) is refused whole, which left a library following more series than that with no dates at all.
   */
  async follow(series: readonly AiringSeries[]): Promise<void> {
    let dirty = false;
    const at = this.now();
    for (let index = 0; index < series.length; index += CONTENT_SERVICE_WIRE_LIMITS.titles) {
      const answer = await this.content
        .query({
          kind: 'atlas.airing',
          series: series.slice(index, index + CONTENT_SERVICE_WIRE_LIMITS.titles),
        })
        .catch(() => null);
      if (answer?.airing.state !== 'ready') continue;
      for (const { tmdb, airing } of answer.airing.value) {
        const held = this.#airings.get(tmdb);
        if (!held || JSON.stringify(held) !== JSON.stringify(airing)) {
          this.#airings.set(tmdb, airing);
          dirty = true;
        }
        if (!this.#savedAt.has(tmdb)) dirty = true;
        this.#savedAt.set(tmdb, at);
      }
    }
    if (dirty) this.#persist();
  }
}

const stores = new WeakMap<ContentServiceClientPort, AiringStore>();

/** The one store for a session's content service. */
export function airingStore(content: ContentServiceClientPort): AiringStore {
  let store = stores.get(content);
  if (!store) {
    store = new AiringStore(content);
    stores.set(content, store);
  }
  return store;
}
