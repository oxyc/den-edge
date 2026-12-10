// A list that loads a page at a time: a browse row, Search's Explore grid, or an addon's catalog shelf. Each asks
// for the next page as its end nears, and the first two hide titles after loading — a hide rule, or a shelf's
// primary genre — so a page can arrive with nothing left to show. This keeps asking while that happens, a few pages
// at most per go.

import { appendUniqueTitles } from './catalog';
import type { Title } from './library';

/** Keep loading while a screenful hasn't survived the hide rules — a few pages at most per go. */
const FILL = 8;
const MAX_BURST = 3;

export class Pager<T = Title> {
  /** Every title loaded so far, before the caller's hide rules. */
  titles = $state.raw<T[]>([]);
  /** The source has run out, failed, or been given up on. */
  done = $state(false);
  /** The source ran out: every title there is has been loaded, not merely as many as it was worth asking for. */
  exhausted = $state(false);
  /** Pages loaded so far; 0 until the first one lands. */
  page = $state(0);
  /** The last page asked for failed: the list says so and offers `retry`, rather than simply ending. */
  failed = $state(false);
  #loading = false;
  readonly #lifetime = new AbortController();
  readonly #load: (page: number, signal?: AbortSignal) => Promise<T[]>;
  readonly #admitted: (title: T) => boolean;
  readonly #append: (existing: readonly T[], next: readonly T[]) => T[];

  /**
   * `admitted` is read on every call, so it may close over props that change. `append` adds a page to what is
   * held; the default drops a TMDB title already there, which a list of anything else replaces with its own rule.
   */
  constructor(
    load: (page: number, signal?: AbortSignal) => Promise<T[]>,
    admitted: (title: T) => boolean,
    append: (existing: readonly T[], next: readonly T[]) => T[] = appendUniqueTitles as unknown as (
      existing: readonly T[],
      next: readonly T[],
    ) => T[],
  ) {
    this.#load = load;
    this.#admitted = admitted;
    this.#append = append;
  }

  async more() {
    const { signal } = this.#lifetime;
    if (this.#loading || this.done || signal.aborted) return;
    this.#loading = true;
    try {
      for (let burst = 0; burst < MAX_BURST && !this.done; burst++) {
        try {
          const next = await this.#load(this.page + 1, signal);
          // A provider may ignore cancellation. Disposal still owns every observable mutation after the await.
          if (signal.aborted) break;
          this.page++;
          this.titles = this.#append(this.titles, next);
          if (next.length === 0) this.done = this.exhausted = true;
        } catch (error) {
          if (signal.aborted) break;
          // The row stops where its source failed, until `retry`; what failed is said, not swallowed.
          console.warn('pager: page', this.page + 1, 'failed', error);
          this.failed = this.done = true;
          break;
        }
        if (this.titles.filter(this.#admitted).length >= FILL * this.page) break;
      }
      // With no admitted card the tail marker never moves, so IntersectionObserver cannot trigger another
      // burst. Resolve the list after the same bounded three-page search as native instead of leaving skeletons
      // on screen forever.
      if (!signal.aborted && !this.titles.some(this.#admitted)) this.done = true;
    } finally {
      this.#loading = false;
    }
  }

  /** Ask again for the page that failed, and carry on from there. */
  retry(): Promise<void> {
    if (!this.failed || this.#loading || this.#lifetime.signal.aborted) return Promise.resolve();
    this.failed = this.done = false;
    return this.more();
  }

  /** Permanently release this list and stop the page request it owns. Late providers are ignored. */
  dispose(): void {
    this.#lifetime.abort();
  }
}
