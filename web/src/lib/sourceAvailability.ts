// What a source list says about whether a title can be played, from den-spec source-presentation-v1 alone: each
// source's `readiness` and `actions`. Nothing here asks for anything; it reads the list already fetched.

/**
 * source-presentation-v1 `availability`: `instant` plays now; `strong`, `fair` and `weak` need preparing, from likely
 * and quick to slow or uncertain; `unavailable` can't be prepared now. Absent when the producer didn't say.
 */
export type SourceTier = 'instant' | 'strong' | 'fair' | 'weak' | 'unavailable';

/** Preference among sources that must be prepared; a source that names no tier sits between `weak` and `unavailable`. */
const TIER_ORDER: Record<SourceTier, number> = {
  instant: 0,
  strong: 1,
  fair: 2,
  weak: 3,
  unavailable: 5,
};

/** A producer's `availability`, or undefined for an absent or unknown value: those show nothing. */
export const sourceTier = (value: unknown): SourceTier | undefined =>
  (['instant', 'strong', 'fair', 'weak', 'unavailable'] as unknown[]).includes(value)
    ? (value as SourceTier)
    : undefined;

export interface SourceFacts {
  readiness: 'ready' | 'preparing' | 'unavailable' | 'unknown';
  actions: readonly ('play' | 'prepare')[];
  availability?: SourceTier;
}

const tierOrder = (source: SourceFacts) =>
  source.availability ? TIER_ORDER[source.availability] : 4;

/**
 * 0: plays now. 1: may play once prepared (`preparing`, or an offered `prepare`). 2: the producer did not say.
 * `null`: not deliverable and nothing to do about it (`unavailable` with no `prepare`), so never tried.
 */
export function sourceRank(source: SourceFacts): 0 | 1 | 2 | null {
  if (source.readiness === 'ready' && source.actions.includes('play')) return 0;
  if (source.readiness === 'preparing' || source.actions.includes('prepare')) return 1;
  if (source.readiness === 'unavailable') return null;
  return 2;
}

/**
 * The order an automatic start tries sources in, none of `skip` and none that can never be delivered: every ready
 * source before any that must be prepared, each group in the list's own (Hearth's) order, except that sources to
 * prepare go by their availability tier first (strong, fair, weak, unnamed, unavailable). Sources whose readiness is
 * unknown are not offered here: nothing grants playing them.
 */
export function startOrder<T extends SourceFacts & { filename: string }>(
  sources: readonly T[],
  skip: readonly string[] = [],
): T[] {
  return [0, 1].flatMap((rank) => {
    const group = sources.filter(
      (source) => sourceRank(source) === rank && !skip.includes(source.filename),
    );
    // `sort` is stable, so equal tiers keep the list's order.
    return rank === 1 ? group.sort((a, b) => tierOrder(a) - tierOrder(b)) : group;
  });
}

/** The tier of the source an automatic start would prepare first, when it is one worth naming beside Play. */
export function prepareTier(
  sources: readonly (SourceFacts & { filename: string })[] | null | undefined,
): 'strong' | 'fair' | 'weak' | undefined {
  const first = startOrder(sources ?? []).find((source) => sourceRank(source) === 1)?.availability;
  return first === 'strong' || first === 'fair' || first === 'weak' ? first : undefined;
}

/** Whether a viewer may start this source from a list: it plays, or may be prepared. */
export const startable = (source: SourceFacts): boolean => {
  const rank = sourceRank(source);
  return rank === 0 || rank === 1;
};

/**
 * What the Play button says before playing: `ready` (some source plays), `prepare` (none does, one may be
 * prepared), `none` (the list has sources and none can be delivered), `unknown` (no list, or nothing it says
 * grants or denies anything: no claim either way).
 */
export type PlayVerdict = 'ready' | 'prepare' | 'none' | 'unknown';

export function playVerdict(sources: readonly SourceFacts[] | null | undefined): PlayVerdict {
  if (!sources?.length) return 'unknown';
  const ranks = sources.map(sourceRank);
  if (ranks.includes(0)) return 'ready';
  if (ranks.includes(1)) return 'prepare';
  return ranks.includes(2) ? 'unknown' : 'none';
}

/**
 * Whether a refused start says the source itself can't be delivered, so the next one is tried at once rather than
 * this one waited on: a 404, or a failure Hearth scopes to the source with a code that retrying doesn't change.
 */
export function sourceIsDead(refused: {
  httpStatus?: number;
  code?: string;
  scope?: string;
}): boolean {
  if (refused.httpStatus === 404) return true;
  return refused.scope === 'source' && (refused.code === 'not_found' || refused.code === 'failed');
}
