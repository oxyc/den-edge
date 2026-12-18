import { describe, expect, it } from 'vitest';
import {
  playVerdict,
  prepareTier,
  sourceIsDead,
  sourceRank,
  sourceTier,
  startOrder,
  type SourceFacts,
  type SourceTier,
} from './sourceAvailability';

const source = (
  filename: string,
  readiness: SourceFacts['readiness'],
  actions: SourceFacts['actions'] = readiness === 'ready' ? ['play'] : [],
) => ({ filename, readiness, actions });

describe('source ranking', () => {
  it('never starts a source that is not ready while a ready one exists', () => {
    const sources = [
      source('prepare.mkv', 'unavailable', ['prepare']),
      source('preparing.mkv', 'preparing'),
      source('unknown.mkv', 'unknown'),
      source('ready.mkv', 'ready'),
    ];
    expect(startOrder(sources)[0]?.filename).toBe('ready.mkv');
    // Still true once the ready one is left: the prepare-able ones follow, in the list's own order.
    expect(startOrder(sources, ['ready.mkv']).map((s) => s.filename)).toEqual([
      'prepare.mkv',
      'preparing.mkv',
    ]);
  });

  it('keeps the list order inside a group and tries every ready source first', () => {
    const sources = [
      source('a.mkv', 'preparing'),
      source('b.mkv', 'ready'),
      source('c.mkv', 'unavailable', ['prepare']),
      source('d.mkv', 'ready'),
    ];
    expect(startOrder(sources).map((s) => s.filename)).toEqual([
      'b.mkv',
      'd.mkv',
      'a.mkv',
      'c.mkv',
    ]);
  });

  it('never tries a source that can never be delivered, nor one that grants nothing', () => {
    const sources = [
      source('gone.mkv', 'unavailable'),
      source('silent.mkv', 'unknown'),
      source('ready-without-play.mkv', 'ready', []),
    ];
    expect(startOrder(sources)).toEqual([]);
    expect(sourceRank(sources[0]!)).toBeNull();
    expect(sourceRank(sources[1]!)).toBe(2);
  });
});

describe('availability tiers', () => {
  const tiered = (
    filename: string,
    availability?: SourceTier,
    readiness: SourceFacts['readiness'] = 'unavailable',
  ) => ({
    ...source(filename, readiness, readiness === 'ready' ? ['play'] : ['prepare']),
    ...(availability ? { availability } : {}),
  });

  it('reads only the five known tiers', () => {
    for (const tier of ['instant', 'strong', 'fair', 'weak', 'unavailable'])
      expect(sourceTier(tier)).toBe(tier);
    for (const other of [undefined, null, '', 'excellent', 'Strong', 3, {}])
      expect(sourceTier(other), String(other)).toBeUndefined();
  });

  it('prepares the higher tier first when nothing is ready, keeping the list order within a tier', () => {
    const sources = [
      tiered('weak.mkv', 'weak'),
      tiered('none.mkv'),
      tiered('fair-1.mkv', 'fair'),
      tiered('gone.mkv', 'unavailable'),
      tiered('strong.mkv', 'strong'),
      tiered('fair-2.mkv', 'fair'),
    ];
    expect(startOrder(sources).map((s) => s.filename)).toEqual([
      'strong.mkv',
      'fair-1.mkv',
      'fair-2.mkv',
      'weak.mkv',
      'none.mkv',
      'gone.mkv',
    ]);
    expect(prepareTier(sources)).toBe('strong');
  });

  it('never puts a tier ahead of a ready source', () => {
    const sources = [tiered('strong.mkv', 'strong'), tiered('ready.mkv', undefined, 'ready')];
    expect(startOrder(sources).map((s) => s.filename)).toEqual(['ready.mkv', 'strong.mkv']);
  });

  it('names a tier beside Play only for the source a start would prepare first', () => {
    expect(prepareTier([tiered('a', 'weak'), tiered('b', 'fair')])).toBe('fair');
    // The first to prepare names no tier, or one that isn't strong, fair or weak: nothing to say.
    expect(prepareTier([tiered('a'), tiered('b', 'unavailable')])).toBeUndefined();
    expect(prepareTier([tiered('a', 'unavailable')])).toBeUndefined();
    expect(prepareTier(null)).toBeUndefined();
  });
});

describe('the Play button verdict', () => {
  it('is ready when any source is ready', () => {
    expect(
      playVerdict([source('a', 'unavailable'), source('b', 'preparing'), source('c', 'ready')]),
    ).toBe('ready');
  });

  it('is prepare when nothing is ready but one is preparing or may be prepared', () => {
    expect(playVerdict([source('a', 'unavailable'), source('b', 'preparing')])).toBe('prepare');
    expect(playVerdict([source('a', 'unavailable', ['prepare'])])).toBe('prepare');
  });

  it('is none only when every source is undeliverable', () => {
    expect(playVerdict([source('a', 'unavailable'), source('b', 'unavailable')])).toBe('none');
  });

  it('makes no claim without a list, or when nothing says anything', () => {
    expect(playVerdict(undefined)).toBe('unknown');
    expect(playVerdict(null)).toBe('unknown');
    expect(playVerdict([])).toBe('unknown');
    expect(playVerdict([source('a', 'unknown'), source('b', 'unavailable')])).toBe('unknown');
  });
});

describe('a dead source', () => {
  it('is a 404, or a source-scoped failure retrying does not change', () => {
    expect(sourceIsDead({ httpStatus: 404 })).toBe(true);
    expect(sourceIsDead({ scope: 'source', code: 'not_found' })).toBe(true);
    expect(sourceIsDead({ scope: 'source', code: 'failed' })).toBe(true);
  });

  it('is not one that is only warming up, busy or on the way', () => {
    expect(
      sourceIsDead({ httpStatus: 409, scope: 'source', code: 'temporarily_unavailable' }),
    ).toBe(false);
    expect(sourceIsDead({ httpStatus: 200 })).toBe(false);
    expect(sourceIsDead({ httpStatus: 503, scope: 'service', code: 'failed' })).toBe(false);
  });
});
