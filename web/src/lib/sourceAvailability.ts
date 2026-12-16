// What a source list says about whether a title can be played, from den-spec source-presentation-v1 alone: each
// source's `readiness` and `actions`. Nothing here asks for anything; it reads the list already fetched.

export interface SourceFacts {
  readiness: 'ready' | 'preparing' | 'unavailable' | 'unknown';
  actions: readonly ('play' | 'prepare')[];
}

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
 * source before any that must be prepared, each group in the list's own (Hearth's) order. Sources whose readiness is
 * unknown are not offered here: nothing grants playing them.
 */
export function startOrder<T extends SourceFacts & { filename: string }>(
  sources: readonly T[],
  skip: readonly string[] = [],
): T[] {
  return [0, 1].flatMap((rank) =>
    sources.filter((source) => sourceRank(source) === rank && !skip.includes(source.filename)),
  );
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
