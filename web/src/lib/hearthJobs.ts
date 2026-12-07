import type { ContentIdentity, ProjectionContext, VideoIdentity } from './addonContent';
import { pastSharedCache } from './release';
import { relayFetch } from './relayFetch';
import { syncPolicy } from './syncCore';
import { ensureDeferredSyncPolicy } from './syncLoader';

export const WEB_JOBS_CLIENT_GENERATION = 1;
export const JOBS_RELOAD_GUARD_KEY = 'den.hearth-jobs-v1.reload';
export const JOBS_POLL_ACTIVE_MS = 5_000;
export const JOBS_POLL_IDLE_MS = 30_000;

export type HearthJobsPhase = 'legacy' | 'freezing' | 'active';
export type HearthJobState = 'queued' | 'wanted' | 'active' | 'failed' | 'completed' | 'cancelled';
export type HearthJobAction = 'retry' | 'cancel';
export type HearthTargetKind = 'film' | 'episode' | 'season';

export interface HearthTarget {
  readonly kind: HearthTargetKind;
  readonly ref: string;
}

export interface HearthJobsAdvertisement {
  readonly version: number;
  readonly targetResolution: number;
  readonly minimumClientGeneration: number;
  readonly cutoverId: string;
  readonly phase: HearthJobsPhase;
}

export interface HearthJobRequest {
  readonly requestId: string;
  readonly kind: HearthTargetKind;
  readonly target: HearthTarget;
  readonly status: 'active' | 'completed' | 'cancelled';
  readonly requestedAt: number;
}

export interface HearthJobReference {
  readonly referenceId: string;
  readonly requestId: string;
  readonly jobId: string;
  readonly status: 'active' | 'completed' | 'cancelled';
}

export interface HearthJobProgress {
  readonly completedBytes: number;
  readonly totalBytes?: number;
}

export interface HearthJobRecord {
  readonly jobId: string;
  readonly target: HearthTarget;
  readonly state: HearthJobState;
  readonly attempt: number;
  readonly progress?: HearthJobProgress;
  readonly actions: readonly HearthJobAction[];
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface HearthJobsRecords {
  readonly requests: readonly HearthJobRequest[];
  readonly references: readonly HearthJobReference[];
  readonly jobs: readonly HearthJobRecord[];
}

export interface HearthTargetDescriptor {
  readonly target: HearthTarget;
  readonly content: ContentIdentity;
  readonly video?: VideoIdentity;
  readonly group?: { readonly content: ContentIdentity; readonly id: string };
  readonly name: string;
  readonly videoTitle?: string;
  readonly season?: number;
  readonly episode?: number;
  readonly artwork?: {
    readonly poster?: string;
    readonly still?: string;
    readonly background?: string;
  };
  readonly displayLocale?: string;
}

export type HearthTargetResolveRequest =
  | {
      readonly kind: 'film';
      readonly content: ContentIdentity;
      readonly video: VideoIdentity;
    }
  | {
      readonly kind: 'episode';
      readonly content: ContentIdentity;
      readonly video: VideoIdentity;
    }
  | {
      readonly kind: 'season';
      readonly content: ContentIdentity;
      readonly group: { readonly content: ContentIdentity; readonly id: string };
    };

export interface HearthTargetResolution {
  readonly target: HearthTarget;
  readonly descriptor: HearthTargetDescriptor;
}

export interface HearthJobsCommandReceipt {
  readonly commandId: string;
  readonly denJobs: HearthJobsAdvertisement;
  readonly requestId?: string;
  readonly referenceIds?: readonly string[];
  readonly jobIds?: readonly string[];
  readonly jobId?: string;
  readonly attempt?: number;
  readonly cancelledReferenceIds?: readonly string[];
}

export interface HearthJobsSnapshot {
  readonly denJobs: HearthJobsAdvertisement;
  readonly records: HearthJobsRecords;
  readonly targets: readonly HearthTargetDescriptor[];
}

export interface HearthDownloadItem {
  readonly key: string;
  readonly requestId: string;
  readonly requestKind: HearthTargetKind;
  readonly referenceId: string;
  readonly jobId: string;
  readonly target: HearthTarget;
  readonly state: HearthJobState;
  readonly attempt: number;
  readonly progress?: HearthJobProgress;
  readonly fraction?: number;
  readonly actions: readonly HearthJobAction[];
  readonly canRetry: boolean;
  readonly canCancel: boolean;
  readonly requestedAt: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly descriptor?: HearthTargetDescriptor;
  readonly name: string;
  readonly videoTitle?: string;
  readonly season?: number;
  readonly episode?: number;
  readonly content?: ContentIdentity;
  readonly tmdbTitle?: { readonly type: 'movie' | 'tv'; readonly id: number };
  readonly poster?: string;
  readonly still?: string;
}

export class HearthJobsUpdateRequiredError extends Error {
  readonly minimumClientGeneration: number;
  readonly reload: boolean;

  constructor(minimumClientGeneration: number, reload: boolean) {
    super(reload ? 'client_reload_required' : 'client_update_required');
    this.name = 'HearthJobsUpdateRequiredError';
    this.minimumClientGeneration = minimumClientGeneration;
    this.reload = reload;
  }
}

export class HearthJobsCutoverInProgressError extends Error {
  constructor() {
    super('jobs_cutover_in_progress');
    this.name = 'HearthJobsCutoverInProgressError';
  }
}

export class HearthJobsConflictError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.name = 'HearthJobsConflictError';
    this.code = code;
  }
}

export class HearthJobsUnavailableError extends Error {
  readonly status: number;

  constructor(status: number, code = 'jobs_unavailable') {
    super(code);
    this.name = 'HearthJobsUnavailableError';
    this.status = status;
  }
}

export function filmTargetRequest(tmdbId: number): HearthTargetResolveRequest {
  const content: ContentIdentity = { namespace: 'tmdb', type: 'movie', id: String(tmdbId) };
  return { kind: 'film', content, video: { content, id: 'movie' } };
}

export function episodeTargetRequest(
  tmdbId: number,
  season: number,
  episode: number,
): HearthTargetResolveRequest {
  const content: ContentIdentity = { namespace: 'tmdb', type: 'tv', id: String(tmdbId) };
  return { kind: 'episode', content, video: { content, id: `episode:${season}:${episode}` } };
}

export function seasonTargetRequest(tmdbId: number, season: number): HearthTargetResolveRequest {
  const content: ContentIdentity = { namespace: 'tmdb', type: 'tv', id: String(tmdbId) };
  return { kind: 'season', content, group: { content, id: `season:${season}` } };
}

export function addonVideoTargetRequest(
  video: VideoIdentity,
  kind: 'film' | 'episode' = 'episode',
): HearthTargetResolveRequest {
  return { kind, content: video.content, video };
}

export function jobsHeaders(locale: string, jsonBody = false): Record<string, string> {
  return {
    accept: 'application/json',
    'x-den-client': 'web',
    'x-den-client-generation': String(WEB_JOBS_CLIENT_GENERATION),
    'x-den-interface-locale': locale || 'en-US',
    ...(jsonBody ? { 'content-type': 'application/json' } : {}),
  };
}

/**
 * Enforce the coordinated hearth-jobs-v1 stale-tab reload rule (`426 client_reload_required`).
 * Hosted Web reloads at most once per tab session (without replaying the mutation); a repeated 426
 * or a packaged TV latches Update Required instead of looping.
 */
export function handleJobsUpgradeRequired(body: Record<string, unknown> | null): boolean {
  const shouldReload = body?.error === 'client_reload_required' || body?.reload === true;
  if (!shouldReload || __DEN_TV__) return false;
  try {
    if (globalThis.sessionStorage?.getItem(JOBS_RELOAD_GUARD_KEY) === '1') return false;
    globalThis.sessionStorage?.setItem(JOBS_RELOAD_GUARD_KEY, '1');
  } catch {
    // Private browsing or blocked storage: fall through to a single reload attempt.
  }
  const href = globalThis.location?.href;
  if (href && typeof globalThis.location?.replace === 'function') {
    globalThis.location.replace(pastSharedCache(href));
    return true;
  }
  if (typeof globalThis.location?.reload === 'function') {
    globalThis.location.reload();
    return true;
  }
  return false;
}

export function clearJobsReloadGuard(): void {
  try {
    globalThis.sessionStorage?.removeItem(JOBS_RELOAD_GUARD_KEY);
  } catch {
    // Storage unavailable.
  }
}

function makeCommandId(): string {
  try {
    if (typeof crypto?.randomUUID === 'function') return `cmd_web_${crypto.randomUUID()}`;
  } catch {
    // Fallback below.
  }
  return `cmd_web_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function parseAdvertisement(value: unknown): HearthJobsAdvertisement | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.version !== 'number' ||
    typeof raw.minimumClientGeneration !== 'number' ||
    typeof raw.cutoverId !== 'string' ||
    (raw.phase !== 'legacy' && raw.phase !== 'freezing' && raw.phase !== 'active')
  )
    return null;
  return {
    version: raw.version,
    targetResolution: typeof raw.targetResolution === 'number' ? raw.targetResolution : 1,
    minimumClientGeneration: raw.minimumClientGeneration,
    cutoverId: raw.cutoverId,
    phase: raw.phase,
  };
}

function parseDescriptors(value: unknown): HearthTargetDescriptor[] {
  if (!Array.isArray(value)) return [];
  const out: HearthTargetDescriptor[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue;
    const raw = entry as Record<string, unknown>;
    const target = raw.target as Record<string, unknown> | undefined;
    const content = raw.content as Record<string, unknown> | undefined;
    if (
      !target ||
      typeof target.ref !== 'string' ||
      (target.kind !== 'film' && target.kind !== 'episode' && target.kind !== 'season') ||
      !content ||
      typeof content.namespace !== 'string' ||
      typeof content.type !== 'string' ||
      typeof content.id !== 'string' ||
      typeof raw.name !== 'string'
    )
      continue;
    out.push(entry as HearthTargetDescriptor);
  }
  return out;
}

async function validateRecords(
  records: unknown,
  phase: HearthJobsPhase,
): Promise<HearthJobsRecords> {
  if (!records || typeof records !== 'object') {
    throw new Error('invalid_hearth_jobs');
  }
  if (phase === 'active') {
    await ensureDeferredSyncPolicy();
    return syncPolicy<HearthJobsRecords>({ op: 'jobs_project', records });
  }
  const raw = records as Partial<HearthJobsRecords>;
  if (!Array.isArray(raw.requests) || !Array.isArray(raw.references) || !Array.isArray(raw.jobs)) {
    throw new Error('invalid_hearth_jobs');
  }
  return {
    requests: raw.requests,
    references: raw.references,
    jobs: raw.jobs,
  };
}

function decodeReceipt(body: Record<string, unknown>): HearthJobsCommandReceipt {
  const denJobs = parseAdvertisement(body.denJobs);
  if (!denJobs || typeof body.commandId !== 'string') throw new Error('invalid_hearth_jobs');
  return {
    commandId: body.commandId,
    denJobs,
    ...(typeof body.requestId === 'string' ? { requestId: body.requestId } : {}),
    ...(Array.isArray(body.referenceIds) ? { referenceIds: body.referenceIds as string[] } : {}),
    ...(Array.isArray(body.jobIds) ? { jobIds: body.jobIds as string[] } : {}),
    ...(typeof body.jobId === 'string' ? { jobId: body.jobId } : {}),
    ...(typeof body.attempt === 'number' ? { attempt: body.attempt } : {}),
    ...(Array.isArray(body.cancelledReferenceIds)
      ? { cancelledReferenceIds: body.cancelledReferenceIds as string[] }
      : {}),
  };
}

async function decodeSnapshot(body: Record<string, unknown>): Promise<HearthJobsSnapshot> {
  const denJobs = parseAdvertisement(body.denJobs);
  if (!denJobs) throw new Error('invalid_hearth_jobs');
  const records = await validateRecords(body.records, denJobs.phase);
  const targets = parseDescriptors(body.targets);
  return { denJobs, records, targets };
}

export function isHearthJobInProgress(state: HearthJobState): boolean {
  return state === 'queued' || state === 'wanted' || state === 'active' || state === 'failed';
}

export function projectHearthDownloads(snapshot: HearthJobsSnapshot): HearthDownloadItem[] {
  const requests = new Map(snapshot.records.requests.map((r) => [r.requestId, r]));
  const jobs = new Map(snapshot.records.jobs.map((j) => [j.jobId, j]));
  const targets = new Map(snapshot.targets.map((d) => [d.target.ref, d]));

  const items: HearthDownloadItem[] = [];
  for (const reference of snapshot.records.references) {
    const request = requests.get(reference.requestId);
    const job = jobs.get(reference.jobId);
    if (!request || !job) continue;
    if (reference.status === 'cancelled' || job.state === 'cancelled') continue;
    const descriptor = targets.get(job.target.ref) ?? targets.get(request.target.ref);
    const content = descriptor?.content;
    let tmdbTitle: { readonly type: 'movie' | 'tv'; readonly id: number } | undefined;
    if (
      content?.namespace === 'tmdb' &&
      (content.type === 'movie' || content.type === 'tv') &&
      /^\d+$/.test(content.id)
    ) {
      tmdbTitle = { type: content.type, id: Number(content.id) };
    }
    const progress = job.progress;
    const fraction =
      job.state === 'completed'
        ? 1
        : progress?.totalBytes && progress.totalBytes > 0
          ? Math.max(0, Math.min(1, progress.completedBytes / progress.totalBytes))
          : undefined;
    items.push({
      key: reference.referenceId,
      requestId: request.requestId,
      requestKind: request.kind,
      referenceId: reference.referenceId,
      jobId: job.jobId,
      target: job.target,
      state: job.state,
      attempt: job.attempt,
      ...(progress ? { progress } : {}),
      ...(fraction !== undefined ? { fraction } : {}),
      actions: job.actions,
      canRetry: job.actions.includes('retry'),
      canCancel: job.actions.includes('cancel'),
      requestedAt: request.requestedAt,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      ...(descriptor ? { descriptor } : {}),
      name: descriptor?.name ?? 'Download',
      ...(descriptor?.videoTitle ? { videoTitle: descriptor.videoTitle } : {}),
      ...(descriptor?.season !== undefined ? { season: descriptor.season } : {}),
      ...(descriptor?.episode !== undefined ? { episode: descriptor.episode } : {}),
      ...(content ? { content } : {}),
      ...(tmdbTitle ? { tmdbTitle } : {}),
      ...(descriptor?.artwork?.poster ? { poster: descriptor.artwork.poster } : {}),
      ...(descriptor?.artwork?.still ? { still: descriptor.artwork.still } : {}),
    });
  }
  items.sort((a, b) => b.requestedAt - a.requestedAt || b.updatedAt - a.updatedAt);
  return items;
}

export class HearthJobsClient {
  constructor(
    readonly base: string,
    private readonly locale: () => string,
    private readonly fetchImpl: typeof fetch = relayFetch,
  ) {}

  async read(signal?: AbortSignal): Promise<HearthJobsSnapshot> {
    const response = await this.fetchImpl(this.base, {
      method: 'GET',
      headers: jobsHeaders(this.locale()),
      cache: 'no-store',
      signal,
    });
    return this.#handleSnapshotResponse(response);
  }

  async resolve(
    request: HearthTargetResolveRequest,
    projectionContext: ProjectionContext,
    signal?: AbortSignal,
  ): Promise<HearthTargetResolution> {
    const response = await this.fetchImpl(`${this.base}/targets/resolve`, {
      method: 'POST',
      headers: jobsHeaders(this.locale(), true),
      body: JSON.stringify({ projectionContext, request }),
      cache: 'no-store',
      signal,
    });
    const body = await this.#handleJsonError(response);
    const target = body.target as HearthTarget | undefined;
    const descriptor = body.descriptor as HearthTargetDescriptor | undefined;
    if (!target || typeof target.ref !== 'string' || !descriptor) {
      throw new Error('invalid_target_resolution');
    }
    return { target, descriptor };
  }

  async readCommand(
    commandId: string,
    signal?: AbortSignal,
  ): Promise<HearthJobsCommandReceipt | null> {
    const response = await this.fetchImpl(
      `${this.base}/commands/${encodeURIComponent(commandId)}`,
      {
        method: 'GET',
        headers: jobsHeaders(this.locale()),
        cache: 'no-store',
        signal,
      },
    );
    if (response.status === 404) return null;
    return this.#handleReceiptResponse(response);
  }

  async start(
    target: HearthTarget,
    cutoverId: string,
    signal?: AbortSignal,
  ): Promise<HearthJobsCommandReceipt> {
    return this.#submitCommand(
      'start',
      { kind: target.kind, target, requestedAt: Date.now() },
      cutoverId,
      signal,
    );
  }

  async retry(
    jobId: string,
    referenceId: string,
    cutoverId: string,
    signal?: AbortSignal,
  ): Promise<HearthJobsCommandReceipt> {
    return this.#submitCommand('retry', { jobId, referenceId, at: Date.now() }, cutoverId, signal);
  }

  async cancel(
    target: { requestId: string } | { referenceId: string },
    cutoverId: string,
    signal?: AbortSignal,
  ): Promise<HearthJobsCommandReceipt> {
    return this.#submitCommand('cancel', { ...target, at: Date.now() }, cutoverId, signal);
  }

  async #submitCommand(
    type: 'start' | 'retry' | 'cancel',
    args: Record<string, unknown>,
    cutoverId: string,
    signal?: AbortSignal,
  ): Promise<HearthJobsCommandReceipt> {
    const commandId = makeCommandId();
    const payload = JSON.stringify({ commandId, cutoverId, type, arguments: args });
    const post = () =>
      this.fetchImpl(this.base, {
        method: 'POST',
        headers: jobsHeaders(this.locale(), true),
        body: payload,
        cache: 'no-store',
        signal,
      });
    try {
      return await this.#handleReceiptResponse(await post());
    } catch (error) {
      if (
        error instanceof HearthJobsUpdateRequiredError ||
        error instanceof HearthJobsCutoverInProgressError ||
        error instanceof HearthJobsConflictError ||
        error instanceof HearthJobsUnavailableError ||
        signal?.aborted
      ) {
        throw error;
      }
      // Lost-response recovery (hearth-jobs-v1): query the command receipt first, then replay the exact same commandId
      // only if Hearth never recorded it (404). Never mint a second commandId after a network error.
      const recovered = await this.readCommand(commandId, signal);
      if (recovered) return recovered;
      return this.#handleReceiptResponse(await post());
    }
  }

  async #handleReceiptResponse(response: Response): Promise<HearthJobsCommandReceipt> {
    const body = await this.#handleJsonError(response);
    clearJobsReloadGuard();
    return decodeReceipt(body);
  }

  async #handleSnapshotResponse(response: Response): Promise<HearthJobsSnapshot> {
    const body = await this.#handleJsonError(response);
    clearJobsReloadGuard();
    return decodeSnapshot(body);
  }

  async #handleJsonError(response: Response): Promise<Record<string, unknown>> {
    const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (response.status === 426) {
      handleJobsUpgradeRequired(body);
      const min =
        typeof body?.minimumClientGeneration === 'number' ? body.minimumClientGeneration : 1;
      const reload = body?.error === 'client_reload_required' || body?.reload === true;
      throw new HearthJobsUpdateRequiredError(min, reload);
    }
    if (response.status === 503 && body?.error === 'jobs_cutover_in_progress') {
      throw new HearthJobsCutoverInProgressError();
    }
    if (response.status === 409) {
      throw new HearthJobsConflictError(typeof body?.error === 'string' ? body.error : 'conflict');
    }
    if (response.status === 403 || response.status === 404 || response.status === 410) {
      throw new HearthJobsUnavailableError(
        response.status,
        typeof body?.error === 'string' ? body.error : 'jobs_unavailable',
      );
    }
    if (!response.ok || !body) {
      throw new Error(`hearth_jobs_http_${response.status}`);
    }
    return body;
  }
}
