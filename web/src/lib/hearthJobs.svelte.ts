import type { ProjectionContext, VideoIdentity } from './addonContent';
import {
  JOBS_POLL_ACTIVE_MS,
  JOBS_POLL_IDLE_MS,
  HearthJobsClient,
  HearthJobsConflictError,
  HearthJobsCutoverInProgressError,
  HearthJobsUnavailableError,
  HearthJobsUpdateRequiredError,
  addonVideoTargetRequest,
  episodeTargetRequest,
  filmTargetRequest,
  isHearthJobInProgress,
  projectHearthDownloads,
  seasonTargetRequest,
  type HearthDownloadItem,
  type HearthJobsCommandReceipt,
  type HearthJobsPhase,
  type HearthJobsSnapshot,
  type HearthTargetResolveRequest,
} from './hearthJobs';

export type HearthJobsAvailability = 'idle' | 'available' | 'unavailable';

/**
 * Reactive Hearth durable-jobs store shared across Browser, LG webOS, and Samsung Tizen 4+.
 * Clients only submit commands and observe Hearth's durable state — closing Den never interrupts execution.
 */
export class HearthJobsStore {
  snapshot = $state.raw<HearthJobsSnapshot | null>(null);
  items = $state.raw<HearthDownloadItem[]>([]);
  phase = $state<HearthJobsPhase>('legacy');
  availability = $state<HearthJobsAvailability>('idle');
  loading = $state(false);
  updateRequired = $state(false);
  cutoverInProgress = $state(false);
  mutationRefused = $state(false);
  error = $state<string | null>(null);

  #client = $state.raw<HearthJobsClient | null>(null);
  #context: (() => ProjectionContext) | null = null;
  #base: string | null = null;
  #pollTimer: ReturnType<typeof setTimeout> | undefined;
  #watchers = 0;
  #refreshing: Promise<HearthJobsSnapshot | null> | null = null;
  #generation = 0;
  #readSeq = 0;

  get inProgress(): HearthDownloadItem[] {
    return this.items.filter((item) => isHearthJobInProgress(item.state));
  }

  get completed(): HearthDownloadItem[] {
    return this.items.filter((item) => item.state === 'completed');
  }

  get canMutate(): boolean {
    return (
      this.availability === 'available' &&
      this.phase === 'active' &&
      !this.updateRequired &&
      !this.cutoverInProgress &&
      !this.mutationRefused &&
      this.#client !== null
    );
  }

  configure(
    base: string | null,
    context: (() => ProjectionContext) | null,
    fetchImpl?: typeof fetch,
  ): void {
    if (base === this.#base && this.#client !== null) {
      this.#context = context;
      return;
    }
    this.#generation += 1;
    this.#readSeq += 1;
    this.#stopPoll();
    this.#refreshing = null;
    this.#base = base;
    this.#context = context;
    this.#client =
      base && context
        ? new HearthJobsClient(base, () => context().interfaceLocale, fetchImpl)
        : null;
    this.snapshot = null;
    this.items = [];
    this.phase = 'legacy';
    this.availability = base ? 'idle' : 'unavailable';
    this.loading = false;
    this.updateRequired = false;
    this.cutoverInProgress = false;
    this.mutationRefused = false;
    this.error = null;
    if (this.#client && this.#watchers > 0) {
      void this.refresh();
    }
  }

  /** Retain observation while a surface (Downloads page, Home row, Detail) is visible. */
  observe(): () => void {
    this.#watchers += 1;
    if (
      this.#watchers === 1 &&
      this.#client &&
      !this.updateRequired &&
      this.availability !== 'unavailable'
    ) {
      void this.refresh();
    }
    return () => {
      this.#watchers = Math.max(0, this.#watchers - 1);
      if (this.#watchers === 0) this.#stopPoll();
    };
  }

  close(): void {
    this.#watchers = 0;
    this.#generation += 1;
    this.#readSeq += 1;
    this.#stopPoll();
    this.#refreshing = null;
    this.#client = null;
    this.#context = null;
    this.#base = null;
  }

  findForTitle(
    type: 'movie' | 'tv',
    id: number,
    season?: number,
    episode?: number,
  ): HearthDownloadItem | undefined {
    return this.items.find(
      (item) =>
        item.tmdbTitle?.type === type &&
        item.tmdbTitle.id === id &&
        item.season === season &&
        item.episode === episode,
    );
  }

  hasForTitle(type: 'movie' | 'tv', id: number): boolean {
    return this.items.some((item) => item.tmdbTitle?.type === type && item.tmdbTitle.id === id);
  }

  itemsForSeason(tmdbId: number, season: number): HearthDownloadItem[] {
    return this.items.filter(
      (item) =>
        item.tmdbTitle?.type === 'tv' && item.tmdbTitle.id === tmdbId && item.season === season,
    );
  }

  async refresh(signal?: AbortSignal, force = false): Promise<HearthJobsSnapshot | null> {
    const client = this.#client;
    if (!client || this.updateRequired) return null;
    if (!force && this.#refreshing) return this.#refreshing;
    const generation = this.#generation;
    const readSeq = ++this.#readSeq;
    this.loading = true;
    const work = (async () => {
      try {
        const next = await client.read(signal);
        if (generation !== this.#generation || readSeq !== this.#readSeq) return null;
        this.#applySnapshot(next);
        return next;
      } catch (cause) {
        if (generation !== this.#generation || readSeq !== this.#readSeq || signal?.aborted)
          return null;
        this.#handleError(cause);
        return null;
      } finally {
        if (generation === this.#generation && readSeq === this.#readSeq) {
          this.#refreshing = null;
          this.loading = false;
          this.#schedulePoll();
        }
      }
    })();
    this.#refreshing = work;
    return work;
  }

  async startFilm(tmdbId: number, signal?: AbortSignal): Promise<HearthJobsSnapshot | null> {
    return this.#resolveAndStart(filmTargetRequest(tmdbId), signal);
  }

  async startEpisode(
    tmdbId: number,
    season: number,
    episode: number,
    signal?: AbortSignal,
  ): Promise<HearthJobsSnapshot | null> {
    return this.#resolveAndStart(episodeTargetRequest(tmdbId, season, episode), signal);
  }

  async startSeason(
    tmdbId: number,
    season: number,
    signal?: AbortSignal,
  ): Promise<HearthJobsSnapshot | null> {
    return this.#resolveAndStart(seasonTargetRequest(tmdbId, season), signal);
  }

  async startAddonVideo(
    video: VideoIdentity,
    kind: 'film' | 'episode' = 'episode',
    signal?: AbortSignal,
  ): Promise<HearthJobsSnapshot | null> {
    return this.#resolveAndStart(addonVideoTargetRequest(video, kind), signal);
  }

  async retry(item: HearthDownloadItem, signal?: AbortSignal): Promise<HearthJobsSnapshot | null> {
    if (!item.canRetry) throw new Error('action_not_allowed');
    return this.#runMutation((client, cutoverId) =>
      client.retry(item.jobId, item.referenceId, cutoverId, signal),
    );
  }

  async cancel(
    item: HearthDownloadItem,
    wholeRequest = false,
    signal?: AbortSignal,
  ): Promise<HearthJobsSnapshot | null> {
    if (!item.canCancel) throw new Error('action_not_allowed');
    const target = wholeRequest ? { requestId: item.requestId } : { referenceId: item.referenceId };
    return this.#runMutation((client, cutoverId) => client.cancel(target, cutoverId, signal));
  }

  async #resolveAndStart(
    request: HearthTargetResolveRequest,
    signal?: AbortSignal,
  ): Promise<HearthJobsSnapshot | null> {
    const client = this.#client;
    const context = this.#context?.();
    if (!client || !context) throw new HearthJobsUnavailableError(404);
    const generation = this.#generation;
    let resolved;
    try {
      resolved = await client.resolve(request, context, signal);
    } catch (cause) {
      if (generation === this.#generation && !signal?.aborted) {
        this.#handleError(cause, true);
      }
      throw cause;
    }
    if (generation !== this.#generation) throw new Error('jobs_session_replaced');
    return this.#runMutation((current, cutoverId) =>
      current.start(resolved.target, cutoverId, signal),
    );
  }

  async #runMutation(
    work: (client: HearthJobsClient, cutoverId: string) => Promise<HearthJobsCommandReceipt>,
  ): Promise<HearthJobsSnapshot | null> {
    const client = this.#client;
    if (!client) throw new HearthJobsUnavailableError(404);
    const generation = this.#generation;
    let current = this.snapshot;
    if (!current) {
      current = await this.refresh();
    }
    if (!current) throw new HearthJobsUnavailableError(404);
    try {
      const receipt = await work(client, current.denJobs.cutoverId);
      if (generation !== this.#generation) return null;
      this.phase = receipt.denJobs.phase;
      this.cutoverInProgress = receipt.denJobs.phase === 'freezing';
      return await this.refresh(undefined, true);
    } catch (cause) {
      if (cause instanceof HearthJobsConflictError && generation === this.#generation) {
        await this.refresh(undefined, true);
      } else if (generation === this.#generation) {
        this.#handleError(cause, true);
      }
      throw cause;
    }
  }

  #applySnapshot(next: HearthJobsSnapshot): void {
    this.snapshot = next;
    this.phase = next.denJobs.phase;
    this.availability = 'available';
    this.cutoverInProgress = next.denJobs.phase === 'freezing';
    this.items = projectHearthDownloads(next);
    this.error = null;
  }

  #handleError(cause: unknown, mutation = false): void {
    if (cause instanceof HearthJobsUpdateRequiredError) {
      this.updateRequired = true;
      this.error = null;
      this.#stopPoll();
      return;
    }
    if (cause instanceof HearthJobsCutoverInProgressError) {
      this.cutoverInProgress = true;
      this.phase = 'freezing';
      this.error = null;
      return;
    }
    if (cause instanceof HearthJobsUnavailableError) {
      if (mutation && cause.status === 403) {
        this.mutationRefused = true;
        this.error = null;
        return;
      }
      this.availability = 'unavailable';
      this.error = null;
      this.#stopPoll();
      return;
    }
    this.error = 'Couldn’t reach downloads. Try again.';
  }

  #schedulePoll(): void {
    this.#stopPoll();
    if (
      this.#watchers === 0 ||
      !this.#client ||
      this.updateRequired ||
      this.availability === 'unavailable'
    )
      return;
    const interval = this.inProgress.length > 0 ? JOBS_POLL_ACTIVE_MS : JOBS_POLL_IDLE_MS;
    this.#pollTimer = setTimeout(() => {
      this.#pollTimer = undefined;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        this.#schedulePoll();
        return;
      }
      void this.refresh();
    }, interval);
  }

  #stopPoll(): void {
    if (this.#pollTimer !== undefined) {
      clearTimeout(this.#pollTimer);
      this.#pollTimer = undefined;
    }
  }
}
